import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const envModule = new URL("../src/env.ts", import.meta.url).href;

const FRESH_SECRET = "a".repeat(16) + "-a-fresh-random-looking-secret";

function boot(secret: string, settings: Record<string, string> = {}) {
  const script = `const { env } = await import(${JSON.stringify(envModule)}); process.stdout.write(env.WEB_ORIGIN);`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: "postgresql://u:p@localhost:5432/db",
      BETTER_AUTH_URL: "http://localhost:3001",
      WEB_ORIGIN: "http://localhost:3000",
      BETTER_AUTH_SECRET: secret,
      ...settings,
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
  assert.equal(boot(FRESH_SECRET).status, 0);
});

test("proxy settings that cannot work are refused at boot, not ignored", () => {
  for (const entry of ["my-proxy", "10.0.0.0/33", "10.0.0.0/8/8", "10.0.0.0/", "0.0.0.0/0", "::/0", "*", "fe80::1%eth0", "::ffff:10.0.0.0/104"]) {
    const run = boot(FRESH_SECRET, { TRUSTED_PROXIES: `127.0.0.1,${entry}` });
    assert.notEqual(run.status, 0, entry);
    assert.match(run.stderr, /TRUSTED_PROXIES must be/);
  }
  for (const name of ["x real ip", "X-Forwarded-For"]) {
    assert.notEqual(boot(FRESH_SECRET, { CLIENT_IP_HEADER: name }).status, 0, name);
  }
  assert.notEqual(boot(FRESH_SECRET, { CLIENT_IP_HEADER: "x-real-ip", TRUSTED_PROXIES: "10.0.0.5" }).status, 0);

  // Blank is how .env.example ships them.
  assert.equal(boot(FRESH_SECRET, { CLIENT_IP_HEADER: "", TRUSTED_PROXIES: "" }).status, 0);
  assert.equal(boot(FRESH_SECRET, { TRUSTED_PROXIES: "127.0.0.1, ::1, ::ffff:10.0.0.5, 10.0.0.0/8, fd00::/8" }).status, 0);
});

test("WEB_ORIGIN is reduced to what browsers send, or refused", () => {
  for (const [given, origin] of [
    ["https://split.example.com", "https://split.example.com"],
    ["https://split.example.com/", "https://split.example.com"],
    ["https://Split.Example.com:443/app?x=1", "https://split.example.com"],
    ["http://localhost:3000/", "http://localhost:3000"],
  ] as const) {
    assert.equal(boot(FRESH_SECRET, { WEB_ORIGIN: given }).stdout, origin, given);
  }
  for (const given of ["split.example.com", "localhost:3000", "ftp://split.example.com", ""]) {
    const run = boot(FRESH_SECRET, { WEB_ORIGIN: given });
    assert.notEqual(run.status, 0, given);
    assert.match(run.stderr, /WEB_ORIGIN must be/);
  }
});
