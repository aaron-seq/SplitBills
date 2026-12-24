import { assertPayersCoverTotal, computeSplit, type SplitMethod } from "@splitbills/core";
import {
  activityLog,
  and,
  categories,
  db,
  eq,
  expensePayers,
  expenses,
  expenseShares,
  expenseVersions,
  isNull,
  or,
} from "@splitbills/db";

import { assertMembersInGroup } from "../lib/access.ts";
import { conflict, invalid, isUniqueViolation, notFound } from "../lib/errors.ts";

export interface CreateExpenseInput {
  groupId: string;
  description: string;
  notes?: string | undefined;
  amount: bigint;
  currency: string;
  splitMethod: SplitMethod;
  categoryId?: string | undefined;
  spentAt?: Date | undefined;
  payers: { memberId: string; amount: bigint }[];
  participants: { memberId: string; value?: bigint | undefined; adjustment?: bigint | undefined }[];
  idempotencyKey?: string | undefined;
  createdById: string;
}

/**
 * Create an expense.
 *
 * The split is computed here, in the API, and the resolved per-member amounts
 * are stored. The client's proposed numbers are never trusted — a client that
 * sends shares totalling less than the expense would otherwise create a group
 * whose balances can never reach zero.
 *
 * Everything lands in one transaction so an expense can never exist without the
 * payer and share rows that give it meaning.
 */
export async function createExpense(input: CreateExpenseInput) {
  if (input.amount === 0n) {
    throw invalid("An expense cannot be for zero");
  }

  const payerIds = input.payers.map((p) => p.memberId);
  if (new Set(payerIds).size !== payerIds.length) {
    throw invalid("Each member can appear only once as a payer");
  }

  // Replaying a request must return the original, not create a second expense.
  if (input.idempotencyKey) {
    const existing = await findByIdempotencyKey(input.groupId, input.idempotencyKey, input);
    if (existing) return existing;
  }

  if (input.categoryId) {
    const [category] = await db
      .select({ id: categories.id })
      .from(categories)
      .where(
        and(
          eq(categories.id, input.categoryId),
          or(isNull(categories.groupId), eq(categories.groupId, input.groupId)),
          isNull(categories.deletedAt),
        ),
      )
      .limit(1);
    if (!category) throw notFound("Category");
  }

  const memberIds = [
    ...input.payers.map((p) => p.memberId),
    ...input.participants.map((p) => p.memberId),
  ];
  await assertMembersInGroup(input.groupId, memberIds);

  assertPayersCoverTotal(
    input.payers.map((p) => ({ userId: p.memberId, amount: p.amount })),
    input.amount,
  );

  const shares = computeSplit(
    input.amount,
    input.splitMethod,
    input.participants.map((p) => ({
      userId: p.memberId,
      value: p.value,
      adjustment: p.adjustment,
    })),
  );

  try {
    return await insertExpense(input, shares);
  } catch (err) {
    // Two requests with the same key raced past the lookup; the index caught it.
    if (input.idempotencyKey && isUniqueViolation(err, "expenses_idempotency_idx")) {
      const existing = await findByIdempotencyKey(input.groupId, input.idempotencyKey, input);
      if (existing) return existing;
    }
    throw err;
  }
}

async function insertExpense(input: CreateExpenseInput, shares: { userId: string; amount: bigint }[]) {
  return db.transaction(async (tx) => {
    const [expense] = await tx
      .insert(expenses)
      .values({
        groupId: input.groupId,
        description: input.description,
        notes: input.notes ?? null,
        amount: input.amount,
        currency: input.currency.toUpperCase(),
        splitMethod: input.splitMethod,
        categoryId: input.categoryId ?? null,
        spentAt: input.spentAt ?? new Date(),
        createdById: input.createdById,
        idempotencyKey: input.idempotencyKey ?? null,
      })
      .returning();

    if (!expense) throw new Error("Failed to insert expense");

    await tx.insert(expensePayers).values(
      input.payers.map((p) => ({
        expenseId: expense.id,
        memberId: p.memberId,
        amount: p.amount,
      })),
    );

    await tx.insert(expenseShares).values(
      shares.map((s, i) => ({
        expenseId: expense.id,
        memberId: s.userId,
        amount: s.amount,
        inputValue: input.participants[i]?.value ?? input.participants[i]?.adjustment ?? null,
      })),
    );

    await tx.insert(activityLog).values({
      groupId: input.groupId,
      actorId: input.createdById,
      type: "EXPENSE_CREATED",
      expenseId: expense.id,
      payload: {
        description: expense.description,
        amount: expense.amount.toString(),
        currency: expense.currency,
      },
    });

    return { ...expense, payers: input.payers, shares };
  });
}

/**
 * The original expense for a replayed key, with the payer and share rows that
 * were stored for it. The unique index covers deleted rows too, so the lookup
 * does as well: a key cannot quietly start a second life after a delete.
 */
async function findByIdempotencyKey(groupId: string, key: string, input: CreateExpenseInput) {
  const [row] = await db
    .select()
    .from(expenses)
    .where(and(eq(expenses.groupId, groupId), eq(expenses.idempotencyKey, key)))
    .limit(1);
  if (!row) return null;
  if (row.deletedAt) {
    throw conflict("This idempotency key belongs to an expense that has been deleted");
  }

  const payers = await db
    .select({ memberId: expensePayers.memberId, amount: expensePayers.amount })
    .from(expensePayers)
    .where(eq(expensePayers.expenseId, row.id));
  const storedShares = await db
    .select({
      userId: expenseShares.memberId,
      amount: expenseShares.amount,
      inputValue: expenseShares.inputValue,
    })
    .from(expenseShares)
    .where(eq(expenseShares.expenseId, row.id));

  // A replay must be the same request, not just the same total: a changed payer,
  // split or participant under an old key would otherwise look recorded when it was not.
  const sameRequest =
    row.amount === input.amount &&
    row.currency === input.currency.toUpperCase() &&
    row.description === input.description &&
    row.notes === (input.notes ?? null) &&
    row.splitMethod === input.splitMethod &&
    (row.categoryId ?? null) === (input.categoryId ?? null) &&
    (input.spentAt === undefined || row.spentAt.getTime() === input.spentAt.getTime()) &&
    sameEntries(
      payers.map((p) => [p.memberId, p.amount]),
      input.payers.map((p) => [p.memberId, p.amount]),
    ) &&
    sameEntries(
      storedShares.map((s) => [s.userId, s.inputValue]),
      input.participants.map((p) => [p.memberId, p.value ?? p.adjustment ?? null]),
    );
  if (!sameRequest) {
    throw conflict("This idempotency key was already used for a different expense");
  }

  // Answer in the order the request listed people, as the first response did.
  const shareOf = new Map(storedShares.map((s) => [s.userId, s.amount]));
  const shares = input.participants.map((p) => ({ userId: p.memberId, amount: shareOf.get(p.memberId)! }));
  const payerOf = new Map(payers.map((p) => [p.memberId, p.amount]));
  const orderedPayers = input.payers.map((p) => ({ memberId: p.memberId, amount: payerOf.get(p.memberId)! }));
  return { ...row, payers: orderedPayers, shares };
}

/** Same member ids with the same values, in any order. */
function sameEntries(a: [string, bigint | null][], b: [string, bigint | null][]): boolean {
  if (a.length !== b.length) return false;
  const byId = new Map(a);
  if (byId.size !== a.length || new Set(b.map(([id]) => id)).size !== b.length) return false;
  return b.every(([id, v]) => byId.has(id) && byId.get(id) === v);
}

/**
 * Soft-delete an expense and snapshot it first.
 *
 * The snapshot is what makes the delete undoable and what keeps the audit trail
 * honest — the row stops counting toward balances immediately, but nothing
 * about it is actually destroyed.
 */
export async function deleteExpense(groupId: string, expenseId: string, actorId: string) {
  return db.transaction(async (tx) => {
    // Lock the row so parallel deletes queue up. Once the first commits, the
    // others re-check deletedAt, find nothing and answer 404, instead of all
    // writing the same version snapshot and failing on its unique index.
    const [expense] = await tx
      .select()
      .from(expenses)
      .where(
        and(eq(expenses.id, expenseId), eq(expenses.groupId, groupId), isNull(expenses.deletedAt)),
      )
      .limit(1)
      .for("update");
    if (!expense) throw notFound("Expense");

    const payers = await tx.select().from(expensePayers).where(eq(expensePayers.expenseId, expenseId));
    const shares = await tx.select().from(expenseShares).where(eq(expenseShares.expenseId, expenseId));

    await tx.insert(expenseVersions).values({
      expenseId,
      version: expense.version,
      changedById: actorId,
      snapshot: {
        expense: { ...expense, amount: expense.amount.toString() },
        payers: payers.map((p) => ({ ...p, amount: p.amount.toString() })),
        shares: shares.map((s) => ({
          ...s,
          amount: s.amount.toString(),
          inputValue: s.inputValue?.toString() ?? null,
        })),
      },
    });

    await tx
      .update(expenses)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(expenses.id, expenseId), eq(expenses.groupId, groupId)));

    await tx.insert(activityLog).values({
      groupId: expense.groupId,
      actorId,
      type: "EXPENSE_DELETED",
      expenseId,
      payload: { description: expense.description },
    });

    return expense;
  });
}
