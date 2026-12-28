import test from "node:test";
import assert from "node:assert/strict";

import { balancesAsText } from "./balances-text.ts";

test("balancesAsText renders one transfer and both balance directions", () => {
  const text = balancesAsText(
    "Trip",
    [
      { displayName: "Sam", amount: "-12.50", currency: "EUR" },
      { displayName: "Alex", amount: "12.50", currency: "EUR" },
    ],
    [{ fromName: "Sam", toName: "Alex", amount: "12.50", currency: "EUR" }],
  );
  assert.equal(
    text,
    [
      "Trip",
      "Sam pays Alex EUR 12.50",
      "",
      "Sam owes EUR 12.50",
      "Alex is owed EUR 12.50",
    ].join("\n"),
  );
});

test("balancesAsText keeps two currencies apart and names with spaces intact", () => {
  const text = balancesAsText(
    "House share",
    [
      { displayName: "Sam Smith", amount: "-500", currency: "JPY" },
      { displayName: "Alex Jones", amount: "500", currency: "JPY" },
      { displayName: "Alex Jones", amount: "-3.25", currency: "EUR" },
      { displayName: "Sam Smith", amount: "3.25", currency: "EUR" },
    ],
    [
      {
        fromName: "Sam Smith",
        toName: "Alex Jones",
        amount: "500",
        currency: "JPY",
      },
      {
        fromName: "Alex Jones",
        toName: "Sam Smith",
        amount: "3.25",
        currency: "EUR",
      },
    ],
  );
  assert.equal(
    text,
    [
      "House share",
      "Sam Smith pays Alex Jones JPY 500",
      "Alex Jones pays Sam Smith EUR 3.25",
      "",
      "Sam Smith owes JPY 500",
      "Alex Jones is owed JPY 500",
      "Alex Jones owes EUR 3.25",
      "Sam Smith is owed EUR 3.25",
    ].join("\n"),
  );
});

test("balancesAsText passes decimal strings through untouched", () => {
  // Beyond float precision: parsing this would change the digits.
  const text = balancesAsText(
    "Big",
    [{ displayName: "Sam", amount: "-90071992547409.91", currency: "EUR" }],
    [],
  );
  assert.equal(text, "Big\n\nSam owes EUR 90071992547409.91");
});
