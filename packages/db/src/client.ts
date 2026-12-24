import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema.ts";

const connectionString = process.env["DATABASE_URL"];
if (!connectionString) {
  throw new Error("DATABASE_URL is not set. Copy .env.example to .env.");
}

/**
 * Single pool per process. Serverless deployments should point DATABASE_URL at
 * a pooled endpoint (Neon's -pooler host, PgBouncer) rather than raising max.
 */
export const pool = new Pool({
  connectionString,
  max: Number(process.env["DATABASE_POOL_MAX"] ?? 10),
});

// Losing a connection (a database restart, a host closing idle ones) arrives as
// an "error" event, and Node ends the process when nobody listens for it. The
// pool replaces the connection by itself, so one log line is all that is left.
pool.on("error", (err) => console.error(`[db] lost an idle connection: ${err.message}`));
// A connection that a transaction holds is not the pool's to watch. Its running
// query still rejects, so the request fails and nothing is swallowed here.
pool.on("connect", (client) => client.on("error", () => {}));

export const db = drizzle(pool, { schema, casing: "snake_case" });

export type Database = typeof db;
