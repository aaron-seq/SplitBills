import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

// Never inherit provider credentials or connect smoke tests to a real database.
for (const key of Object.keys(process.env)) {
  if (
    !/^(path|systemroot|windir|temp|tmp|comspec|pathext|node_test_context)$/i.test(
      key,
    )
  )
    delete process.env[key];
}
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://test:test@127.0.0.1:1/splitbills_test",
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  BETTER_AUTH_URL: "http://localhost:3001",
  WEB_ORIGIN: "http://localhost:3000",
});
const { createApp } = await import("../src/app.ts");
const app = createApp();
const maxBody = 1024 * 1024;

test("health reports only configured feature flags", async () => {
  const response = await app.request("/api/health");
  assert.equal(response.status, 200);
  const body = (await response.json()) as { features: Record<string, boolean> };
  assert.deepEqual(body.features, {
    ai: false,
    googleAuth: false,
    githubAuth: false,
  });
});

test("anonymous protected requests are rejected", async () => {
  const response = await app.request("/api/groups");
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), {
    error: "Sign in to continue",
    status: 401,
  });
});

test("hostile-origin form submissions are rejected", async () => {
  const response = await app.request("/api/groups", {
    method: "POST",
    headers: {
      Origin: "https://untrusted.example",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "name=example",
  });
  assert.equal(response.status, 403);
});

test("CORS permits credentials only for the configured browser origin", async () => {
  for (const origin of ["http://localhost:3000", "https://untrusted.example"]) {
    const response = await app.request("/api/health", {
      headers: { Origin: origin },
    });
    assert.equal(
      response.headers.get("Access-Control-Allow-Origin"),
      origin === "http://localhost:3000" ? origin : null,
    );
  }
});

test("oversized requests are rejected before JSON parsing with or without Content-Length", async () => {
  for (const declared of [false, true]) {
    const response = await app.request("/api/groups", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(declared ? { "Content-Length": String(maxBody + 1) } : {}),
      },
      body: "x".repeat(maxBody + 1),
    });
    assert.equal(response.status, 413, `Content-Length present: ${declared}`);
    assert.deepEqual(await response.json(), {
      error: "Request body too large",
      status: 413,
    });
  }
});

test("a request at the byte limit reaches the authentication gate", async () => {
  const response = await app.request("/api/groups", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "x".repeat(maxBody),
  });
  assert.equal(response.status, 401);
});

test("auth validation errors keep their normal client status", async () => {
  const response = await app.request(
    "http://localhost:3001/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        Origin: "http://localhost:3000",
        "Content-Type": "application/json",
      },
      body: "{}",
    },
  );
  assert.equal(response.status, 400);
});
