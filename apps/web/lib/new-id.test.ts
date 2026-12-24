import assert from "node:assert/strict";
import { test } from "node:test";

import { newId } from "./new-id.ts";

/** The form the API's `z.string().uuid()` accepts for a random UUID. */
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("newId makes a v4 UUID, also where crypto.randomUUID is missing", (t) => {
  assert.match(newId(), V4);

  // What a browser offers on http://192.168.x.x: getRandomValues, no randomUUID.
  const real = globalThis.crypto;
  t.after(() => Object.defineProperty(globalThis, "crypto", { value: real, configurable: true }));
  Object.defineProperty(globalThis, "crypto", {
    value: { getRandomValues: (a: Uint8Array<ArrayBuffer>) => real.getRandomValues(a) },
    configurable: true,
  });
  const ids = Array.from({ length: 2000 }, newId);
  for (const id of ids) assert.match(id, V4);
  assert.equal(new Set(ids).size, ids.length);
});
