import pg from "pg";
import { config } from "../config.js";

// bigint/bigserial columns (ids, COUNT(*)) come back from pg as strings by
// default; every value we store fits safely in a JS number.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

/** One shared connection pool per process. Connection details — including
 * SSL for managed databases (`?sslmode=require`) — come from DATABASE_URL. */
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.databasePoolMax,
  // Managed databases (Neon) suspend idle compute; don't hold idle sockets forever.
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on("error", (err) => {
  // An idle client errored (e.g. the server restarted). The pool drops it and
  // opens a new one next time — log it, never crash the process.
  console.error("[db] idle connection error:", err.message);
});

/** Run one statement on any pooled connection. */
export function query(text, params) {
  return pool.query(text, params);
}

/**
 * Waits until the database accepts connections, retrying instead of failing
 * on the first attempt — so starting the backend before PostgreSQL (locally:
 * before `npm run db:local` is up), or while a managed database wakes from
 * idle (Neon), doesn't crash startup. Gives up (throws) after `attempts`.
 */
export async function waitForDatabase({ attempts = 30, delayMs = 2_000, logger = console } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query("SELECT 1");
      if (attempt > 1) logger.log("[db] connected");
      return;
    } catch (err) {
      const reason = err.code ?? err.message;
      if (attempt >= attempts) {
        throw new Error(`Database not reachable after ${attempts} attempts (${reason}). Is PostgreSQL running and DATABASE_URL correct?`);
      }
      if (attempt === 1) logger.log(`[db] waiting for the database (${reason}) — retrying every ${delayMs / 1000}s ...`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/** Runs `fn(client)` inside BEGIN/COMMIT on one dedicated connection; rolls
 * back and rethrows if it throws. Everything `fn` does through `client` is
 * atomic. */
export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
