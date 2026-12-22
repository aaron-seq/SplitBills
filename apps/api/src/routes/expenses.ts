import { parseAmount } from "@splitbills/core";
import {
  and,
  db,
  desc,
  eq,
  expensePayers,
  expenses,
  expenseShares,
  groupMembers,
  isNull,
  sql,
} from "@splitbills/db";
import { Hono } from "hono";
import { z } from "zod";

import { assertUuid, requireMembership } from "../lib/access.ts";
import { invalid, notFound } from "../lib/errors.ts";
import { money } from "../lib/json.ts";
import { currentUser, type AppEnv } from "../lib/session.ts";
import { validate } from "../lib/validate.ts";
import { createExpense, deleteExpense } from "../services/expenses.ts";

/** Decimal string, e.g. "12.34". Parsed against the expense currency server-side. */
const decimal = z.string().regex(/^-?\d{1,15}(\.\d{1,4})?$/, "Expected a decimal amount");

/** ISO 8601 with an offset; years 0000-9999, so it always fits a Postgres timestamp. */
const isoDate = z.iso.datetime({ offset: true }).transform((s) => new Date(s));

const createExpenseSchema = z
  .object({
    description: z.string().min(1).max(200),
    notes: z.string().max(4000).optional(),
    amount: decimal,
    currency: z.string().length(3).regex(/^[A-Za-z]{3}$/),
    splitMethod: z.enum(["EQUAL", "EXACT", "PERCENTAGE", "SHARES", "ADJUSTMENT"]).default("EQUAL"),
    categoryId: z.string().uuid().optional(),
    spentAt: isoDate.optional(),
    payers: z
      .array(z.object({ memberId: z.string().uuid(), amount: decimal }))
      .min(1, "At least one payer is required")
      .max(100),
    participants: z
      .array(
        z.object({
          memberId: z.string().uuid(),
          /** Shares: count. Percentage: percent as a decimal string. Exact: amount. */
          value: z.string().max(32).optional(),
          adjustment: decimal.optional(),
        }),
      )
      .min(1, "At least one participant is required")
      // Not 100: a group starts with up to 101 seats and can grow, and an
      // expense may be shared by all of them.
      .max(1000),
    /** Client-generated UUID; makes a retried create return the original expense. */
    idempotencyKey: z.string().uuid().optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    // Each split method reads one kind of input. Accepting the other would let two
    // different-looking requests produce the same split, or the same request differ.
    body.participants.forEach((p, i) => {
      const takesValue = !["EQUAL", "ADJUSTMENT"].includes(body.splitMethod);
      if (p.value !== undefined && !takesValue) {
        ctx.addIssue({
          code: "custom",
          path: ["participants", i, "value"],
          message: `${body.splitMethod} splits take no value`,
        });
      }
      if (p.adjustment !== undefined && body.splitMethod !== "ADJUSTMENT") {
        ctx.addIssue({
          code: "custom",
          path: ["participants", i, "adjustment"],
          message: "Only ADJUSTMENT splits take an adjustment",
        });
      }
    });
  });

const listQuerySchema = z.object({
  /** The id of the last expense on the previous page, as nextCursor gave it. */
  cursor: z.uuid().optional(),
  // A string, not coercion: Number("") is 0 and Number("1e2") is 100.
  limit: z
    .string()
    .regex(/^([1-9]\d?|100)$/, "Expense limit must be an integer from 1 to 100")
    .default("50")
    .transform(Number),
});

export const expenseRoutes = new Hono<AppEnv>()

  .get("/:groupId/expenses", validate("query", listQuerySchema), async (c) => {
    const user = currentUser(c);
    const groupId = c.req.param("groupId");
    await requireMembership(groupId, user.id, "VIEWER");

    // Keyset pagination on (spentAt, id): offset pagination drifts when rows
    // are inserted mid-scroll, which is exactly what an active group does.
    // spentAt alone is not unique, so the id breaks ties. The cursor is the
    // last row's id and Postgres reads its spentAt itself, so microseconds
    // that a JavaScript Date would drop still count.
    const { cursor, limit } = c.req.valid("query");

    if (cursor) {
      // Deleted rows still anchor a page, so deleting mid-scroll is fine.
      const [anchor] = await db
        .select({ id: expenses.id })
        .from(expenses)
        .where(and(eq(expenses.id, cursor), eq(expenses.groupId, groupId)))
        .limit(1);
      if (!anchor) throw invalid("Unknown cursor");
    }

    const rows = await db
      .select({
        id: expenses.id,
        description: expenses.description,
        amount: expenses.amount,
        currency: expenses.currency,
        splitMethod: expenses.splitMethod,
        spentAt: expenses.spentAt,
        categoryId: expenses.categoryId,
        version: expenses.version,
      })
      .from(expenses)
      .where(
        and(
          eq(expenses.groupId, groupId),
          isNull(expenses.deletedAt),
          cursor
            ? sql`(${expenses.spentAt}, ${expenses.id}) < (
                select anchor.spent_at, anchor.id from expenses anchor
                where anchor.id = ${cursor} and anchor.group_id = ${groupId})`
            : undefined,
        ),
      )
      .orderBy(desc(expenses.spentAt), desc(expenses.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    return c.json({
      expenses: page.map((e) => ({
        id: e.id,
        description: e.description,
        ...money(e.amount, e.currency),
        splitMethod: e.splitMethod,
        spentAt: e.spentAt,
        categoryId: e.categoryId,
        version: e.version,
      })),
      nextCursor: hasMore ? (page[page.length - 1]?.id ?? null) : null,
    });
  })

  .post("/:groupId/expenses", validate("json", createExpenseSchema), async (c) => {
    const user = currentUser(c);
    const groupId = c.req.param("groupId");
    await requireMembership(groupId, user.id, "MEMBER");

    const body = c.req.valid("json");
    const currency = body.currency.toUpperCase();
    const amount = parseAmount(body.amount, currency);

    const expense = await createExpense({
      groupId,
      description: body.description,
      notes: body.notes,
      amount,
      currency,
      splitMethod: body.splitMethod,
      categoryId: body.categoryId,
      spentAt: body.spentAt,
      payers: body.payers.map((p) => ({
        memberId: p.memberId,
        amount: parseAmount(p.amount, currency),
      })),
      participants: body.participants.map((p) => ({
        memberId: p.memberId,
        value: p.value === undefined ? undefined : parseSplitValue(p.value, body.splitMethod, currency),
        adjustment: p.adjustment === undefined ? undefined : parseAmount(p.adjustment, currency),
      })),
      idempotencyKey: body.idempotencyKey,
      createdById: user.id,
    });

    return c.json(
      {
        expense: {
          id: expense.id,
          description: expense.description,
          ...money(expense.amount, expense.currency),
          splitMethod: expense.splitMethod,
          spentAt: expense.spentAt,
        },
        shares: expense.shares.map((s) => ({
          memberId: s.userId,
          ...money(s.amount, expense.currency),
        })),
      },
      201,
    );
  })

  .get("/:groupId/expenses/:expenseId", async (c) => {
    const user = currentUser(c);
    const { groupId, expenseId } = c.req.param();
    await requireMembership(groupId, user.id, "VIEWER");
    assertUuid(expenseId, "Expense");

    const [expense] = await db
      .select()
      .from(expenses)
      .where(
        and(eq(expenses.id, expenseId), eq(expenses.groupId, groupId), isNull(expenses.deletedAt)),
      )
      .limit(1);
    if (!expense) throw notFound("Expense");

    const payers = await db
      .select({
        memberId: expensePayers.memberId,
        displayName: groupMembers.displayName,
        amount: expensePayers.amount,
      })
      .from(expensePayers)
      .innerJoin(groupMembers, eq(groupMembers.id, expensePayers.memberId))
      .where(eq(expensePayers.expenseId, expenseId));

    const shares = await db
      .select({
        memberId: expenseShares.memberId,
        displayName: groupMembers.displayName,
        amount: expenseShares.amount,
        inputValue: expenseShares.inputValue,
      })
      .from(expenseShares)
      .innerJoin(groupMembers, eq(groupMembers.id, expenseShares.memberId))
      .where(eq(expenseShares.expenseId, expenseId));

    return c.json({
      expense: {
        ...expense,
        ...money(expense.amount, expense.currency),
      },
      payers: payers.map((p) => ({
        memberId: p.memberId,
        displayName: p.displayName,
        ...money(p.amount, expense.currency),
      })),
      shares: shares.map((s) => ({
        memberId: s.memberId,
        displayName: s.displayName,
        ...money(s.amount, expense.currency),
        inputValue: s.inputValue?.toString() ?? null,
      })),
    });
  })

  .delete("/:groupId/expenses/:expenseId", async (c) => {
    const user = currentUser(c);
    const { groupId, expenseId } = c.req.param();
    await requireMembership(groupId, user.id, "MEMBER");
    assertUuid(expenseId, "Expense");

    await deleteExpense(groupId, expenseId, user.id);
    return c.json({ deleted: true });
  });

/**
 * Split inputs are not all money, so they cannot all be parsed the same way.
 * Shares are plain counts, percentages become basis points, and only EXACT
 * amounts are actual currency.
 */
function parseSplitValue(value: string, method: string, currency: string): bigint {
  switch (method) {
    case "SHARES":
      // Eighteen digits keeps the stored input inside a 64-bit column.
      if (!/^\d{1,18}$/.test(value)) {
        throw invalid("Share count must be a whole number of at most 18 digits");
      }
      return BigInt(value);
    case "PERCENTAGE": {
      // "33.33" -> 3333 basis points. Two decimal places, same as the UI allows.
      if (!/^\d{1,3}(\.\d{1,2})?$/.test(value)) {
        throw invalid("Percentage must be between 0 and 100 with up to 2 decimals");
      }
      const [whole = "0", fraction = ""] = value.split(".");
      return BigInt(whole + fraction.padEnd(2, "0"));
    }
    case "EXACT":
      return parseAmount(value, currency);
    default:
      return parseAmount(value, currency);
  }
}
