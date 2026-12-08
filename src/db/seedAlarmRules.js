import path from "node:path";
import { query, withTransaction } from "./connection.js";
import { getFrozenStatuses } from "./readingsRepo.js";
import { audit } from "../audit.js";
import { parseConstantDataSeconds } from "../frozenDuration.js";
import { DEFAULT_SHEET, findSheetFile, importRules, rulesFromSheet, sheetSha256 } from "./alarmSheetImport.js";

/** Seeds alarm_rules once, if the table is empty, from the Guledgudda master
 * alarm list (guledgudda.xlsx — see findSheetFile() for where it is
 * looked for). Never overwrites existing rows — once the backend is running,
 * the rules belong to its own database (and to edits made through the API);
 * later sheet changes go through `npm run alarms:import`.
 *
 * Same conversion, validation and verified single transaction as the import
 * (src/db/alarmSheetImport.js); every rule is seeded DISABLED. There is
 * deliberately NO fallback list: if the sheet is missing or has problems the
 * table stays empty (logged), the backend still starts, and you run
 * `npm run alarms:import` once the sheet is fixed. */
export async function seedAlarmRulesIfEmpty(logger = console) {
  const { rows } = await query("SELECT COUNT(*) AS count FROM alarm_rules");
  if (rows[0].count > 0) return { seeded: false, count: rows[0].count };

  const file = findSheetFile();
  if (!file) {
    logger.warn(
      "[seed] alarm_rules is empty and no Guledgudda alarm workbook (guledgudda.xlsx) was found — no alarm rules seeded. Add the sheet and run `npm run alarms:import`.",
    );
    return { seeded: false, count: 0, reason: "sheet not found" };
  }
  const { rules, problems } = rulesFromSheet(file, DEFAULT_SHEET);
  if (problems.length) {
    logger.error(`[seed] ${path.basename(file)} has ${problems.length} problem(s) — no alarm rules seeded:`);
    for (const p of problems.slice(0, 20)) logger.error(`  - ${p}`);
    return { seeded: false, count: 0, reason: "problems in the sheet" };
  }
  await importRules(
    rules,
    { actor: { id: null, username: "system" }, auditAction: "ALARM_RULES_SEEDED", dataMigrationNames: DATA_MIGRATION_NAMES },
    { file: path.basename(file), sheet: DEFAULT_SHEET, sha256: sheetSha256(file), seed: true },
  );
  return { seeded: true, count: rules.length, file: path.basename(file) };
}

/** "Constant Data for 6 Hours" (stuck-sensor) rules, in any spelling/spacing. */
const CONSTANT_DATA_6H_SQL = String.raw`^\s*constant\s*data\s*for\s*6\s*(hours?|hrs?|h)\s*$`;
const NEW_CONSTANT_DATA_TEXT = "Constant Data for 24 Hours";
const NEW_CONSTANT_DATA_SECONDS = 24 * 3600;
const OLD_CONSTANT_DATA_SECONDS = 6 * 3600;

/**
 * "Constant Data for 6 Hours" -> "Constant Data for 24 Hours" (client
 * request, 18 Oct 2026). Touches ONLY frozen_value rules whose condition
 * reads 6 hours: their text, trigger durationSeconds (86400), and a Delay /
 * Debounce of exactly 6 h (21600 -> 86400; a 5 min delay stays). Limits,
 * Status (enabled) and every other rule are left exactly as they are.
 *
 * State: a pending dwell timer for these rules restarts (state normal), so
 * the 24-hour window starts cleanly. An active alarm is re-judged now over
 * 24 hours: still stuck for 24 h (or not enough history to tell) -> it stays
 * active; not stuck for 24 h -> cleared with reason "rule_changed". Alarm
 * history (alarms rows) is never deleted. One audit_log entry per rule.
 */
async function applyConstantData24h(client, now = new Date()) {
  const { rows: changed } = await client.query(
    `UPDATE alarm_rules r SET
       trigger_text = $2,
       trigger_json = jsonb_set(r.trigger_json, '{durationSeconds}', to_jsonb($3::int)),
       delay_seconds = CASE WHEN r.delay_seconds = $4 THEN $3 ELSE r.delay_seconds END,
       updated_at = now(), updated_by = 'system'
     FROM alarm_rules old
     WHERE old.id = r.id AND r.trigger_json->>'kind' = 'frozen_value' AND r.trigger_text ~* $1
     RETURNING r.id, r.parameter, r.location, r.enabled, r.trigger_json->>'parameterId' AS "parameterId",
               old.trigger_text AS "oldText", old.trigger_json->>'durationSeconds' AS "oldDuration",
               old.delay_seconds AS "oldDelay", r.delay_seconds AS "newDelay"`,
    [CONSTANT_DATA_6H_SQL, NEW_CONSTANT_DATA_TEXT, NEW_CONSTANT_DATA_SECONDS, OLD_CONSTANT_DATA_SECONDS],
  );
  // Safety net: if any stuck-sensor rule still reads as 6 hours (a wording the
  // pattern above missed), fail — the transaction rolls back, nothing is
  // recorded as applied, and it's retried on the next start.
  const { rows: frozenRules } = await client.query(
    "SELECT id, trigger_text FROM alarm_rules WHERE trigger_json->>'kind' = 'frozen_value'",
  );
  const missed = frozenRules.filter((r) => parseConstantDataSeconds(r.trigger_text) === OLD_CONSTANT_DATA_SECONDS);
  if (missed.length) {
    throw new Error(`Constant Data 24 h: ${missed.map((r) => r.id).join(", ")} still read 6 hours — not applied`);
  }
  if (!changed.length) return 0;
  const ids = changed.map((r) => r.id);

  await client.query(
    "UPDATE alarm_rule_state SET state = 'normal', pending_since = NULL WHERE rule_id = ANY($1) AND state LIKE 'pending%'",
    [ids],
  );

  const { rows: active } = await client.query(
    "SELECT rule_id FROM alarm_rule_state WHERE rule_id = ANY($1) AND state = 'active'",
    [ids],
  );
  const activeRules = changed.filter((r) => active.some((a) => a.rule_id === r.id) && r.enabled && r.parameterId);
  if (activeRules.length) {
    const statuses = await getFrozenStatuses(
      activeRules.map((r) => r.parameterId),
      NEW_CONSTANT_DATA_SECONDS,
      now,
      client,
    );
    for (const r of activeRules) {
      const s = statuses.get(r.parameterId);
      if (!s?.covered || s.frozen) continue; // still stuck for 24 h, or can't tell yet: keep it
      await client.query(
        "UPDATE alarms SET cleared_at = $1, cleared_reason = 'rule_changed' WHERE rule_id = $2 AND cleared_at IS NULL",
        [now, r.id],
      );
      await client.query(
        "UPDATE alarm_rule_state SET state = 'normal', pending_since = NULL, active_alarm_id = NULL WHERE rule_id = $1",
        [r.id],
      );
    }
  }

  for (const r of changed) {
    const changes = {
      triggerText: { from: r.oldText, to: NEW_CONSTANT_DATA_TEXT },
      durationSeconds: { from: Number(r.oldDuration), to: NEW_CONSTANT_DATA_SECONDS },
    };
    if (r.oldDelay !== r.newDelay) changes.delaySeconds = { from: r.oldDelay, to: r.newDelay };
    await audit(
      {
        actor: { id: null, username: "system" },
        action: "ALARM_RULE_UPDATED",
        module: "Alarm Configuration",
        target: r.id,
        details: { parameter: r.parameter, location: r.location, changes, reason: "Constant Data 6 h -> 24 h" },
      },
      client,
    );
  }
  return changed.length;
}

/** name -> one-time change. Names are permanent: once recorded in the
 * data_migrations table, that change never runs again on this database.
 * (These already ran on the SQLite dev database; its data_migrations rows
 * are carried over by scripts/migrate-sqlite-to-pg.js, so they don't re-run.) */
const DATA_MIGRATIONS = {
  // (The Alnavar alarm-list revisions copied from the original backend were
  // removed 2026-12-01: Guledgudda has its own list.)
  // "Constant Data for 6 Hours" -> 24 Hours, on those rules only. The
  // Guledgudda sheet already says 24 hours and the import records this as
  // applied; it is kept only as a safety net for an older 6-hour sheet.
  "2026-10-18-constant-data-24h": applyConstantData24h,
};

/** Every data migration name. The sheet import and seed
 * (src/db/alarmSheetImport.js) record them as applied when they write the
 * list, so none runs on top of a freshly written Guledgudda list. */
export const DATA_MIGRATION_NAMES = Object.keys(DATA_MIGRATIONS);

/** Runs every data migration this database hasn't had yet, each in its own
 * transaction together with its data_migrations record — so a failure leaves
 * the database exactly as it was, and the change is retried on next start. */
export { applyConstantData24h };

/** Changes that must never stop the backend from starting (and polling): if
 * one fails it's rolled back, logged, and retried on the next start. */
const NON_BLOCKING_DATA_MIGRATIONS = new Set(["2026-10-18-constant-data-24h"]);

export async function applyDataMigrations(logger = console) {
  for (const [name, run] of Object.entries(DATA_MIGRATIONS)) {
    const { rowCount } = await query("SELECT 1 FROM data_migrations WHERE name = $1", [name]);
    if (rowCount) continue;
    try {
      const changed = await withTransaction(async (client) => {
        const result = await run(client);
        await client.query("INSERT INTO data_migrations (name, applied_at) VALUES ($1, now())", [name]);
        return result;
      });
      logger.log(`[migrate] applied ${name} (${changed} row(s))`);
    } catch (err) {
      if (!NON_BLOCKING_DATA_MIGRATIONS.has(name)) throw err;
      logger.error(`[migrate] ${name} FAILED, not applied (will retry on next start): ${err.message}`);
    }
  }
}
