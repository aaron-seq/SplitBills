import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const envModule = new URL("../src/env.ts", import.meta.url).href;

function boot(secret: string) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(envModule)})`], {
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: "postgresql://u:p@localhost:5432/db",
      BETTER_AUTH_URL: "http://localhost:3001",
      WEB_ORIGIN: "http://localhost:3000",
      BETTER_AUTH_SECRET: secret,
    },
    encoding: "utf8",
  });
}

test("the server refuses to start with a secret published in this repository", () => {
  for (const published of [
    "replace-me-with-32-bytes-of-random",
    "ci-only-secret-not-used-anywhere-else-0123456789",
  ]) {
    const run = boot(published);
    assert.notEqual(run.status, 0, published);
    assert.match(run.stderr, /published placeholder/);
  }
  assert.equal(boot("a".repeat(16) + "-a-fresh-random-looking-secret").status, 0);
});
