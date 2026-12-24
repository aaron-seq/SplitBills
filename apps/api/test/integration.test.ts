import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { serve } from "@hono/node-server";

// Direct invocation must be as constrained as the disposable-database runner.
let databaseTarget: URL;
try {
  databaseTarget = new URL(process.env["DATABASE_URL"] ?? "");
} catch {
  throw new Error(
    "Integration tests require an owned disposable loopback database.",
  );
}
if (
  process.env["NODE_ENV"] !== "test" ||
  !["postgres:", "postgresql:"].includes(databaseTarget.protocol) ||
  !["127.0.0.1", "[::1]"].includes(databaseTarget.hostname) ||
  !/^\/splitbills_test_[0-9a-f]{32}$/.test(databaseTarget.pathname) ||
  databaseTarget.search ||
  databaseTarget.hash
) {
  throw new Error(
    "Integration tests require an owned disposable loopback database.",
  );
}
// The runner passes a fixed environment, so the mail key is set here: password
// accounts must keep working while no email sender exists.
process.env["RESEND_API_KEY"] = "synthetic-unused-key";
const { pool } = await import("@splitbills/db");
const { createApp } = await import("../src/app.ts");

const origin = "http://localhost:3000";
const app = createApp();

async function request(
  path: string,
  cookie = "",
  method = "GET",
  body?: unknown,
) {
  return app.request(`http://localhost:3001/api${path}`, {
    method,
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function expectStatus(response: Response, status: number): Promise<any> {
  // Do not include response bodies in failures: auth responses can contain session tokens.
  assert.equal(response.status, status);
  return response.json();
}

function sessionCookie(response: Response) {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .filter((value) =>
      value?.slice(0, value.indexOf("=")).endsWith(".session_token"),
    )
    .join("; ");
}

async function signup(label: string) {
  const email = `${label}-${randomUUID()}@example.test`;
  const password = `Synthetic-${randomUUID()}`;
  const response = await request("/auth/sign-up/email", "", "POST", {
    name: label,
    email,
    password,
  });
  const body = await expectStatus(response, 200);
  const cookie = sessionCookie(response);
  assert.ok(cookie, "signup must establish a signed session token");
  const me = await expectStatus(await request("/me", cookie), 200);
  assert.equal(me.user.id, body.user.id);
  return { cookie, id: body.user.id as string, email, password };
}

test(
  "real HTTP API preserves group boundaries and financial transactions",
  { timeout: 60_000 },
  async (t) => {
    try {
      await t.test(
        "health responds through a real loopback socket",
        async () => {
          const server = serve({
            fetch: app.fetch,
            hostname: "127.0.0.1",
            port: 0,
          });
          try {
            if (!server.listening) await once(server, "listening");
            const address = server.address();
            assert.ok(address && typeof address !== "string");
            const response = await fetch(
              `http://127.0.0.1:${address.port}/api/health`,
            );
            const body = await expectStatus(response, 200);
            assert.equal(body.status, "ok");
          } finally {
            await new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve())),
            );
          }
        },
      );

      await t.test(
        "email sign-up and sign-in establish sessions while a mail key is set",
        async () => {
          assert.ok(process.env["RESEND_API_KEY"]);
          const health = await expectStatus(await request("/health"), 200);
          const email = `mail-key-${randomUUID()}@example.test`;
          const password = `Synthetic-${randomUUID()}`;
          const signUp = await request("/auth/sign-up/email", "", "POST", {
            name: "mail-key",
            email,
            password,
          });
          const signIn = await request("/auth/sign-in/email", "", "POST", {
            email,
            password,
          });
          assert.deepEqual(
            {
              healthClaimsEmail: "email" in health.features,
              signUp: signUp.status,
              signUpSession: Boolean(sessionCookie(signUp)),
              signIn: signIn.status,
              signInSession: Boolean(sessionCookie(signIn)),
            },
            {
              healthClaimsEmail: false,
              signUp: 200,
              signUpSession: true,
              signIn: 200,
              signInSession: true,
            },
          );
        },
      );

      let alice: Awaited<ReturnType<typeof signup>>;
      let bob: Awaited<ReturnType<typeof signup>>;
      await t.test(
        "signup and session resolution use the actual auth adapter",
        async () => {
          alice = await signup("alice");
          bob = await signup("bob");
          await expectStatus(await request("/groups"), 401);
        },
      );
      assert.ok(
        alice! && bob!,
        "real authentication is required for remaining integration assertions",
      );

      await t.test(
        "email sign-in and sign-out preserve uncached database sessions",
        async () => {
          const response = await request("/auth/sign-in/email", "", "POST", {
            email: alice!.email,
            password: alice!.password,
          });
          await expectStatus(response, 200);
          const cookie = sessionCookie(response);
          assert.ok(cookie, "sign-in must establish a signed session token");
          const me = await expectStatus(await request("/me", cookie), 200);
          assert.equal(me.user.id, alice!.id);
          await expectStatus(
            await request("/auth/sign-out", cookie, "POST", {}),
            200,
          );
          await expectStatus(await request("/me", cookie), 401);
        },
      );

      const createGroup = async (cookie: string, label: string) => {
        const { group } = await expectStatus(
          await request("/groups", cookie, "POST", {
            name: label,
            members: [{ displayName: "Placeholder" }],
          }),
          201,
        );
        const detail = await expectStatus(
          await request(`/groups/${group.id}`, cookie),
          200,
        );
        assert.equal(detail.viewerRole, "OWNER");
        return {
          id: group.id as string,
          owner: detail.members.find((m: any) => !m.placeholder).id as string,
          placeholder: detail.members.find((m: any) => m.placeholder)
            .id as string,
        };
      };
      const groupA = await createGroup(alice!.cookie, "Group A");
      const groupB = await createGroup(bob!.cookie, "Group B");
      const expenseBody = (
        group = groupA,
        extra: Record<string, unknown> = {},
      ) => ({
        description: "Dinner",
        amount: "10.01",
        currency: "USD",
        splitMethod: "EQUAL",
        payers: [{ memberId: group.owner, amount: "10.01" }],
        participants: [
          { memberId: group.owner },
          { memberId: group.placeholder },
        ],
        ...extra,
      });
      const createdA = await expectStatus(
        await request(
          `/groups/${groupA.id}/expenses`,
          alice!.cookie,
          "POST",
          expenseBody(),
        ),
        201,
      );
      const createdB = await expectStatus(
        await request(
          `/groups/${groupB.id}/expenses`,
          bob!.cookie,
          "POST",
          expenseBody(groupB),
        ),
        201,
      );

      await t.test(
        "outsiders cannot read group, expense, balance or settlement resources",
        async () => {
          for (const path of [
            "",
            "/expenses",
            `/expenses/${createdB.expense.id}`,
            "/balances",
            "/settlements",
          ]) {
            const body = await expectStatus(
              await request(`/groups/${groupB.id}${path}`, alice!.cookie),
              404,
            );
            assert.equal(body.error, "Group not found");
          }
          const { groups } = await expectStatus(
            await request("/groups", alice!.cookie),
            200,
          );
          assert.deepEqual(
            groups.map((group: any) => group.id),
            [groupA.id],
          );
        },
      );

      await t.test(
        "expense pages traverse timestamp ties and microseconds exactly once",
        async () => {
          const group = await createGroup(alice!.cookie, "Pagination");
          const ids: string[] = [];
          for (let index = 0; index < 54; index++) {
            const created = await expectStatus(
              await request(
                `/groups/${group.id}/expenses`,
                alice!.cookie,
                "POST",
                expenseBody(group, { spentAt: "2025-01-01T12:00:00.123Z" }),
              ),
              201,
            );
            ids.push(created.expense.id);
          }
          // PostgreSQL retains microseconds that a JavaScript Date discards.
          await pool.query(
            "UPDATE expenses SET spent_at='2025-01-01T12:00:00.123456Z' WHERE group_id=$1",
            [group.id],
          );
          await pool.query(
            "UPDATE expenses SET spent_at='2025-01-01T12:00:00.123457Z' WHERE id=$1",
            [ids[0]],
          );
          await pool.query(
            "UPDATE expenses SET spent_at='2025-01-01T12:00:00.123455Z' WHERE id=$1",
            [ids[1]],
          );
          await pool.query("UPDATE expenses SET deleted_at=now() WHERE id=$1", [
            ids[2],
          ]);
          const expected = (
            await pool.query(
              "SELECT id FROM expenses WHERE group_id=$1 AND deleted_at IS NULL ORDER BY spent_at DESC,id DESC",
              [group.id],
            )
          ).rows.map((row: { id: string }) => row.id);
          const first = await expectStatus(
            await request(`/groups/${group.id}/expenses`, alice!.cookie),
            200,
          );
          assert.equal(
            first.expenses.length,
            50,
            "omitted limit defaults to 50",
          );
          assert.ok(first.nextCursor);
          const maximum = await expectStatus(
            await request(
              `/groups/${group.id}/expenses?limit=100`,
              alice!.cookie,
            ),
            200,
          );
          assert.deepEqual(
            maximum.expenses.map((expense: any) => expense.id),
            expected,
          );
          assert.equal(maximum.nextCursor, null);

          const traversed: string[] = [];
          let cursor: string | null = null;
          let finalCursor = "";
          for (let pageNumber = 0; pageNumber < expected.length; pageNumber++) {
            const query = new URLSearchParams({ limit: "2" });
            if (cursor) query.set("cursor", cursor);
            const page = await expectStatus(
              await request(
                `/groups/${group.id}/expenses?${query}`,
                alice!.cookie,
              ),
              200,
            );
            assert.ok(page.expenses.length > 0 && page.expenses.length <= 2);
            traversed.push(...page.expenses.map((expense: any) => expense.id));
            cursor = page.nextCursor;
            if (cursor === null) break;
            assert.equal(typeof cursor, "string");
            finalCursor = cursor;
          }
          assert.equal(cursor, null, "pagination must terminate");
          assert.deepEqual(traversed, expected);
          assert.equal(new Set(traversed).size, expected.length);
          const repeated = await expectStatus(
            await request(
              `/groups/${group.id}/expenses?limit=2`,
              alice!.cookie,
            ),
            200,
          );
          assert.deepEqual(
            repeated.expenses.map((expense: any) => expense.id),
            expected.slice(0, 2),
          );

          await expectStatus(
            await request(
              `/groups/${group.id}/expenses?cursor=${encodeURIComponent(finalCursor)}`,
              bob!.cookie,
            ),
            404,
          );
          // Another group's expense and one that never existed must look the same.
          const [foreignCursor, unknownCursor] = await Promise.all(
            [finalCursor, randomUUID()].map(async (id) =>
              expectStatus(
                await request(
                  `/groups/${groupA.id}/expenses?cursor=${id}`,
                  alice!.cookie,
                ),
                422,
              ),
            ),
          );
          assert.deepEqual(foreignCursor, unknownCursor);
          await pool.query("UPDATE expenses SET deleted_at=now() WHERE id=$1", [
            expected.at(-1),
          ]);
          assert.deepEqual(
            await expectStatus(
              await request(
                `/groups/${group.id}/expenses?cursor=${encodeURIComponent(finalCursor)}`,
                alice!.cookie,
              ),
              200,
            ),
            { expenses: [], nextCursor: null },
            "a valid returned cursor beyond the remaining rows must yield an empty final page",
          );
          const empty = await createGroup(alice!.cookie, "Empty pagination");
          assert.deepEqual(
            await expectStatus(
              await request(`/groups/${empty.id}/expenses`, alice!.cookie),
              200,
            ),
            { expenses: [], nextCursor: null },
          );
          for (const timestamp of [
            "10000-01-01 00:00:00.123456",
            "0001-01-01 00:00:00.123456 BC",
          ]) {
            await pool.query(
              "UPDATE expenses SET spent_at=$1::timestamptz WHERE group_id=$2",
              [timestamp, group.id],
            );
            const firstPage = await expectStatus(
              await request(
                `/groups/${group.id}/expenses?limit=1`,
                alice!.cookie,
              ),
              200,
            );
            assert.ok(firstPage.nextCursor);
            const secondPage = await expectStatus(
              await request(
                `/groups/${group.id}/expenses?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
                alice!.cookie,
              ),
              200,
            );
            assert.equal(secondPage.expenses.length, 1);
            assert.notEqual(
              secondPage.expenses[0].id,
              firstPage.expenses[0].id,
            );
          }
        },
      );

      await t.test(
        "expense pagination rejects malformed queries without revealing groups",
        async () => {
          const queries = [
            "limit=0",
            "limit=-1",
            "limit=101",
            "limit=1.5",
            "limit=NaN",
            "limit=Infinity",
            "limit=",
            "limit=1e2",
            "limit=1&limit=2",
            "cursor=",
            "cursor=not-a-cursor",
            "cursor=2025-01-01T12:00:00.123Z",
            // Encoded text rather than an expense id.
            `cursor=v1.${Buffer.from(`2025-01-01 12:00:00.123456|${randomUUID()}`).toString("base64url")}`,
            "cursor=a&cursor=b",
            `cursor=${"a".repeat(300)}`,
          ];
          const before = await pool.query("SELECT count(*) FROM expenses");
          for (const query of queries) {
            const response = await request(
              `/groups/${groupA.id}/expenses?${query}`,
              alice!.cookie,
            );
            assert.equal(response.status, 422, `must reject ${query}`);
          }
          assert.deepEqual(
            (await pool.query("SELECT count(*) FROM expenses")).rows,
            before.rows,
          );
          // Queries are checked before membership, so the answer must not depend on
          // whether the group exists.
          const [foreign, missing] = await Promise.all(
            [groupB.id, randomUUID()].map(async (id) =>
              expectStatus(
                await request(`/groups/${id}/expenses?limit=bad`, alice!.cookie),
                422,
              ),
            ),
          );
          assert.deepEqual(foreign, missing);
          await expectStatus(
            await request(`/groups/${groupA.id}/expenses?limit=bad`),
            401,
          );
        },
      );

      await t.test(
        "HTTP validation preserves defaults and rejects malformed financial input",
        async () => {
          const configured = await expectStatus(
            await request("/groups", alice!.cookie, "POST", {
              name: "Validation",
              defaultCurrency: "usd",
            }),
            201,
          );
          assert.equal(configured.group.defaultCurrency, "USD");
          assert.equal(configured.group.type, "OTHER");
          assert.equal(configured.group.simplifyDebts, true);
          const members = await expectStatus(
            await request(`/groups/${configured.group.id}`, alice!.cookie),
            200,
          );
          assert.equal(
            members.members.length,
            1,
            "omitted members defaults to an empty list plus owner",
          );
          for (const patch of [
            { unexpected: "field" },
            { amount: 10.01 },
            { currency: "US" },
            { spentAt: "not-a-date" },
            { categoryId: "not-a-uuid" },
            { idempotencyKey: "00000000-0000-4000-0000-000000000001" },
            { payers: [] },
            { participants: [] },
          ]) {
            await expectStatus(
              await request(
                `/groups/${groupA.id}/expenses`,
                alice!.cookie,
                "POST",
                expenseBody(groupA, patch),
              ),
              422,
            );
          }
          await expectStatus(
            await request("/groups", alice!.cookie, "POST", {
              name: "Too many seats",
              members: Array.from({ length: 101 }, () => ({
                displayName: "Seat",
              })),
            }),
            422,
          );
          const { rows } = await pool.query(
            "SELECT count(*) FROM expenses WHERE group_id=$1",
            [groupA.id],
          );
          assert.equal(
            rows[0].count,
            "1",
            "invalid requests must not create financial rows",
          );
          const maximum = await expectStatus(
            await request("/groups", alice!.cookie, "POST", {
              name: "Maximum seats",
              members: Array.from({ length: 100 }, () => ({
                displayName: "Seat",
              })),
            }),
            201,
          );
          const maximumDetail = await expectStatus(
            await request(`/groups/${maximum.group.id}`, alice!.cookie),
            200,
          );
          assert.equal(
            maximumDetail.members.length,
            101,
            "100 requested seats plus owner remain supported",
          );
          // The browser splits between everyone by default, so a full group must fit.
          const everyone = maximumDetail.members.map((m: { id: string }) => m.id);
          const sharedByAll = await expectStatus(
            await request(
              `/groups/${maximum.group.id}/expenses`,
              alice!.cookie,
              "POST",
              {
                description: "Shared by all",
                amount: "101.00",
                currency: "USD",
                payers: [{ memberId: everyone[0], amount: "101.00" }],
                participants: everyone.map((memberId: string) => ({ memberId })),
              },
            ),
            201,
          );
          assert.deepEqual(
            sharedByAll.shares.map((s: { amount: string }) => s.amount),
            everyone.map(() => "1.00"),
          );
        },
      );

      // Bad input must be refused as a client error, not surface as a database 500 or be stored.
      const invalid = await createGroup(alice!.cookie, "Invalid input");
      const postInvalid = async (extra: Record<string, unknown>) =>
        (
          await request(
            `/groups/${invalid.id}/expenses`,
            alice!.cookie,
            "POST",
            expenseBody(invalid, extra),
          )
        ).status;
      const settleInvalid = async (extra: Record<string, unknown>) =>
        (
          await request(`/groups/${invalid.id}/settlements`, alice!.cookie, "POST", {
            fromMemberId: invalid.placeholder,
            toMemberId: invalid.owner,
            amount: "1.00",
            currency: "USD",
            ...extra,
          })
        ).status;
      const invalidRows = async () =>
        (
          await pool.query(
            "SELECT (SELECT count(*) FROM expenses WHERE group_id=$1) e, (SELECT count(*) FROM settlements WHERE group_id=$1) s",
            [invalid.id],
          )
        ).rows;

      await t.test("zero expense amounts are validation errors", async () => {
        const before = await invalidRows();
        const statuses: Record<string, number> = {};
        for (const amount of ["0", "-0.00"]) {
          statuses[amount] = await postInvalid({
            amount,
            payers: [{ memberId: invalid.owner, amount }],
          });
        }
        assert.deepEqual(statuses, { "0": 422, "-0.00": 422 });
        assert.deepEqual(await invalidRows(), before);
      });

      await t.test(
        "malformed share and percentage values are validation errors",
        async () => {
          const before = await invalidRows();
          const statuses: Record<string, number> = {};
          for (const [splitMethod, value, other] of [
            ["SHARES", "1.5", "1"],
            ["SHARES", "9".repeat(19), "1"],
            ["PERCENTAGE", "abc", "50"],
            ["PERCENTAGE", "-5", "50"],
          ] as const) {
            statuses[`${splitMethod} ${value}`] = await postInvalid({
              splitMethod,
              participants: [
                { memberId: invalid.owner, value },
                { memberId: invalid.placeholder, value: other },
              ],
            });
          }
          assert.deepEqual(statuses, {
            "SHARES 1.5": 422,
            [`SHARES ${"9".repeat(19)}`]: 422,
            "PERCENTAGE abc": 422,
            "PERCENTAGE -5": 422,
          });
          assert.deepEqual(await invalidRows(), before);
        },
      );

      await t.test(
        "a member listed twice as payer is a validation error",
        async () => {
          const before = await invalidRows();
          const status = await postInvalid({
            payers: [
              { memberId: invalid.owner, amount: "5.00" },
              { memberId: invalid.owner, amount: "5.01" },
            ],
          });
          assert.equal(status, 422);
          assert.deepEqual(await invalidRows(), before);
        },
      );

      await t.test(
        "an expense category must be built in or belong to the expense's group",
        async () => {
          const category = async (groupId: string | null, deletedAt: Date | null = null) =>
            (
              await pool.query(
                "INSERT INTO categories (name, group_id, deleted_at) VALUES ('Synthetic', $1, $2) RETURNING id",
                [groupId, deletedAt],
              )
            ).rows[0].id as string;
          const before = await invalidRows();
          const rejected: Record<string, unknown> = {};
          for (const [label, categoryId] of [
            ["unknown", randomUUID()],
            ["another group's", await category(groupB.id)],
            ["deleted", await category(invalid.id, new Date())],
          ] as const) {
            const response = await request(
              `/groups/${invalid.id}/expenses`,
              alice!.cookie,
              "POST",
              expenseBody(invalid, { categoryId }),
            );
            rejected[label] =
              response.status === 404 ? await response.json() : response.status;
          }
          const notFound = { error: "Category not found", status: 404 };
          // One answer for all three, so a category id from another group cannot be probed.
          assert.deepEqual(rejected, {
            unknown: notFound,
            "another group's": notFound,
            deleted: notFound,
          });
          assert.deepEqual(await invalidRows(), before);
          for (const [path, categoryId] of [
            [invalid.id, await category(null)],
            [invalid.id, await category(invalid.id)],
            // An uppercase path id names the same group.
            [invalid.id.toUpperCase(), await category(invalid.id)],
          ] as const) {
            const { expense } = await expectStatus(
              await request(
                `/groups/${path}/expenses`,
                alice!.cookie,
                "POST",
                expenseBody(invalid, { categoryId }),
              ),
              201,
            );
            const stored = await pool.query(
              "SELECT category_id FROM expenses WHERE id=$1",
              [expense.id],
            );
            assert.equal(stored.rows[0].category_id, categoryId);
          }
        },
      );

      await t.test(
        "malformed group and expense ids are not found",
        async () => {
          const results: Record<string, unknown> = {};
          const expected: Record<string, unknown> = {};
          for (const path of ["", "/expenses", "/balances", "/settlements"]) {
            const response = await request(`/groups/not-a-uuid${path}`, alice!.cookie);
            results[`GET group${path}`] =
              response.status === 404 ? ((await response.json()) as any).error : response.status;
            expected[`GET group${path}`] = "Group not found";
          }
          for (const method of ["GET", "DELETE"]) {
            const response = await request(
              `/groups/${invalid.id}/expenses/not-a-uuid`,
              alice!.cookie,
              method,
            );
            results[`${method} expense`] =
              response.status === 404 ? ((await response.json()) as any).error : response.status;
            expected[`${method} expense`] = "Expense not found";
          }
          assert.deepEqual(results, expected);
        },
      );

      await t.test(
        "amounts beyond the ledger's 64-bit range are validation errors",
        async () => {
          // CLF has four decimals, so fifteen integer digits are nineteen digits of minor units.
          const huge = "999999999999999.9999";
          const max = "922337203685477.5807";
          const before = await invalidRows();
          const statuses = {
            expense: await postInvalid({
              amount: huge,
              currency: "CLF",
              payers: [{ memberId: invalid.owner, amount: huge }],
            }),
            settlement: await settleInvalid({ amount: huge, currency: "CLF" }),
            // Each adjustment fits, but the share they produce does not.
            adjustmentShare: await postInvalid({
              amount: "0.0001",
              currency: "CLF",
              splitMethod: "ADJUSTMENT",
              payers: [{ memberId: invalid.owner, amount: "0.0001" }],
              participants: [
                { memberId: invalid.owner, adjustment: max },
                { memberId: invalid.placeholder, adjustment: `-${max}` },
              ],
            }),
          };
          assert.deepEqual(statuses, {
            expense: 422,
            settlement: 422,
            adjustmentShare: 422,
          });
          assert.deepEqual(await invalidRows(), before);
        },
      );

      await t.test("null spentAt and settledAt are rejected", async () => {
        const before = await invalidRows();
        const statuses = {
          spentAt: await postInvalid({ spentAt: null }),
          settledAt: await settleInvalid({ settledAt: null }),
        };
        assert.deepEqual(statuses, { spentAt: 422, settledAt: 422 });
        assert.deepEqual(await invalidRows(), before);
      });

      await t.test("body validation failures name the field", async () => {
        const results: Record<string, unknown> = {};
        for (const [label, path, body] of [
          ["group", "/groups", {}],
          ["member", `/groups/${invalid.id}/members`, { displayName: "" }],
          ["expense", `/groups/${invalid.id}/expenses`, expenseBody(invalid, { amount: "12,50" })],
          ["settlement", `/groups/${invalid.id}/settlements`, {
            fromMemberId: invalid.placeholder,
            toMemberId: invalid.owner,
            amount: "abc",
            currency: "USD",
          }],
        ] as const) {
          const response = await request(path, alice!.cookie, "POST", body);
          const json = (await response.json()) as any;
          results[label] = {
            status: response.status,
            error: json.error,
            issue: typeof json.issues?.[0]?.path === "string" && typeof json.issues[0].message === "string",
          };
        }
        const expected = { status: 422, error: "Validation failed", issue: true };
        assert.deepEqual(results, {
          group: expected,
          member: expected,
          expense: expected,
          settlement: expected,
        });
      });

      await t.test("group detail carries the currency's decimal places", async () => {
        const exponents: Record<string, unknown> = {};
        for (const currency of ["USD", "JPY", "KWD"]) {
          const { group } = await expectStatus(
            await request("/groups", alice!.cookie, "POST", { name: currency, defaultCurrency: currency }),
            201,
          );
          exponents[currency] = (
            await expectStatus(await request(`/groups/${group.id}`, alice!.cookie), 200)
          ).currencyExponent;
        }
        assert.deepEqual(exponents, { USD: 2, JPY: 0, KWD: 3 });
      });

      await t.test(
        "balance reads retain a complete snapshot across expense creation and deletion",
        async (t) => {
          const connection = await pool.connect();
          const prototype = Object.getPrototypeOf(connection);
          connection.release();
          for (const mutation of ["create", "delete"] as const) {
            const group = await createGroup(
              alice!.cookie,
              `Snapshot ${mutation}`,
            );
            const payload = expenseBody(group, {
              amount: "10.00",
              payers: [{ memberId: group.owner, amount: "10.00" }],
            });
            const originalExpense = await expectStatus(
              await request(
                `/groups/${group.id}/expenses`,
                alice!.cookie,
                "POST",
                payload,
              ),
              201,
            );
            const before = await expectStatus(
              await request(`/groups/${group.id}/balances`, alice!.cookie),
              200,
            );
            assert.equal(before.balances.length, 2);
            let coordinated = false;
            const afterRead = async (result: any) => {
              assert.equal(
                result.rows.length,
                1,
                "a real payer read must precede the concurrent write",
              );
              if (mutation === "create") {
                await expectStatus(
                  await request(
                    `/groups/${group.id}/expenses`,
                    alice!.cookie,
                    "POST",
                    payload,
                  ),
                  201,
                );
              } else {
                await expectStatus(
                  await request(
                    `/groups/${group.id}/expenses/${originalExpense.expense.id}`,
                    alice!.cookie,
                    "DELETE",
                  ),
                  200,
                );
              }
              return result;
            };
            const original = prototype.query;
            // Coordinate a real committed write without replacing query data or
            // mocking the database's isolation, authorization or balance logic.
            const query = t.mock.method(
              prototype,
              "query",
              function (this: any, ...args: any[]) {
                const text =
                  typeof args[0] === "string" ? args[0] : args[0]?.text;
                const values = Array.isArray(args[1])
                  ? args[1]
                  : args[0]?.values;
                if (
                  coordinated ||
                  !text?.startsWith("select ") ||
                  !text.includes('from "expenses"') ||
                  !text.includes('"expense_payers"') ||
                  !values?.includes(group.id)
                ) {
                  return original.apply(this, args);
                }
                coordinated = true;
                const callbackIndex = args.findIndex(
                  (arg) => typeof arg === "function",
                );
                if (callbackIndex >= 0) {
                  const callback = args[callbackIndex];
                  args[callbackIndex] = (error: unknown, result: any) => {
                    if (error) return callback(error);
                    afterRead(result).then(
                      (value) => callback(null, value),
                      (error) => callback(error),
                    );
                  };
                  return original.apply(this, args);
                }
                return Promise.resolve(original.apply(this, args)).then(
                  afterRead,
                );
              },
            );
            let overlapping: Response;
            try {
              overlapping = await request(
                `/groups/${group.id}/balances`,
                alice!.cookie,
              );
            } finally {
              query.mock.restore();
            }
            assert.equal(
              coordinated,
              true,
              "the write must occur at the intended read boundary",
            );
            const snapshot = await expectStatus(overlapping!, 200);
            assert.deepEqual(snapshot.balances, before.balances, mutation);
            assert.deepEqual(snapshot.transfers, before.transfers, mutation);
            const after = await expectStatus(
              await request(`/groups/${group.id}/balances`, alice!.cookie),
              200,
            );
            assert.deepEqual(
              after.balances,
              mutation === "delete"
                ? []
                : before.balances.map((balance: any) => ({
                    ...balance,
                    amount: balance.amount.startsWith("-") ? "-10.00" : "10.00",
                  })),
              "the next read must see the complete committed change",
            );
          }
        },
      );

      await t.test(
        "a deletion binds its expense to the authorized group without side effects",
        async () => {
          const before = await pool.query(
            "SELECT (SELECT count(*) FROM expense_versions) AS versions, (SELECT count(*) FROM activity_log) AS activity",
          );
          await expectStatus(
            await request(
              `/groups/${groupA.id}/expenses/${createdB.expense.id}`,
              alice!.cookie,
              "DELETE",
            ),
            404,
          );
          const after = await pool.query(
            "SELECT (SELECT count(*) FROM expense_versions) AS versions, (SELECT count(*) FROM activity_log) AS activity",
          );
          assert.deepEqual(after.rows, before.rows);
          const victim = await pool.query(
            "SELECT deleted_at FROM expenses WHERE id=$1",
            [createdB.expense.id],
          );
          assert.equal(victim.rows[0].deleted_at, null);
          await expectStatus(
            await request(
              `/groups/${groupB.id}/expenses/${createdB.expense.id}`,
              bob!.cookie,
            ),
            200,
          );
        },
      );

      await t.test(
        "foreign member IDs are rejected without partial financial writes",
        async () => {
          const before = await pool.query("SELECT count(*) FROM expenses");
          for (const extra of [
            { participants: [{ memberId: groupB.owner }] },
            { payers: [{ memberId: groupB.owner, amount: "10.01" }] },
          ]) {
            await expectStatus(
              await request(
                `/groups/${groupA.id}/expenses`,
                alice!.cookie,
                "POST",
                expenseBody(groupA, extra),
              ),
              403,
            );
          }
          assert.deepEqual(
            (await pool.query("SELECT count(*) FROM expenses")).rows,
            before.rows,
          );
          const settlementsBefore = await pool.query(
            "SELECT count(*) FROM settlements",
          );
          await expectStatus(
            await request(
              `/groups/${groupA.id}/settlements`,
              alice!.cookie,
              "POST",
              {
                fromMemberId: groupB.owner,
                toMemberId: groupA.owner,
                amount: "1.00",
                currency: "USD",
              },
            ),
            403,
          );
          assert.deepEqual(
            (await pool.query("SELECT count(*) FROM settlements")).rows,
            settlementsBefore.rows,
          );
        },
      );

      await t.test(
        "viewer can read but cannot create, delete, settle or add members",
        async () => {
          await pool.query(
            "INSERT INTO group_members (group_id,user_id,display_name,role) VALUES ($1,$2,'Viewer','VIEWER')",
            [groupA.id, bob!.id],
          );
          const detail = await expectStatus(
            await request(`/groups/${groupA.id}`, bob!.cookie),
            200,
          );
          assert.equal(detail.viewerRole, "VIEWER");
          await expectStatus(
            await request(`/groups/${groupA.id}/expenses`, bob!.cookie),
            200,
          );
          await expectStatus(
            await request(
              `/groups/${groupA.id}/expenses`,
              bob!.cookie,
              "POST",
              expenseBody(),
            ),
            403,
          );
          await expectStatus(
            await request(
              `/groups/${groupA.id}/expenses/${createdA.expense.id}`,
              bob!.cookie,
              "DELETE",
            ),
            403,
          );
          await expectStatus(
            await request(
              `/groups/${groupA.id}/settlements`,
              bob!.cookie,
              "POST",
              {
                fromMemberId: groupA.placeholder,
                toMemberId: groupA.owner,
                amount: "1.00",
                currency: "USD",
              },
            ),
            403,
          );
          await expectStatus(
            await request(`/groups/${groupA.id}/members`, bob!.cookie, "POST", {
              displayName: "Other",
            }),
            403,
          );
          await pool.query(
            "UPDATE group_members SET deleted_at=now() WHERE group_id=$1 AND user_id=$2",
            [groupA.id, bob!.id],
          );
          await expectStatus(
            await request(`/groups/${groupA.id}`, bob!.cookie),
            404,
          );
        },
      );

      await t.test(
        "members can write expenses and owners and admins can add placeholder seats",
        async () => {
          await pool.query(
            "UPDATE group_members SET role='MEMBER', deleted_at=null WHERE group_id=$1 AND user_id=$2",
            [groupA.id, bob!.id],
          );
          const groupPath = `/groups/${groupA.id}`;
          const memberDetail = await expectStatus(
            await request(groupPath, bob!.cookie),
            200,
          );
          assert.equal(memberDetail.viewerRole, "MEMBER");
          const expense = await expectStatus(
            await request(
              `/groups/${groupA.id}/expenses`,
              bob!.cookie,
              "POST",
              expenseBody(),
            ),
            201,
          );
          await expectStatus(
            await request(
              `/groups/${groupA.id}/expenses/${expense.expense.id}`,
              bob!.cookie,
              "DELETE",
            ),
            200,
          );
          await expectStatus(
            await request(`/groups/${groupA.id}/members`, bob!.cookie, "POST", {
              displayName: "Other",
            }),
            403,
          );
          await pool.query(
            "UPDATE group_members SET role='ADMIN' WHERE group_id=$1 AND user_id=$2",
            [groupA.id, bob!.id],
          );
          const adminDetail = await expectStatus(
            await request(groupPath, bob!.cookie),
            200,
          );
          assert.equal(adminDetail.viewerRole, "ADMIN");
          const adminAdded = await expectStatus(
            await request(`${groupPath}/members`, bob!.cookie, "POST", {
              displayName: "Other",
            }),
            201,
          );
          const ownerAdded = await expectStatus(
            await request(`${groupPath}/members`, alice!.cookie, "POST", {
              displayName: "Other",
            }),
            201,
          );
          assert.notEqual(adminAdded.member.id, ownerAdded.member.id);
          const updatedDetail = await expectStatus(
            await request(groupPath, alice!.cookie),
            200,
          );
          assert.equal(updatedDetail.viewerRole, "OWNER");
          for (const { member } of [adminAdded, ownerAdded]) {
            assert.deepEqual(
              updatedDetail.members.find((entry: { id: string }) => entry.id === member.id),
              {
                id: member.id,
                userId: null,
                displayName: "Other",
                role: "MEMBER",
                defaultShareWeight: 1,
                placeholder: true,
              },
            );
          }
          await pool.query(
            "UPDATE group_members SET deleted_at=now() WHERE group_id=$1 AND user_id=$2",
            [groupA.id, bob!.id],
          );
        },
      );

      await t.test(
        "a database failure rolls back expense, payers, shares and activity",
        async () => {
          const counts = () =>
            pool.query(
              "SELECT (SELECT count(*) FROM expenses) e, (SELECT count(*) FROM expense_payers) p, (SELECT count(*) FROM expense_shares) s, (SELECT count(*) FROM activity_log) a",
            );
          const before = await counts();
          await pool.query(
            "CREATE FUNCTION fail_test_activity() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type='EXPENSE_CREATED' THEN RAISE EXCEPTION 'synthetic integration failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_test_activity BEFORE INSERT ON activity_log FOR EACH ROW EXECUTE FUNCTION fail_test_activity()",
          );
          try {
            await expectStatus(
              await request(
                `/groups/${groupA.id}/expenses`,
                alice!.cookie,
                "POST",
                expenseBody(),
              ),
              500,
            );
            assert.deepEqual((await counts()).rows, before.rows);
          } finally {
            await pool.query(
              "DROP TRIGGER fail_test_activity ON activity_log; DROP FUNCTION fail_test_activity()",
            );
          }
        },
      );

      await t.test(
        "expense replay returns the original split and does not duplicate rows",
        async () => {
          const idempotencyKey = randomUUID();
          const body = expenseBody(groupA, { idempotencyKey });
          const first = await expectStatus(
            await request(
              `/groups/${groupA.id}/expenses`,
              alice!.cookie,
              "POST",
              body,
            ),
            201,
          );
          const replayResponse = await request(
            `/groups/${groupA.id}/expenses`,
            alice!.cookie,
            "POST",
            body,
          );
          assert.deepEqual(await expectStatus(replayResponse, 201), first);
          const changedCurrency = await request(
            `/groups/${groupA.id}/expenses`,
            alice!.cookie,
            "POST",
            {
              ...body,
              amount: "10",
              currency: "JPY",
              payers: [{ memberId: groupA.owner, amount: "10" }],
            },
          );
          await expectStatus(changedCurrency, 409);
          const rows = await pool.query(
            "SELECT count(*) FROM expenses WHERE group_id=$1 AND idempotency_key=$2",
            [groupA.id, idempotencyKey],
          );
          assert.equal(rows.rows[0].count, "1");
        },
      );

      await t.test(
        "settlement replay returns the original and refuses a changed request",
        async () => {
          const body = {
            fromMemberId: groupA.placeholder,
            toMemberId: groupA.owner,
            amount: "1.00",
            currency: "USD",
            idempotencyKey: randomUUID(),
          };
          const first = await expectStatus(
            await request(
              `/groups/${groupA.id}/settlements`,
              alice!.cookie,
              "POST",
              body,
            ),
            201,
          );
          const replay = await expectStatus(
            await request(
              `/groups/${groupA.id}/settlements`,
              alice!.cookie,
              "POST",
              body,
            ),
            201,
          );
          assert.deepEqual(replay, first);
          await expectStatus(
            await request(
              `/groups/${groupA.id}/settlements`,
              alice!.cookie,
              "POST",
              { ...body, amount: "1", currency: "JPY" },
            ),
            409,
          );
        },
      );

      async function concurrentReplay(
        table: "expenses" | "settlements",
        body: unknown,
      ) {
        const activityType =
          table === "expenses" ? "EXPENSE_CREATED" : "SETTLEMENT_RECORDED";
        const countActivity = async () =>
          (
            await pool.query(
              "SELECT count(*) FROM activity_log WHERE group_id=$1 AND type=$2",
              [groupA.id, activityType],
            )
          ).rows[0].count as string;
        const activityBefore = BigInt(await countActivity());
        const lock = await pool.connect();
        await lock.query("SELECT pg_advisory_lock(741852963)");
        await pool.query(
          `CREATE FUNCTION pause_test_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(741852963); RETURN NEW; END $$; CREATE TRIGGER pause_test_insert BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION pause_test_insert()`,
        );
        let responses: Promise<Response[]> | undefined;
        try {
          responses = Promise.all([
            request(
              `/groups/${groupA.id}/${table}`,
              alice!.cookie,
              "POST",
              body,
            ),
            request(
              `/groups/${groupA.id}/${table}`,
              alice!.cookie,
              "POST",
              body,
            ),
          ]);
          const deadline = Date.now() + 5000;
          let waiting = 0;
          while (Date.now() < deadline) {
            const result = await lock.query(
              "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'",
            );
            waiting = Number(result.rows[0].count);
            if (waiting === 2) break;
            await delay(10);
          }
          assert.equal(
            waiting,
            2,
            "both requests must pass the replay read before insertion resumes",
          );
        } finally {
          await lock.query("SELECT pg_advisory_unlock(741852963)");
          lock.release();
          if (responses) await responses;
          await pool.query(
            `DROP TRIGGER pause_test_insert ON ${table}; DROP FUNCTION pause_test_insert()`,
          );
        }
        const results = await responses!;
        for (const response of results) assert.equal(response.status, 201);
        const [one, two] = await Promise.all(
          results.map((response) => response.json()),
        );
        assert.deepEqual(one, two);
        const key = (body as { idempotencyKey: string }).idempotencyKey;
        const count = await pool.query(
          `SELECT count(*) FROM ${table} WHERE group_id=$1 AND idempotency_key=$2`,
          [groupA.id, key],
        );
        assert.equal(count.rows[0].count, "1");
        assert.equal(BigInt(await countActivity()) - activityBefore, 1n);
      }

      await t.test(
        "concurrent expense retries return one complete result",
        async () => {
          await concurrentReplay(
            "expenses",
            expenseBody(groupA, { idempotencyKey: randomUUID() }),
          );
        },
      );
      await t.test(
        "concurrent settlement retries return one complete result",
        async () => {
          await concurrentReplay("settlements", {
            fromMemberId: groupA.placeholder,
            toMemberId: groupA.owner,
            amount: "1.00",
            currency: "USD",
            idempotencyKey: randomUUID(),
          });
        },
      );

      await t.test(
        "a legitimate delete snapshots the expense and excludes it from balances",
        async () => {
          await expectStatus(
            await request(
              `/groups/${groupA.id}/expenses/${createdA.expense.id}`,
              alice!.cookie,
              "DELETE",
            ),
            200,
          );
          await expectStatus(
            await request(
              `/groups/${groupA.id}/expenses/${createdA.expense.id}`,
              alice!.cookie,
            ),
            404,
          );
          const versions = await pool.query(
            "SELECT snapshot FROM expense_versions WHERE expense_id=$1",
            [createdA.expense.id],
          );
          assert.equal(versions.rowCount, 1);
          assert.equal(versions.rows[0].snapshot.expense.amount, "1001");
          assert.equal(versions.rows[0].snapshot.payers.length, 1);
          assert.equal(versions.rows[0].snapshot.shares.length, 2);
          await expectStatus(
            await request(
              `/groups/${groupA.id}/expenses/${createdA.expense.id}`,
              alice!.cookie,
              "DELETE",
            ),
            404,
          );
        },
      );

      await t.test(
        "overlapping deletes create one snapshot and return success or not found",
        async () => {
          const created = await expectStatus(
            await request(
              `/groups/${groupA.id}/expenses`,
              alice!.cookie,
              "POST",
              expenseBody(),
            ),
            201,
          );
          const lock = await pool.connect();
          let responses: Promise<Response[]> | undefined;
          try {
            await lock.query("BEGIN");
            await lock.query("SELECT id FROM expenses WHERE id=$1 FOR UPDATE", [
              created.expense.id,
            ]);
            responses = Promise.all(
              [0, 1].map(() =>
                request(
                  `/groups/${groupA.id}/expenses/${created.expense.id}`,
                  alice!.cookie,
                  "DELETE",
                ),
              ),
            );
            const deadline = Date.now() + 5000;
            let waiting = 0;
            while (Date.now() < deadline) {
              const result = await pool.query(
                "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
              );
              waiting = Number(result.rows[0].count);
              if (waiting === 2) break;
              await delay(10);
            }
            assert.equal(
              waiting,
              2,
              "both delete requests must wait on the controlled lock",
            );
          } finally {
            await lock.query("COMMIT");
            lock.release();
            if (responses) await responses;
          }
          const results = await responses!;
          assert.deepEqual(
            results.map((response) => response.status).sort(),
            [200, 404],
          );
          const versions = await pool.query(
            "SELECT count(*) FROM expense_versions WHERE expense_id=$1",
            [created.expense.id],
          );
          const activity = await pool.query(
            "SELECT count(*) FROM activity_log WHERE expense_id=$1 AND type='EXPENSE_DELETED'",
            [created.expense.id],
          );
          assert.equal(versions.rows[0].count, "1");
          assert.equal(activity.rows[0].count, "1");
        },
      );

      await t.test(
        "recording suggested transfers settles the trip to zero",
        async () => {
          const before = await expectStatus(
            await request(`/groups/${groupA.id}/balances`, alice!.cookie),
            200,
          );
          assert.ok(before.transfers.length > 0);
          for (const transfer of before.transfers) {
            await expectStatus(
              await request(
                `/groups/${groupA.id}/settlements`,
                alice!.cookie,
                "POST",
                {
                  fromMemberId: transfer.fromMemberId,
                  toMemberId: transfer.toMemberId,
                  amount: transfer.amount,
                  currency: transfer.currency,
                  idempotencyKey: randomUUID(),
                },
              ),
              201,
            );
          }
          const after = await expectStatus(
            await request(`/groups/${groupA.id}/balances`, alice!.cookie),
            200,
          );
          assert.deepEqual(after.balances, []);
          assert.deepEqual(after.transfers, []);
        },
      );

      // Without its listeners the pool turns a lost connection into an uncaught
      // exception, which fails this test. Do not listen for "error" in here.
      await t.test(
        "the API outlives a dropped database connection, idle or in use",
        async () => {
          await Promise.all([
            pool.query("SELECT pg_sleep(0.05)"),
            pool.query("SELECT pg_sleep(0.05)"),
          ]);
          assert.ok(pool.idleCount >= 2, "needs an idle connection to drop");
          await pool.query(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
          );
          for (let i = 0; pool.totalCount > 1 && i < 100; i++) await delay(20);
          assert.equal(pool.totalCount, 1, "the pool forgets the lost ones");

          const held = await pool.connect();
          try {
            const { rows } = await held.query("SELECT pg_backend_pid() AS pid");
            await pool.query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
            await delay(50);
            await assert.rejects(held.query("SELECT 1"));
          } finally {
            held.release(true);
          }

          await expectStatus(await request("/groups", alice!.cookie), 200);
        },
      );
    } finally {
      await pool.end();
    }
  },
);
