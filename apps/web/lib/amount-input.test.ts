import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizeAmount } from "./amount-input.ts";

test("an amount with one clear meaning becomes digits and a point", () => {
  for (const [typed, sent] of [
    ["12.50", "12.50"],
    ["12,50", "12.50"],
    ["12,5", "12.5"],
    ["-12,50", "-12.50"],
    [" 42 ", "42"],
    [".5", "0.5"],
    [",5", "0.5"],
    ["12.", "12"],
    ["12,", "12"],
    ["0,500", "0.500"],
    // Too many decimals for most currencies; the server says so.
    ["1.234", "1.234"],
  ] as const) {
    assert.equal(normalizeAmount(typed), sent, typed);
  }
});

test("anything unclear is left for the server to refuse", () => {
  for (const typed of ["1,234", "12,500", "1,234.50", "1.234,50", "1 234", "12,5,0", ",", ".", "-", "", "abc", "1e3"]) {
    assert.equal(normalizeAmount(typed), typed, typed);
    assert.doesNotMatch(normalizeAmount(typed), /^-?\d{1,15}(\.\d{1,4})?$/, typed);
  }
});
