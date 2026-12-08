/**
 * One-off: copy everything from the old SQLite database into PostgreSQL.
 *
 *   npm run db:import-sqlite                 # from ./data/guledgudda.db
 *   npm run db:import-sqlite -- path/to.db   # from another file
 *   npm run db:import-sqlite -- --replace    # wipe the Postgres tables first
 *
 * Target is DATABASE_URL (from .env or the environment). Creates the schema
 * if needed, then copies — in foreign-key order — users, alarm_rules,
 * alarm_rule_state, alarms, readings_raw, readings_hourly, latest_readings
 * and data_migrations, keeping ids, all in ONE transaction (all or nothing),
 * and finally checks every table's row count matches.
 *
 * Refuses to run into a non-empty database (e.g. one the server already
 * seeded) unless --replace is given. Imported raw readings have no
 * api_response_id or unit — the SQLite version never stored either.
 *
 * Reads the SQLite file only; never modifies it.
 */
import "dotenv/config";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { runMigrations } from "../src/db/migrate.js";
import { pool } from "../src/db/connection.js";

const args = process.argv.slice(2);
const replace = args.includes("--replace");
const sqlitePath = args.find((a) => !a.startsWith("--")) ?? "./data/guledgudda.db";
if (!fs.existsSync(sqlitePath)) {
  console.error(`SQLite file not found: ${sqlitePath}`);
  process.exit(1);
}

const TABLES = [
  "users",
  "alarm_rules",
  "alarm_rule_state",
  "alarms",
  "readings_raw",
  "readings_hourly",
  "latest_readings",
  "data_migrations",
];
const BATCH = 1000;
const iso = (s) => (s == null ? null : new Date(s));
const bool = (n) => (n == null ? null : n === 1 || n === true);

const lite = new DatabaseSync(sqlitePath, { readOnly: true });
const rowsOf = (table) => lite.prepare(`SELECT * FROM ${table}`).all();

/** Inserts `rows` mapped by `toValues` into `table(columns)`, BATCH at a time. */
async function insertAll(client, table, columns, rows, toValues) {
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    const params = [];
    const tuples = chunk.map((row) => {
      const values = toValues(row);
      const placeholders = values.map((v) => {
        params.push(v);
        return `$${params.length}`;
      });
      return `(${placeholders.join(", ")})`;
    });
    await client.query(`INSERT INTO ${table} (${columns.join(", ")}) VALUES ${tuples.join(", ")}`, params);
  }
  return rows.length;
}

try {
  await runMigrations();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const counts = await client.query(
      `SELECT ${TABLES.map((t) => `(SELECT COUNT(*) FROM ${t}) AS ${t}`).join(", ")}`,
    );
    const nonEmpty = Object.entries(counts.rows[0]).filter(([, n]) => n > 0);
    if (nonEmpty.length && !replace) {
      throw new Error(
        `Target database is not empty (${nonEmpty.map(([t, n]) => `${t}: ${n}`).join(", ")}). ` +
          "Re-run with --replace to wipe these tables and import, or point DATABASE_URL at an empty database.",
      );
    }
    if (replace) {
      await client.query(`TRUNCATE ${[...TABLES, "api_responses"].join(", ")} RESTART IDENTITY CASCADE`);
      console.log("[import] --replace: emptied the target tables");
    }

    const n = {};
    n.users = await insertAll(
      client, "users",
      ["id", "username", "name", "email", "password_hash", "role", "status", "created_at", "last_login_at"],
      rowsOf("users"),
      (r) => [r.id, r.username, r.name, r.email, r.password_hash, r.role, r.status, iso(r.created_at), iso(r.last_login_at)],
    );
    n.alarm_rules = await insertAll(
      client, "alarm_rules",
      ["id", "category", "parameter", "location", "type", "message", "parameter_id", "low_limit", "low_limit_reset",
       "high_limit", "high_limit_reset", "unit", "enabled", "severity", "delay_seconds", "auto_reset", "trigger_text",
       "trigger_json", "operator_action"],
      rowsOf("alarm_rules"),
      (r) => [r.id, r.category, r.parameter, r.location, r.type, r.message, r.parameter_id, r.low_limit,
        r.low_limit_reset, r.high_limit, r.high_limit_reset, r.unit, bool(r.enabled), r.severity, r.delay_seconds,
        bool(r.auto_reset), r.trigger_text, r.trigger_json, r.operator_action],
    );
    n.alarm_rule_state = await insertAll(
      client, "alarm_rule_state",
      ["rule_id", "state", "pending_since", "active_alarm_id"],
      rowsOf("alarm_rule_state"),
      (r) => [r.rule_id, r.state, iso(r.pending_since), r.active_alarm_id],
    );
    n.alarms = await insertAll(
      client, "alarms",
      ["id", "rule_id", "parameter_id", "direction", "value_at_raise", "raised_at", "cleared_at",
       "acknowledged_by", "acknowledged_at", "comment"],
      rowsOf("alarms"),
      (r) => [r.id, r.rule_id, r.parameter_id, r.direction, r.value_at_raise, iso(r.raised_at), iso(r.cleared_at),
        r.acknowledged_by, iso(r.acknowledged_at), r.comment],
    );
    n.readings_raw = await insertAll(
      client, "readings_raw",
      ["id", "parameter_id", "value", "recorded_at"],
      rowsOf("readings_raw"),
      (r) => [r.id, r.parameter_id, r.value, iso(r.recorded_at)],
    );
    n.readings_hourly = await insertAll(
      client, "readings_hourly",
      ["id", "parameter_id", "hour_start", "avg_value", "min_value", "max_value", "sample_count"],
      rowsOf("readings_hourly"),
      (r) => [r.id, r.parameter_id, iso(r.hour_start), r.avg_value, r.min_value, r.max_value, r.sample_count],
    );
    n.latest_readings = await insertAll(
      client, "latest_readings",
      ["parameter_id", "value", "recorded_at"],
      rowsOf("latest_readings"),
      (r) => [r.parameter_id, r.value, iso(r.recorded_at)],
    );
    n.data_migrations = await insertAll(
      client, "data_migrations",
      ["name", "applied_at"],
      rowsOf("data_migrations"),
      (r) => [r.name, iso(r.applied_at)],
    );

    // Ids were copied explicitly; move each sequence past the highest one so
    // new rows don't collide.
    for (const t of ["users", "alarms", "readings_raw", "readings_hourly"]) {
      await client.query(
        `SELECT setval(pg_get_serial_sequence('${t}', 'id'), GREATEST((SELECT MAX(id) FROM ${t}), 1))`,
      );
    }

    // Verify before committing: every table has exactly as many rows as SQLite.
    const after = (
      await client.query(`SELECT ${TABLES.map((t) => `(SELECT COUNT(*) FROM ${t}) AS ${t}`).join(", ")}`)
    ).rows[0];
    const mismatches = TABLES.filter((t) => after[t] !== lite.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c);
    if (mismatches.length) throw new Error(`Row count mismatch after import: ${mismatches.join(", ")}`);

    await client.query("COMMIT");
    console.log("[import] done — rows copied:");
    for (const t of TABLES) console.log(`  ${t.padEnd(17)} ${n[t]}`);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
} catch (err) {
  console.error(`[import] failed, nothing was changed: ${err.message}`);
  process.exitCode = 1;
} finally {
  lite.close();
  await pool.end();
}

