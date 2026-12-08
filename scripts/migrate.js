/** `npm run db:migrate` — apply pending schema migrations without starting
 * the server (the server also runs them on startup). */
import { runMigrations } from "../src/db/migrate.js";
import { pool } from "../src/db/connection.js";

try {
  await runMigrations();
  console.log("[migrate] schema is up to date");
} finally {
  await pool.end();
}
