/**
 * `npm run db:reset -- --confirm guledgudda` — wipe the Guledgudda database
 * and build it fresh. DESTRUCTIVE: every reading, alarm, user, audit entry and
 * rule edit is deleted. Re-runnable (same result every time).
 *
 * Refuses to touch anything unless ALL of these hold:
 * - DATABASE_URL's database is "guledgudda", the server says so too, and
 *   --confirm names it exactly (this script never touches another database);
 * - the Guledgudda backend is NOT running (nothing may poll or write meanwhile);
 * - a pg_dump backup (data/backups/*.dump) is less than 24 hours old;
 * - the alarm sheet (guledgudda.xlsx) reads without problems;
 * - ADMIN_PASSWORD (in .env) is set and strong enough.
 *
 * Then, in order:
 * 1. DROP SCHEMA public CASCADE + CREATE SCHEMA public (all tables, views,
 *    functions and data of THIS database only);
 * 2. every migration (src/db/migrations, fresh schema — none inserts rows);
 * 3. the 50 alarm rules from the sheet (same import as `npm run alarms:import`),
 *    then the default rule set switched ON (ENABLED_BY_DEFAULT);
 * 4. the one-time data migrations, which the import records as already
 *    applied — so none of them runs or brings back old rows;
 * 5. exactly one Admin from ADMIN_USERNAME / ADMIN_PASSWORD.
 * No readings, alarms or GIS locations are created; polling is not started.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../src/config.js";
import { pool, query } from "../src/db/connection.js";
import { runMigrations } from "../src/db/migrate.js";
import { DATA_MIGRATION_NAMES, applyDataMigrations } from "../src/db/seedAlarmRules.js";
import { DEFAULT_SHEET, findSheetFile, importRules, rulesFromSheet, sheetSha256 } from "../src/db/alarmSheetImport.js";
import { ENABLED_BY_DEFAULT } from "../src/db/guledguddaAlarmKeys.js";
import { enableRules } from "../src/db/enableRules.js";
import { seedUsersIfEmpty } from "../src/db/seedUsers.js";
import { passwordProblem } from "../src/auth/userRules.js";

const EXPECTED_DB = "guledgudda";
const BACKUP_MAX_AGE_MS = 24 * 3600_000;
const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ACTOR = { id: null, username: "reset" };

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function backendIsRunning() {
  try {
    const res = await fetch(`http://localhost:${config.port}/health`, { signal: AbortSignal.timeout(1500) });
    return res.status > 0;
  } catch {
    return false;
  }
}

function latestBackup() {
  const dir = path.join(backendRoot, "data", "backups");
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".dump"))
    .map((f) => ({ file: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return files[0] ?? null;
}

const counts = async () =>
  Object.fromEntries(
    await Promise.all(
      ["alarm_rules", "alarm_rule_state", "alarms", "users", "audit_log", "api_responses", "readings_raw",
        "latest_readings", "readings_hourly", "site_status", "gis_assets", "gis_asset_links", "data_migrations",
        "schema_migrations"].map(async (t) => [t, Number((await query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n)]),
    ),
  );

async function main() {
  // ---- checks (nothing is changed until all pass) ----
  const urlDb = new URL(config.databaseUrl).pathname.slice(1);
  const serverDb = (await query("SELECT current_database() AS db")).rows[0].db;
  const confirm = arg("--confirm");
  if (urlDb !== EXPECTED_DB || serverDb !== EXPECTED_DB) {
    throw new Error(`refusing: this script only resets "${EXPECTED_DB}" (DATABASE_URL: "${urlDb}", server: "${serverDb}")`);
  }
  if (confirm !== serverDb) {
    throw new Error(`refusing: pass --confirm ${EXPECTED_DB} (the database name, typed exactly)`);
  }
  if (await backendIsRunning()) {
    throw new Error(`refusing: the Guledgudda backend is running on port ${config.port} — stop it first`);
  }
  const backup = latestBackup();
  if (!backup || Date.now() - backup.mtime > BACKUP_MAX_AGE_MS) {
    throw new Error("refusing: no pg_dump backup (data/backups/*.dump) from the last 24 hours — take one first");
  }
  const sheet = findSheetFile();
  if (!sheet) throw new Error("refusing: alarm sheet guledgudda.xlsx not found");
  const { rules, problems } = rulesFromSheet(sheet, DEFAULT_SHEET);
  if (problems.length) throw new Error(`refusing: the alarm sheet has problems:\n  ${problems.join("\n  ")}`);
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) throw new Error("refusing: set ADMIN_PASSWORD in .env (the new Admin's password) first");
  const pwProblem = passwordProblem(pw);
  if (pwProblem) throw new Error(`refusing: ADMIN_PASSWORD ${pwProblem}`);

  console.log(`[reset] database "${serverDb}" on ${new URL(config.databaseUrl).host}`);
  console.log(`[reset] backup: ${backup.file}`);

  // ---- 1. wipe this database's schema ----
  await query("DROP SCHEMA public CASCADE");
  await query("CREATE SCHEMA public");
  console.log("[reset] dropped and recreated schema public");

  // ---- 2. fresh schema ----
  await runMigrations();

  // ---- 3. alarm rules from the sheet, then the default set ON ----
  await importRules(
    rules,
    { actor: ACTOR, auditAction: "ALARM_RULES_SEEDED", dataMigrationNames: DATA_MIGRATION_NAMES },
    { file: path.basename(sheet), sheet: DEFAULT_SHEET, sha256: sheetSha256(sheet), seed: true },
  );
  const enabled = await enableRules(ENABLED_BY_DEFAULT, { actor: ACTOR, reason: "default rule set (database reset)" });
  console.log(`[reset] ${rules.length} alarm rules loaded; switched ON ${enabled.enabled.length}: ${enabled.enabled.join(", ")}`);
  if (enabled.skipped.length) console.log(`[reset] not enabled (no plant API key): ${enabled.skipped.join(", ")}`);

  // ---- 4. one-time data migrations: all recorded as applied by the import ----
  await applyDataMigrations();

  // ---- 5. the Admin ----
  const admin = await seedUsersIfEmpty();
  console.log(`[reset] admin account: ${admin.seeded ? `"${admin.username}" created` : "NOT created"}`);

  console.log("[reset] row counts:", JSON.stringify(await counts()));
  console.log("[reset] done. Polling was NOT started (SCHEDULER_MODE in .env decides when the backend starts).");
}

try {
  await main();
} catch (err) {
  console.error(`[reset] ${err.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
