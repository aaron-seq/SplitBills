/**
 * Password guesses are limited per visitor, on whichever address the visitor
 * really has. Each setup from the README's self-hosting section runs as its own
 * server, because env.ts and auth.ts read the settings once at boot.
 *
 * Needs the same database and variables as http.test.ts.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { pool } from "@splitbills/db";

import { createApp } from "../src/app.ts";

const ORIGIN = process.env.WEB_ORIGIN ?? "http://localhost:3000";
const PASSWORD = "correct-horse-battery-staple";
/** Better Auth's rule for sign-in and sign-up: three tries per ten seconds. */
const LIMIT = 3;

type Send = (path: string, body: object, headers?: Record<string, string>) => Promise<Response>;

const signIn = async (send: Send, email: string, password: string, headers?: Record<string, string>) =>
  (await send("/api/auth/sign-in/email", { email, password }, headers)).status;

/** Ten wrong passwords in a row; `headers` may differ per try. */
async function guess(send: Send, email: string, headers: (i: number) => Record<string, string>) {
  const statuses: number[] = [];
  for (let i = 0; i < 10; i++) statuses.push(await signIn(send, email, `wrong-password-${i}`, headers(i)));
  return statuses;
}

function assertLimited(statuses: number[]) {
  assert.deepEqual(statuses, [...Array(LIMIT).fill(401), ...Array(10 - LIMIT).fill(429)]);
}

/** The app in this process, seen from `address` as if that were the socket's other end. */
const from =
  (app: ReturnType<typeof createApp>, address: string): Send =>
  async (path, body, headers) =>
    app.request(
      path,
      {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      },
      { incoming: { socket: { remoteAddress: address } } },
    );

let email: string;

before(async () => {
  email = `guessed-${randomUUID()}@example.test`;
  const res = await from(createApp(), "198.51.100.250")("/api/auth/sign-up/email", {
    email,
    password: PASSWORD,
    name: "Guessed",
  });
  assert.equal(res.status, 200);
});

after(async () => {
  await pool.end();
});

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

/** Runs the real server with `settings`, reached over a real connection from 127.0.0.1. */
function server(settings: Record<string, string>): { send: Send } {
  let child: ChildProcess;
  let base: string;

  before(async () => {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [fileURLToPath(new URL("../src/index.ts", import.meta.url))], {
      env: { ...process.env, TRUSTED_PROXIES: "", CLIENT_IP_HEADER: "", ...settings, API_PORT: String(port) },
      stdio: ["ignore", "ignore", "inherit"],
    });
    for (let tries = 0; ; tries++) {
      const up = await fetch(`${base}/api/health`).then((r) => r.ok, () => false);
      if (up) return;
      assert.ok(tries < 100 && child.exitCode === null, "the server should start");
      await new Promise((r) => setTimeout(r, 100));
    }
  });

  after(async () => {
    if (child.exitCode !== null) return;
    child.kill();
    await once(child, "exit");
  });

  return {
    send: (path, body, headers) =>
      fetch(base + path, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
  };
}

for (const NODE_ENV of ["development", "production"]) {
  describe(`reached directly, NODE_ENV=${NODE_ENV}`, () => {
    const { send } = server({ NODE_ENV });

    test("guesses are limited, and a made-up address header does not reset the limit", async () => {
      assertLimited(await guess(send, email, (i) => ({ "x-forwarded-for": `203.0.113.${i}` })));
      const others = ["x-real-ip", "fly-client-ip", "cf-connecting-ip", "forwarded"];
      for (const name of others) {
        assert.equal(await signIn(send, email, "wrong", { [name]: "203.0.113.99" }), 429, name);
      }
    });
  });
}

describe("reached directly, two visitors", () => {
  const app = createApp();

  test("one visitor's guesses do not lock out another", async () => {
    assertLimited(await guess(from(app, "198.51.100.1"), email, () => ({})));
    assert.equal(await signIn(from(app, "198.51.100.2"), email, PASSWORD), 200);
  });

  test("naming someone else's address does not use up their tries", async () => {
    const victim = "198.51.100.4";
    await guess(from(app, "198.51.100.3"), email, () => ({ "x-forwarded-for": victim }));
    assert.equal(await signIn(from(app, victim), email, PASSWORD), 200);
  });

  test("another spelling of the path is not a way around the limit", async () => {
    const send = from(app, "198.51.100.5");
    assertLimited(await guess(send, email, () => ({})));
    for (const path of ["/sign-in/email/", "//sign-in/email", "/sign-in//email", "/sign-in/%65mail", "/x/../sign-in/email"]) {
      const res = await send(`/api/auth${path}`, { email, password: PASSWORD });
      assert.ok([404, 429].includes(res.status), `${path} answered ${res.status}`);
    }
  });
});

describe("the other auth routes", () => {
  const app = createApp();

  test("verify-password has the same limit as signing in", async () => {
    const send = from(app, "198.51.100.6");
    const signedIn = await send("/api/auth/sign-in/email", { email, password: PASSWORD });
    const cookie = signedIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await send("/api/auth/verify-password", { password: `wrong-password-${i}` }, { cookie })).status);
    }
    assert.deepEqual(statuses, [400, 400, 400, 429, 429]);
  });

  test("a very long path is refused", async () => {
    const send = from(app, "198.51.100.7");
    for (let i = 0; i <= 100; i++) {
      assert.equal((await send(`/api/auth/${"a".repeat(300)}`, {})).status, 404);
    }
  });
});

describe("behind a proxy named in TRUSTED_PROXIES", () => {
  // 127.0.0.1 is the proxy; 10.0.0.0/8 is a second one in front of it.
  const { send } = server({ TRUSTED_PROXIES: "127.0.0.1, 10.0.0.0/8" });

  test("each visitor has their own limit", async () => {
    assertLimited(await guess(send, email, () => ({ "x-forwarded-for": "203.0.113.1" })));
    assert.equal(await signIn(send, email, PASSWORD, { "x-forwarded-for": "203.0.113.2" }), 200);
  });

  test("addresses the visitor put in the header are ignored", async () => {
    // The proxy appends the address it saw, so only the last one is real.
    assertLimited(await guess(send, email, (i) => ({ "x-forwarded-for": `192.0.2.${i}, 203.0.113.3` })));
    assert.equal(await signIn(send, email, PASSWORD, { "x-forwarded-for": "192.0.2.1, 203.0.113.4" }), 200);
  });

  test("two proxies in a row are both stepped over", async () => {
    assertLimited(await guess(send, email, () => ({ "x-forwarded-for": "203.0.113.5, 10.1.2.3" })));
    assert.equal(await signIn(send, email, PASSWORD, { "x-forwarded-for": "203.0.113.6, 10.1.2.3" }), 200);
  });
});

describe("TRUSTED_PROXIES names a proxy, but the request did not come through it", () => {
  const { send } = server({ TRUSTED_PROXIES: "10.0.0.5" });

  test("the header is ignored", async () => {
    assertLimited(await guess(send, email, (i) => ({ "x-forwarded-for": `203.0.113.${i}` })));
  });
});

test("with a proxy named, a connection that is already gone cannot vouch for its header", () => {
  // Node still hands over the request, but the socket no longer has an address.
  const module = new URL("../src/lib/client-address.ts", import.meta.url).href;
  const script = `
    const { withClientAddress } = await import(${JSON.stringify(module)});
    const request = new Request("http://localhost", { headers: { "x-forwarded-for": "203.0.113.1" } });
    const seen = (remoteAddress) =>
      withClientAddress(request, { incoming: { socket: { remoteAddress } } }).headers.get("x-forwarded-for");
    console.log(JSON.stringify([seen(undefined), seen("127.0.0.1"), seen("::1")]));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, TRUSTED_PROXIES: "127.0.0.1,::1", CLIENT_IP_HEADER: "" },
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(run.stdout), [null, "203.0.113.1, 127.0.0.1", "203.0.113.1, ::1"], run.stderr);
});

describe("behind a host that sets the header named in CLIENT_IP_HEADER", () => {
  const { send } = server({ CLIENT_IP_HEADER: "X-Real-IP" });

  test("each visitor has their own limit, whatever x-forwarded-for says", async () => {
    assertLimited(
      await guess(send, email, (i) => ({ "x-real-ip": "203.0.113.1", "x-forwarded-for": `192.0.2.${i}` })),
    );
    assert.equal(await signIn(send, email, PASSWORD, { "x-real-ip": "203.0.113.2" }), 200);
  });
});
