import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

const supplied = process.env.TEST_DATABASE_URL;
if (!supplied) throw new Error("Set TEST_DATABASE_URL to a disposable loopback PostgreSQL server with pgvector and CREATE DATABASE permission.");
let target;
try {
  target = new URL(supplied);
} catch {
  throw new Error("TEST_DATABASE_URL must be a valid PostgreSQL URL.");
}
if (!["postgres:", "postgresql:"].includes(target.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname) || target.search || target.hash) {
  throw new Error("TEST_DATABASE_URL must use a loopback PostgreSQL server without URL parameters.");
}
if (target.hostname === "localhost") target.hostname = "127.0.0.1";
// Never apply migrations to, truncate, or drop the database supplied by the caller.
const name = `splitbills_test_${randomUUID().replaceAll("-", "")}`;
const testUrl = new URL(target);
testUrl.pathname = `/${name}`;
const limits = { connectionTimeoutMillis: 5000, statement_timeout: 10000, query_timeout: 15000 };
const admin = new pg.Client({ connectionString: target.toString(), ...limits });
let created = false;
let database;
try {
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  created = true;
  database = new pg.Client({ connectionString: testUrl.toString(), ...limits });
  await database.connect();
  const migration = await readFile(new URL("../migrations/0000_init.sql", import.meta.url), "utf8");
  await database.query(migration);
  await database.end();
  database = undefined;

  const childEnv = {};
  for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "COMSPEC", "PATHEXT"]) {
    if (process.env[key] !== undefined) childEnv[key] = process.env[key];
  }
  Object.assign(childEnv, {
    NODE_ENV: "test",
    DATABASE_URL: testUrl.toString(),
    BETTER_AUTH_SECRET: randomUUID() + randomUUID(),
    BETTER_AUTH_URL: "http://localhost:3001",
    WEB_ORIGIN: "http://localhost:3000",
  });
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--test", "--test-concurrency=1", "apps/api/test/integration.test.ts", "apps/api/test/http.test.ts", "apps/api/test/rate-limit.test.ts"], {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      env: childEnv,
      stdio: "inherit",
      shell: false,
    });
    const timer = setTimeout(() => {
      console.error("API integration child timed out.");
      child.kill();
    }, 90_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (status) => { clearTimeout(timer); resolve(status ?? 1); });
  });
  process.exitCode = code;
} catch (error) {
  // Database driver errors can contain connection details; print only the stage/code.
  console.error(`API integration runner failed (${error.code ?? error.name ?? "error"}).`);
  process.exitCode = 1;
} finally {
  try {
    if (database) await database.end();
    if (created) {
      await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [name]);
      await admin.query(`DROP DATABASE "${name}"`);
    }
  } catch {
    console.error(`Disposable database cleanup failed; remove only the owned database ${name} on the configured server.`);
    process.exitCode = 1;
  } finally {
    try { await admin.end(); } catch {
      console.error("Could not close the integration runner connection.");
      process.exitCode = 1;
    }
  }
}
