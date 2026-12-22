import assert from "node:assert/strict";
import { test } from "node:test";

import { isUniqueViolation } from "../src/lib/errors.ts";

test("isUniqueViolation matches the Postgres error, bare or wrapped by Drizzle", () => {
  const pg = { code: "23505", constraint: "settlements_idempotency_idx" };
  assert.equal(isUniqueViolation(pg, "settlements_idempotency_idx"), true);
  assert.equal(isUniqueViolation({ cause: pg }, "settlements_idempotency_idx"), true);
  assert.equal(isUniqueViolation(pg, "expenses_idempotency_idx"), false);
  assert.equal(isUniqueViolation({ code: "23503", constraint: "x" }, "x"), false);
  assert.equal(isUniqueViolation(new Error("boom"), "x"), false);
  assert.equal(isUniqueViolation(undefined, "x"), false);
});
