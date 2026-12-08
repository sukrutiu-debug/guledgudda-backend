/**
 * `npm run alarms:import -- [options]` — load the Guledgudda master alarm list
 * (guledgudda.xlsx, sheet "Master Alarm List") into alarm_rules.
 *
 *   --file <path>        the workbook (default: the first that exists of
 *                        data/guledgudda.xlsx, guledgudda.xlsx,
 *                        data/Guledgudda_alarm.xlsx, Guledgudda_alarm.xlsx)
 *   --sheet <name>       default "Master Alarm List"
 *   --dry-run            do everything, print the result, then roll back
 *   --overwrite-limits   also overwrite limits / Enabled edited in Settings
 *   --enable-defaults    then switch ON the default rule set
 *                        (ENABLED_BY_DEFAULT in src/db/guledguddaAlarmKeys.js)
 *
 * Safe to re-run: every row is upserted by its Sr No (AL-001 ...), rules no
 * longer in the sheet are removed (or kept disabled if they have alarm
 * history), and limits / Enabled edited in Settings are kept unless
 * --overwrite-limits. Any problem in the sheet stops the import before the
 * database is touched; the database work is ONE verified transaction.
 * The conversion and the upsert live in src/db/alarmSheetImport.js (shared
 * with the first-start seed) — see there for the details.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { pool } from "../src/db/connection.js";
import { DATA_MIGRATION_NAMES } from "../src/db/seedAlarmRules.js";
import { ENABLED_BY_DEFAULT } from "../src/db/guledguddaAlarmKeys.js";
import { enableRules } from "../src/db/enableRules.js";
import {
  DEFAULT_SHEET,
  SHEET_CANDIDATES,
  findSheetFile,
  importRules,
  rulesFromSheet,
  sheetSha256,
} from "../src/db/alarmSheetImport.js";

// ---------------------------------------------------------------- options

function parseArgs(argv) {
  const opts = { file: null, sheet: DEFAULT_SHEET, dryRun: false, overwriteLimits: false, enableDefaults: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--file") opts.file = argv[++i];
    else if (a === "--sheet") opts.sheet = argv[++i];
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--overwrite-limits") opts.overwriteLimits = true;
    else if (a === "--enable-defaults") opts.enableDefaults = true;
    else throw new Error(`unknown option "${a}"`);
  }
  if (!opts.file) opts.file = findSheetFile() ?? SHEET_CANDIDATES[0];
  return opts;
}

// ---------------------------------------------------------------- main

function list(ids, max = 12) {
  if (!ids.length) return "none";
  return ids.length <= max ? ids.join(", ") : `${ids.slice(0, max).join(", ")} … (+${ids.length - max})`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.file)) throw new Error(`file not found: ${opts.file}`);
  const sha256 = sheetSha256(opts.file);
  console.log(`[import] ${path.basename(opts.file)} — sheet "${opts.sheet}" (sha256 ${sha256.slice(0, 12)}…)`);
  const db = new URL(process.env.DATABASE_URL);
  console.log(`[import] database "${db.pathname.slice(1)}" on ${db.hostname}:${db.port || 5432}${opts.dryRun ? " — DRY RUN" : ""}`);

  const { rules, problems, notes } = rulesFromSheet(opts.file, opts.sheet);
  for (const n of notes) console.log(`[import] note: ${n}`);
  if (problems.length) {
    console.error(`[import] ${problems.length} problem(s) in the sheet — nothing imported:`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exitCode = 1;
    return;
  }

  const noKey = rules.filter((r) => r.trigger.kind !== "no_data" && !r.parameterId).map((r) => r.id);
  const notEvaluated = rules
    .filter((r) => r.trigger.kind === "not_supported" || r.trigger.interlock?.kind === "unmapped_signal")
    .map((r) => r.id);
  const noLimits = rules
    .filter((r) => r.trigger.kind === "threshold" && r.lowLimit == null && r.highLimit == null)
    .map((r) => r.id);
  console.log(`[import] ${rules.length} rules read and checked`);

  const s = await importRules(
    rules,
    { dryRun: opts.dryRun, overwriteLimits: opts.overwriteLimits, dataMigrationNames: DATA_MIGRATION_NAMES },
    { file: path.basename(opts.file), sheet: opts.sheet, sha256 },
  );
  const fmt = (o) => `alarm_rules ${o.alarm_rules}, alarm_rule_state ${o.alarm_rule_state}, alarms ${o.alarms}`;
  console.log(`[import] before: ${fmt(s.before)}`);
  console.log(`[import] after:  ${fmt(s.after)}`);
  console.log(`[import] inserted ${s.inserted.length}: ${list(s.inserted)}`);
  console.log(`[import] updated ${s.updated.length}: ${list(s.updated.map((u) => `${u.id} (${u.fields.join(", ")})`), 8)}`);
  console.log(`[import] unchanged ${s.unchanged.length}`);
  console.log(`[import] removed ${s.removed.length}: ${list(s.removed)}`);
  if (s.retained.length) console.log(`[import] kept disabled (have alarm history) ${s.retained.length}: ${list(s.retained)}`);
  if (s.preservedSettings.length) console.log(`[import] kept Settings limits/Enabled: ${list(s.preservedSettings)}`);
  console.log(`[import] active alarms cleared (rule changed/removed): ${s.alarmsCleared}`);
  console.log(`[import] no plant API key yet (skipped by the evaluator): ${noKey.length}`);
  console.log(`[import] condition not evaluable as written: ${list(notEvaluated)}`);
  console.log(`[import] threshold rules with no limit yet (TBC): ${noLimits.length}`);
  console.log(opts.dryRun ? "[import] DRY RUN — rolled back, nothing changed" : "[import] committed");
  if (opts.enableDefaults && !opts.dryRun) {
    const e = await enableRules(ENABLED_BY_DEFAULT, { actor: { id: null, username: "cli" } });
    console.log(`[import] default rules switched ON ${e.enabled.length}: ${list(e.enabled, 20)}`);
    if (e.alreadyOn.length) console.log(`[import] already ON ${e.alreadyOn.length}: ${list(e.alreadyOn, 20)}`);
    if (e.skipped.length) console.log(`[import] not enabled (missing or no plant API key): ${list(e.skipped)}`);
  }
}

try {
  await main();
} catch (err) {
  console.error(`[import] FAILED: ${err.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
