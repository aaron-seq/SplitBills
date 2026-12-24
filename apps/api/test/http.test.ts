/**
 * Request-level checks against a real PostgreSQL database.
 *
 * Needs DATABASE_URL pointing at a database with the schema applied
 * (`pnpm db:push`), plus the variables env.ts requires. CI runs this in the
 * schema job, which has a pgvector service. It never touches the network
 * beyond that database.
 *
 *   pnpm --filter @splitbills/api test:http
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import {
  and,
  categories,
  db,
  eq,
  expenses,
  expenseVersions,
  groupMembers,
  pool,
  sessions,
  settlements,
  sql,
} from "@splitbills/db";

import { createApp } from "../src/app.ts";

const app = createApp();
const ORIGIN = process.env.WEB_ORIGIN ?? "http://localhost:3000";

type Res = { status: number; body: any };

async function call(method: string, path: string, cookie?: string, body?: unknown): Promise<Res> {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

let visitors = 0;

async function signUp(label: string): Promise<{ cookie: string; userId: string }> {
  const email = `${label}-${randomUUID()}@example.test`;
  // Sign-ups are limited per address, so each person here gets their own.
  const remoteAddress = `198.51.100.${++visitors}`;
  const res = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ email, password: "correct-horse-battery-staple", name: label }),
    },
    { incoming: { socket: { remoteAddress } } },
  );
  assert.equal(res.status, 200, `sign-up for ${label} should succeed`);
  const body = (await res.json()) as { user: { id: string } };
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  assert.ok(cookie, "sign-up should set a session cookie");
  return { cookie, userId: body.user.id };
}

async function addSeat(groupId: string, userId: string, role: "VIEWER" | "MEMBER" | "ADMIN") {
  const [row] = await db
    .insert(groupMembers)
    .values({ groupId, userId, displayName: role.toLowerCase(), role })
    .returning();
  return row!.id;
}

let owner: { cookie: string; userId: string };
let viewer: { cookie: string; userId: string };
let member: { cookie: string; userId: string };
let admin: { cookie: string; userId: string };
let outsider: { cookie: string; userId: string };
let groupA: string;
let groupB: string;
let ownerSeatA: string;
let placeholderA: string;
let ownerSeatB: string;
/** A group of its own for values at the edge of what fits, so no other test sees them. */
let limitsGroup: string;
let limitsOwner: string;

async function createExpense(cookie: string, groupId: string, payer: string, extra: object = {}) {
  return call("POST", `/api/groups/${groupId}/expenses`, cookie, {
    description: "Dinner",
    amount: "30.00",
    currency: "USD",
    payers: [{ memberId: payer, amount: "30.00" }],
    participants: [{ memberId: payer }],
    ...extra,
  });
}

before(async () => {
  owner = await signUp("owner");
  viewer = await signUp("viewer");
  member = await signUp("member");
  admin = await signUp("admin");
  outsider = await signUp("outsider");

  const a = await call("POST", "/api/groups", owner.cookie, {
    name: "Trip",
    members: [{ displayName: "Placeholder" }],
  });
  assert.equal(a.status, 201);
  groupA = a.body.group.id;

  const b = await call("POST", "/api/groups", outsider.cookie, { name: "Other" });
  assert.equal(b.status, 201);
  groupB = b.body.group.id;

  const detailA = await call("GET", `/api/groups/${groupA}`, owner.cookie);
  ownerSeatA = detailA.body.members.find((m: any) => m.userId === owner.userId).id;
  placeholderA = detailA.body.members.find((m: any) => m.placeholder).id;
  const detailB = await call("GET", `/api/groups/${groupB}`, outsider.cookie);
  ownerSeatB = detailB.body.members[0].id;

  const limits = await call("POST", "/api/groups", owner.cookie, { name: "Limits" });
  limitsGroup = limits.body.group.id;
  const detailLimits = await call("GET", `/api/groups/${limitsGroup}`, owner.cookie);
  limitsOwner = detailLimits.body.members[0].id;

  await addSeat(groupA, viewer.userId, "VIEWER");
  await addSeat(groupA, member.userId, "MEMBER");
  await addSeat(groupA, admin.userId, "ADMIN");
});

async function recordSettlement(cookie: string, groupId: string, extra: object = {}) {
  return call("POST", `/api/groups/${groupId}/settlements`, cookie, {
    fromMemberId: placeholderA,
    toMemberId: ownerSeatA,
    amount: "12.50",
    currency: "USD",
    ...extra,
  });
}

after(async () => {
  await pool.end();
});

describe("sign-up", () => {
  test("a new user can sign up and read their own profile", async () => {
    const res = await call("GET", "/api/me", owner.cookie);
    assert.equal(res.status, 200);
    assert.equal(res.body.user.id, owner.userId);
  });

  test("using the app renews the session cookie, once a day at most", async () => {
    // The token alone: with the cached copy, the database is not asked at all.
    const cookie = owner.cookie.split("; ").find((c) => c.includes("session_token="))!;
    const me = () => app.request("/api/me", { headers: { origin: ORIGIN, cookie } });
    assert.deepEqual((await me()).headers.getSetCookie(), [], "a new session is left alone");

    const inTenDays = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    await db.update(sessions).set({ expiresAt: inTenDays }).where(eq(sessions.userId, owner.userId));
    const renewed = (await me()).headers.getSetCookie();
    assert.equal(renewed.length, 1);
    assert.ok(renewed[0]!.startsWith(cookie.split("=")[0]!));
    assert.match(renewed[0]!, /Max-Age=2592000/i);
    assert.deepEqual((await me()).headers.getSetCookie(), []);
  });
});

describe("access control matrix", () => {
  const reads = (g: () => string) => [
    ["GET", () => `/api/groups/${g()}`],
    ["GET", () => `/api/groups/${g()}/balances`],
    ["GET", () => `/api/groups/${g()}/expenses`],
    ["GET", () => `/api/groups/${g()}/settlements`],
  ] as const;

  test("anonymous callers get 401 on every group route", async () => {
    for (const [method, path] of reads(() => groupA)) {
      assert.equal((await call(method, path())).status, 401, path());
    }
    assert.equal((await createExpense("", groupA, ownerSeatA)).status, 401);
  });

  test("non-members get 404 on reads and writes, so group ids cannot be probed", async () => {
    for (const [method, path] of reads(() => groupA)) {
      assert.equal((await call(method, path(), outsider.cookie)).status, 404, path());
    }
    assert.equal((await createExpense(outsider.cookie, groupA, ownerSeatA)).status, 404);
    const add = await call("POST", `/api/groups/${groupA}/members`, outsider.cookie, {
      displayName: "x",
    });
    assert.equal(add.status, 404);
  });

  test("viewers can read but not write", async () => {
    for (const [method, path] of reads(() => groupA)) {
      assert.equal((await call(method, path(), viewer.cookie)).status, 200, path());
    }
    assert.equal((await createExpense(viewer.cookie, groupA, ownerSeatA)).status, 403);
    const settle = await call("POST", `/api/groups/${groupA}/settlements`, viewer.cookie, {
      fromMemberId: placeholderA,
      toMemberId: ownerSeatA,
      amount: "1.00",
      currency: "USD",
    });
    assert.equal(settle.status, 403);
  });

  test("members can write expenses but not add people; admins and owners can", async () => {
    assert.equal((await createExpense(member.cookie, groupA, ownerSeatA)).status, 201);
    const asMember = await call("POST", `/api/groups/${groupA}/members`, member.cookie, {
      displayName: "Sam",
    });
    assert.equal(asMember.status, 403);
    const asAdmin = await call("POST", `/api/groups/${groupA}/members`, admin.cookie, {
      displayName: "Kim",
    });
    assert.equal(asAdmin.status, 201);
    const asOwner = await call("POST", `/api/groups/${groupA}/members`, owner.cookie, {
      displayName: "Sam",
    });
    assert.equal(asOwner.status, 201);
  });

  test("an id from another group is 404 under this group's URL, for reads and deletes", async () => {
    const created = await createExpense(outsider.cookie, groupB, ownerSeatB);
    assert.equal(created.status, 201);
    const foreignId = created.body.expense.id;

    const read = await call("GET", `/api/groups/${groupA}/expenses/${foreignId}`, owner.cookie);
    assert.equal(read.status, 404);

    const del = await call("DELETE", `/api/groups/${groupA}/expenses/${foreignId}`, owner.cookie);
    assert.equal(del.status, 404);

    const [row] = await db.select().from(expenses).where(eq(expenses.id, foreignId));
    assert.equal(row?.deletedAt, null, "the other group's expense must be untouched");
  });

  test("members of another group cannot be named as payers", async () => {
    const res = await createExpense(owner.cookie, groupA, ownerSeatB);
    assert.equal(res.status, 403);
  });
});

describe("input errors are 4xx, not 500", () => {
  test("malformed ids are 404", async () => {
    assert.equal((await call("GET", "/api/groups/not-a-uuid", owner.cookie)).status, 404);
    const res = await call("GET", `/api/groups/${groupA}/expenses/not-a-uuid`, owner.cookie);
    assert.equal(res.status, 404);
  });

  test("a zero amount is 422", async () => {
    const res = await createExpense(owner.cookie, groupA, ownerSeatA, {
      amount: "0.00",
      payers: [{ memberId: ownerSeatA, amount: "0.00" }],
    });
    assert.equal(res.status, 422);
  });

  test("a bad share count is 422", async () => {
    const res = await createExpense(owner.cookie, groupA, ownerSeatA, {
      splitMethod: "SHARES",
      participants: [{ memberId: ownerSeatA, value: "1.5" }],
    });
    assert.equal(res.status, 422);
  });

  test("the same member twice as payer is 422", async () => {
    const res = await createExpense(owner.cookie, groupA, ownerSeatA, {
      payers: [
        { memberId: ownerSeatA, amount: "15.00" },
        { memberId: ownerSeatA, amount: "15.00" },
      ],
    });
    assert.equal(res.status, 422);
  });

  test("a category from another group is 404", async () => {
    const [foreign] = await db
      .insert(categories)
      .values({ name: "Other group's category", groupId: groupB })
      .returning();
    const res = await createExpense(owner.cookie, groupA, ownerSeatA, { categoryId: foreign!.id });
    assert.equal(res.status, 404);
    const unknown = await createExpense(owner.cookie, groupA, ownerSeatA, {
      categoryId: randomUUID(),
    });
    assert.equal(unknown.status, 404);
  });

  test("built-in categories are accepted and deleted ones are 404", async () => {
    const [builtIn] = await db.insert(categories).values({ name: "Built-in" }).returning();
    const ok = await createExpense(owner.cookie, groupA, ownerSeatA, { categoryId: builtIn!.id });
    assert.equal(ok.status, 201);
    const [gone] = await db
      .insert(categories)
      .values({ name: "Gone", groupId: groupA, deletedAt: new Date() })
      .returning();
    const res = await createExpense(owner.cookie, groupA, ownerSeatA, { categoryId: gone!.id });
    assert.equal(res.status, 404);
  });

  test("a bad percentage is 422 and the message does not echo the input", async () => {
    const res = await createExpense(owner.cookie, groupA, ownerSeatA, {
      splitMethod: "PERCENTAGE",
      participants: [{ memberId: ownerSeatA, value: "<b>150</b>" }],
    });
    assert.equal(res.status, 422);
    assert.ok(!JSON.stringify(res.body).includes("<b>"));
  });

  test("a value on an EQUAL split or an adjustment on a SHARES split is 422", async () => {
    const equal = await createExpense(owner.cookie, groupA, ownerSeatA, {
      participants: [{ memberId: ownerSeatA, value: "5.00" }],
    });
    assert.equal(equal.status, 422);
    const shares = await createExpense(owner.cookie, groupA, ownerSeatA, {
      splitMethod: "SHARES",
      participants: [{ memberId: ownerSeatA, value: "1", adjustment: "1.00" }],
    });
    assert.equal(shares.status, 422);
  });

  test("dates must be ISO 8601 with an offset and a four-digit year", async () => {
    for (const spentAt of ["+200000-01-01T00:00:00Z", null, "yesterday", "2026-12-21"]) {
      const res = await createExpense(owner.cookie, groupA, ownerSeatA, { spentAt });
      assert.equal(res.status, 422, String(spentAt));
    }
    const ok = await createExpense(owner.cookie, groupA, ownerSeatA, {
      spentAt: "2026-12-21T09:30:00+05:30",
    });
    assert.equal(ok.status, 201);
    const settle = await recordSettlement(owner.cookie, groupA, { settledAt: "+200000-01-01T00:00:00Z" });
    assert.equal(settle.status, 422);
  });

  test("a date outside the years 0100 to 9999 in UTC is 422", async () => {
    for (const date of [
      "0000-06-01T00:00:00Z",
      "0026-12-22T00:00:00Z", // a two-digit year would come back as another date
      "0100-01-01T00:00:00+01:00", // still year 0099 in UTC
      "9999-12-31T23:59:59-23:59", // already year 10000 in UTC
    ]) {
      const expense = await createExpense(owner.cookie, groupA, ownerSeatA, { spentAt: date });
      assert.equal(expense.status, 422, `spentAt ${date}`);
      const settle = await recordSettlement(owner.cookie, groupA, { settledAt: date });
      assert.equal(settle.status, 422, `settledAt ${date}`);
    }
    for (const date of ["0100-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z"]) {
      const expense = await createExpense(owner.cookie, limitsGroup, limitsOwner, { spentAt: date });
      assert.equal(expense.status, 201, `spentAt ${date}`);
      assert.equal(expense.body.expense.spentAt, date);
    }
  });

  test("a null character is 422 in every text field", async () => {
    const nul = "a\u0000b";
    const attempts: [string, Promise<Res>][] = [
      ["expense description", createExpense(owner.cookie, groupA, ownerSeatA, { description: nul })],
      ["expense notes", createExpense(owner.cookie, groupA, ownerSeatA, { notes: nul })],
      ["settlement method", recordSettlement(owner.cookie, groupA, { method: nul })],
      ["settlement notes", recordSettlement(owner.cookie, groupA, { notes: nul })],
      ["group name", call("POST", "/api/groups", owner.cookie, { name: nul })],
      ["group description", call("POST", "/api/groups", owner.cookie, { name: "x", description: nul })],
      ["group seat", call("POST", "/api/groups", owner.cookie, { name: "x", members: [{ displayName: nul }] })],
      ["member name", call("POST", `/api/groups/${groupA}/members`, owner.cookie, { displayName: nul })],
    ];
    for (const [field, attempt] of attempts) {
      const res = await attempt;
      assert.equal(res.status, 422, field);
      assert.equal(res.body.error, "Validation failed", field);
    }
    const others = await createExpense(owner.cookie, groupA, ownerSeatA, {
      description: "Café 🍕\t\u0001",
      notes: "two\nlines",
    });
    assert.equal(others.status, 201);
    assert.equal(others.body.expense.description, "Café 🍕\t\u0001");
  });

  test("bad profile fields and tokens are 4xx on the auth routes too", async () => {
    const nul = "a\u0000b";
    const attempts: [string, object][] = [
      ["update-user", { name: nul }],
      ["update-user", { name: null }],
      ["update-user", { image: nul }],
      ["update-user", { image: [nul] }],
      ["update-user", { locale: nul }],
      ["update-user", { timezone: nul }],
      ["update-user", { defaultCurrency: "USDX" }],
      ["update-user", { defaultCurrency: null }],
      ["update-user", { locale: [nul] }],
      ["update-user", { timezone: [nul] }],
      ["revoke-session", { token: nul }],
      ["reset-password", { token: nul, newPassword: "correct-horse-battery-staple" }],
      ["reset-password?token=%00", { newPassword: "correct-horse-battery-staple" }],
    ];
    for (const [route, body] of attempts) {
      const res = await call("POST", `/api/auth/${route}`, owner.cookie, body);
      const label = `${route} ${JSON.stringify(body)}`;
      assert.ok(res.status >= 400 && res.status < 500, `${label} answered ${res.status}`);
    }
    const ok = await call("POST", "/api/auth/update-user", owner.cookie, {
      name: "Zoë",
      defaultCurrency: "EUR",
      locale: "fr",
    });
    assert.equal(ok.status, 200);

    // Passwords are hashed, never stored as text, so theirs is not refused.
    const password = await call("POST", "/api/auth/sign-in/email", undefined, {
      email: "nobody@example.test",
      password: nul,
    });
    assert.equal(password.status, 401);
  });

  test("deleting with a malformed id is 404", async () => {
    const res = await call("DELETE", `/api/groups/${groupA}/expenses/not-a-uuid`, owner.cookie);
    assert.equal(res.status, 404);
  });

  test("a zero settlement and a settlement with oneself are 422", async () => {
    assert.equal((await recordSettlement(owner.cookie, groupA, { amount: "0.00" })).status, 422);
    const self = await recordSettlement(owner.cookie, groupA, { fromMemberId: ownerSeatA });
    assert.equal(self.status, 422);
  });

  test("limit and cursor are validated instead of reaching SQL", async () => {
    for (const q of [
      "limit=abc",
      "limit=-5",
      "limit=0",
      "limit=101",
      "cursor=garbage",
      "cursor=2026-01-01T00:00:00Z",
    ]) {
      const res = await call("GET", `/api/groups/${groupA}/expenses?${q}`, owner.cookie);
      assert.equal(res.status, 422, q);
      assert.equal(res.body.error, "Validation failed", q);
    }
    const ok = await call("GET", `/api/groups/${groupA}/expenses?limit=1`, owner.cookie);
    assert.equal(ok.status, 200);
    assert.ok(ok.body.expenses.length <= 1);
  });
});

describe("idempotent create", () => {
  test("a replay returns the original expense with its shares", async () => {
    const key = randomUUID();
    const first = await createExpense(owner.cookie, groupA, ownerSeatA, {
      idempotencyKey: key,
      participants: [{ memberId: ownerSeatA }, { memberId: placeholderA }],
    });
    assert.equal(first.status, 201);
    const second = await createExpense(owner.cookie, groupA, ownerSeatA, {
      idempotencyKey: key,
      participants: [{ memberId: ownerSeatA }, { memberId: placeholderA }],
    });
    assert.equal(second.body.expense.id, first.body.expense.id);
    assert.deepEqual(second.body.shares, first.body.shares);
    assert.equal(second.body.shares.length, 2);
  });

  test("concurrent requests with one key create one expense", async () => {
    const key = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        createExpense(owner.cookie, groupA, ownerSeatA, { idempotencyKey: key }),
      ),
    );
    for (const r of results) assert.equal(r.status, 201);
    assert.equal(new Set(results.map((r) => r.body.expense.id)).size, 1);
    const rows = await db
      .select({ id: expenses.id })
      .from(expenses)
      .where(and(eq(expenses.groupId, groupA), eq(expenses.idempotencyKey, key)));
    assert.equal(rows.length, 1);
  });

  test("reusing a key after the expense was deleted is 409", async () => {
    const key = randomUUID();
    const first = await createExpense(owner.cookie, groupA, ownerSeatA, { idempotencyKey: key });
    const del = await call(
      "DELETE",
      `/api/groups/${groupA}/expenses/${first.body.expense.id}`,
      owner.cookie,
    );
    assert.equal(del.status, 200);
    const again = await createExpense(owner.cookie, groupA, ownerSeatA, { idempotencyKey: key });
    assert.equal(again.status, 409);
  });

  test("reusing a key for a different amount is 409", async () => {
    const key = randomUUID();
    await createExpense(owner.cookie, groupA, ownerSeatA, { idempotencyKey: key });
    const different = await createExpense(owner.cookie, groupA, ownerSeatA, {
      idempotencyKey: key,
      amount: "31.00",
      payers: [{ memberId: ownerSeatA, amount: "31.00" }],
    });
    assert.equal(different.status, 409);
  });

  test("reusing a key for the same total but a different split is 409", async () => {
    const key = randomUUID();
    const both = [{ memberId: ownerSeatA }, { memberId: placeholderA }];
    const first = await createExpense(owner.cookie, groupA, ownerSeatA, {
      idempotencyKey: key,
      participants: both,
    });
    assert.equal(first.status, 201);
    const otherPayer = await createExpense(owner.cookie, groupA, ownerSeatA, {
      idempotencyKey: key,
      participants: both,
      payers: [{ memberId: placeholderA, amount: "30.00" }],
    });
    assert.equal(otherPayer.status, 409);
    const fewerPeople = await createExpense(owner.cookie, groupA, ownerSeatA, {
      idempotencyKey: key,
      participants: [{ memberId: ownerSeatA }],
    });
    assert.equal(fewerPeople.status, 409);
  });

  test("reusing a key with only a different description is 409", async () => {
    const key = randomUUID();
    await createExpense(owner.cookie, groupA, ownerSeatA, { idempotencyKey: key });
    const renamed = await createExpense(owner.cookie, groupA, ownerSeatA, {
      idempotencyKey: key,
      description: "Lunch",
    });
    assert.equal(renamed.status, 409);
  });

  test("reusing a key with different notes is 409, and the same notes replay", async () => {
    for (const create of [
      (extra: object) => createExpense(owner.cookie, groupA, ownerSeatA, extra),
      (extra: object) => recordSettlement(owner.cookie, groupA, extra),
    ]) {
      const idempotencyKey = randomUUID();
      assert.equal((await create({ idempotencyKey, notes: "cash" })).status, 201);
      assert.equal((await create({ idempotencyKey, notes: "cash" })).status, 201);
      assert.equal((await create({ idempotencyKey, notes: "card" })).status, 409);
      assert.equal((await create({ idempotencyKey })).status, 409);
    }
  });

  test("a replay that names one payer twice is 422, not a match", async () => {
    const key = randomUUID();
    const first = await createExpense(owner.cookie, groupA, ownerSeatA, {
      idempotencyKey: key,
      payers: [
        { memberId: ownerSeatA, amount: "15.00" },
        { memberId: placeholderA, amount: "15.00" },
      ],
    });
    assert.equal(first.status, 201);
    const doubled = await createExpense(owner.cookie, groupA, ownerSeatA, {
      idempotencyKey: key,
      payers: [
        { memberId: ownerSeatA, amount: "15.00" },
        { memberId: ownerSeatA, amount: "15.00" },
      ],
    });
    assert.equal(doubled.status, 422);
  });
});

describe("settlements", () => {
  test("a member can record a settlement and it shows in the list", async () => {
    const res = await recordSettlement(member.cookie, groupA);
    assert.equal(res.status, 201);
    assert.equal(res.body.settlement.amount, "12.50");
    assert.equal(res.body.settlement.currency, "USD");
    const list = await call("GET", `/api/groups/${groupA}/settlements`, viewer.cookie);
    assert.ok(list.body.settlements.some((s: any) => s.id === res.body.settlement.id));
  });

  test("a replay returns the original settlement", async () => {
    const key = randomUUID();
    const first = await recordSettlement(owner.cookie, groupA, { idempotencyKey: key });
    const second = await recordSettlement(owner.cookie, groupA, { idempotencyKey: key });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(second.body.settlement.id, first.body.settlement.id);
  });

  test("concurrent requests with one key record one settlement", async () => {
    const key = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        recordSettlement(owner.cookie, groupA, { idempotencyKey: key }),
      ),
    );
    for (const r of results) assert.equal(r.status, 201);
    assert.equal(new Set(results.map((r) => r.body.settlement.id)).size, 1);
    const rows = await db
      .select({ id: settlements.id })
      .from(settlements)
      .where(and(eq(settlements.groupId, groupA), eq(settlements.idempotencyKey, key)));
    assert.equal(rows.length, 1);
  });

  test("reusing a key for a different amount is 409", async () => {
    const key = randomUUID();
    await recordSettlement(owner.cookie, groupA, { idempotencyKey: key });
    const different = await recordSettlement(owner.cookie, groupA, {
      idempotencyKey: key,
      amount: "13.00",
    });
    assert.equal(different.status, 409);
  });

  test("reusing a key for the same amount in the other direction is 409", async () => {
    const key = randomUUID();
    const first = await recordSettlement(owner.cookie, groupA, { idempotencyKey: key });
    assert.equal(first.status, 201);
    const reversed = await recordSettlement(owner.cookie, groupA, {
      idempotencyKey: key,
      fromMemberId: ownerSeatA,
      toMemberId: placeholderA,
    });
    assert.equal(reversed.status, 409);
  });

  test("reusing a key with a different method or date is 409", async () => {
    const key = randomUUID();
    const first = await recordSettlement(owner.cookie, groupA, {
      idempotencyKey: key,
      method: "cash",
      settledAt: "2026-12-20T10:00:00Z",
    });
    assert.equal(first.status, 201);
    const otherMethod = await recordSettlement(owner.cookie, groupA, {
      idempotencyKey: key,
      method: "upi",
      settledAt: "2026-12-20T10:00:00Z",
    });
    assert.equal(otherMethod.status, 409);
    const otherDate = await recordSettlement(owner.cookie, groupA, {
      idempotencyKey: key,
      method: "cash",
      settledAt: "2026-12-19T10:00:00Z",
    });
    assert.equal(otherDate.status, 409);
    const same = await recordSettlement(owner.cookie, groupA, {
      idempotencyKey: key,
      method: "cash",
      settledAt: "2026-12-20T10:00:00Z",
    });
    assert.equal(same.status, 201);
    assert.equal(same.body.settlement.id, first.body.settlement.id);
  });

  test("reusing the key of a voided settlement is 409", async () => {
    const key = randomUUID();
    const first = await recordSettlement(owner.cookie, groupA, { idempotencyKey: key });
    await db
      .update(settlements)
      .set({ deletedAt: new Date() })
      .where(eq(settlements.id, first.body.settlement.id));
    const again = await recordSettlement(owner.cookie, groupA, { idempotencyKey: key });
    assert.equal(again.status, 409);
  });
});

describe("deleting an expense", () => {
  test("parallel deletes of one expense give one 200 and 404s, never a 500", async () => {
    for (let trial = 0; trial < 10; trial++) {
      const created = await createExpense(owner.cookie, groupA, ownerSeatA);
      assert.equal(created.status, 201);
      const id = created.body.expense.id;
      const results = await Promise.all(
        Array.from({ length: 3 }, () =>
          call("DELETE", `/api/groups/${groupA}/expenses/${id}`, owner.cookie),
        ),
      );
      const statuses = results.map((r) => r.status).sort();
      assert.deepEqual(statuses, [200, 404, 404], `trial ${trial}`);
      const versions = await db
        .select({ id: expenseVersions.id })
        .from(expenseVersions)
        .where(eq(expenseVersions.expenseId, id));
      assert.equal(versions.length, 1, "one deletion snapshot");
    }
  });
});

describe("paging through expenses", () => {
  async function freshGroup() {
    const g = await call("POST", "/api/groups", owner.cookie, { name: "Paging" });
    assert.equal(g.status, 201);
    const detail = await call("GET", `/api/groups/${g.body.group.id}`, owner.cookie);
    return { groupId: g.body.group.id as string, seat: detail.body.members[0].id as string };
  }

  async function pageAll(groupId: string, limit: number) {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const q: string = cursor ? `limit=${limit}&cursor=${encodeURIComponent(cursor)}` : `limit=${limit}`;
      const res = await call("GET", `/api/groups/${groupId}/expenses?${q}`, owner.cookie);
      assert.equal(res.status, 200, q);
      seen.push(...res.body.expenses.map((e: any) => e.id));
      cursor = res.body.nextCursor;
      if (!cursor) return seen;
    }
    throw new Error("paging did not end");
  }

  test("expenses that share a spentAt are all listed once across pages", async () => {
    const { groupId, seat } = await freshGroup();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await createExpense(owner.cookie, groupId, seat, {
        spentAt: "2026-06-01T12:00:00Z",
      });
      assert.equal(r.status, 201);
      ids.push(r.body.expense.id);
    }
    const later = await createExpense(owner.cookie, groupId, seat, { spentAt: "2026-06-02T12:00:00Z" });
    const earlier = await createExpense(owner.cookie, groupId, seat, { spentAt: "2026-05-31T12:00:00Z" });
    ids.push(later.body.expense.id, earlier.body.expense.id);

    for (const limit of [1, 2, 3]) {
      const seen = await pageAll(groupId, limit);
      assert.equal(seen.length, ids.length, `limit=${limit}`);
      assert.deepEqual(new Set(seen), new Set(ids), `limit=${limit}`);
      assert.equal(seen[0], later.body.expense.id, "newest first");
      assert.equal(seen.at(-1), earlier.body.expense.id, "oldest last");
    }
  });

  test("rows inside the same millisecond are not skipped", async () => {
    const { groupId, seat } = await freshGroup();
    const ids: string[] = [];
    for (const micros of ["000123", "000456", "000789"]) {
      const r = await createExpense(owner.cookie, groupId, seat);
      assert.equal(r.status, 201);
      ids.push(r.body.expense.id);
      await db
        .update(expenses)
        .set({ spentAt: sql`${`2026-07-01 00:00:00.${micros}+00`}::timestamptz` })
        .where(eq(expenses.id, r.body.expense.id));
    }
    const seen = await pageAll(groupId, 1);
    assert.deepEqual(seen, [...ids].reverse());
  });

  test("deleting the last row of a page does not break the next page", async () => {
    const { groupId, seat } = await freshGroup();
    const ids: string[] = [];
    for (const day of ["03", "02", "01"]) {
      const r = await createExpense(owner.cookie, groupId, seat, { spentAt: `2026-08-${day}T00:00:00Z` });
      ids.push(r.body.expense.id);
    }
    const first = await call("GET", `/api/groups/${groupId}/expenses?limit=1`, owner.cookie);
    assert.equal(first.body.nextCursor, ids[0]);
    const del = await call("DELETE", `/api/groups/${groupId}/expenses/${ids[0]}`, owner.cookie);
    assert.equal(del.status, 200);
    const next = await call(
      "GET",
      `/api/groups/${groupId}/expenses?limit=5&cursor=${first.body.nextCursor}`,
      owner.cookie,
    );
    assert.equal(next.status, 200);
    assert.deepEqual(
      next.body.expenses.map((e: any) => e.id),
      ids.slice(1),
    );
  });

  test("a cursor from another group is rejected", async () => {
    const other = await createExpense(outsider.cookie, groupB, ownerSeatB);
    const res = await call(
      "GET",
      `/api/groups/${groupA}/expenses?cursor=${other.body.expense.id}`,
      owner.cookie,
    );
    assert.equal(res.status, 422);
    assert.equal(res.body.error, "Unknown cursor");
  });
});
