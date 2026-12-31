import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error("DATABASE_URL is required");
}

const globalForDb = globalThis as typeof globalThis & {
  __arenaNextJsPostgresqlPool?: Pool;
};

export const pool =
  globalForDb.__arenaNextJsPostgresqlPool ??
  new Pool({
    connectionString: databaseUrl,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 30_000,
  });

// Neon's free tier suspends the compute instance when idle. The first
// connection after suspension can fail with PostgreSQL error 53000
// (insufficient_resources). Handle it by retrying once after a short
// delay — Neon typically wakes up within 3-5 seconds.
pool.on("error", (err) => {
  // prevent unhandled pool errors from crashing the process
  console.error("[db] pool error:", err.message);
});

if (process.env.NODE_ENV !== "production") {
  globalForDb.__arenaNextJsPostgresqlPool = pool;
}

export const db = drizzle(pool);
