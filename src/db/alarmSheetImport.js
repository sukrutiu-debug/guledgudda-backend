/**
 * The Guledgudda master alarm list (guledgudda.xlsx, sheet "Master Alarm
 * List") -> alarm_rules. Shared by `npm run alarms:import`
 * (scripts/import-alarm-rules.js) and the first-start seed
 * (seedAlarmRulesIfEmpty in seedAlarmRules.js), so both convert, validate and
 * write rules in exactly the same way.
 *
 * importRules() is safe to re-run. The sheet is the master list:
 * - every row is upserted by its Sr No (AL-001 ...), never duplicated;
 * - a rule in the database but not in the sheet is deleted (with its
 *   alarm_rule_state row) — or, if it has alarm history, kept DISABLED so
 *   the history stays intact; alarms rows are never deleted;
 * - a new or changed rule's alarm_rule_state is reset to normal (an active
 *   alarm of a changed rule is cleared with reason "rule_changed"), so no
 *   timer started under the old definition carries over; unchanged rules
 *   keep their state;
 * - limits and Enabled edited in Settings > Alarm Configuration (updated_by =
 *   a user) are kept unless overwriteLimits; everything else on the rule
 *   follows the sheet. New rules are imported DISABLED.
 *
 * Every row is converted and checked first by rulesFromSheet() (the same
 * checks as a Settings save, plus: known category / severity / delay, a
 * numeric or N/A/TBC limit, a Trigger / Condition this module knows how to
 * structure). The database work runs in ONE transaction, under the
 * evaluator's lock, and is verified (row counts, one state row per rule,
 * alarm history untouched) before it commits.
 *
 * Plant API keys come from ./guledguddaAlarmKeys.js; rules without one get
 * parameter_id = null and are skipped by the evaluator.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withTransaction } from "./connection.js";
import { audit } from "../audit.js";
import { validate } from "../routes/alarmRules.js";
import { readXlsxSheet } from "./readXlsx.js";
import { PARAMETER_KEYS, PUMP_INTERLOCKS } from "./guledguddaAlarmKeys.js";
import { parseConstantDataSeconds } from "../frozenDuration.js";

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DEFAULT_SHEET = "Master Alarm List";
/** updated_by for rows written from the sheet; anything else (other than
 * "system") means a person changed the rule in Settings. */
const IMPORT_USER = "import";
/** Same key as the evaluator's (src/evaluator.js): never interleave with an evaluation. */
const EVALUATION_LOCK_KEY = 72_810_002;

/** Where the workbook is looked for (first that exists, else null):
 * data/guledgudda.xlsx, guledgudda.xlsx (the client's file name), then the
 * older data/Guledgudda_alarm.xlsx / Guledgudda_alarm.xlsx. Workbooks are
 * gitignored (*.xlsx). */
export const SHEET_CANDIDATES = [
  "data/guledgudda.xlsx",
  "guledgudda.xlsx",
  "data/Guledgudda_alarm.xlsx",
  "Guledgudda_alarm.xlsx",
].map((p) => path.join(backendRoot, p));
export function findSheetFile() {
  return SHEET_CANDIDATES.find((p) => fs.existsSync(p)) ?? null;
}

export function sheetSha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

const COLUMNS = {
  id: "Sr No",
  location: "Station / Location",
  parameter: "Device / System",
  message: "Alarm Message / Event",
  type: "Alarm Type",
  category: "Alarm Category",
  setpoint: "Default SetPoint Value",
  resetPoint: "Auto Reset Point",
  triggerText: "Trigger / Condition",
  severity: "Suggested Severity",
  delay: "Delay / Debounce",
  autoReset: "Auto Reset?",
  operatorAction: "Operator Action / Purpose",
};
/** Header spelling varies ("Alarm Message/ Event"): compare case-, space- and slash-spacing-insensitively. */
const headerKey = (s) => String(s ?? "").toLowerCase().replace(/\s*\/\s*/g, "/").replace(/\s+/g, " ").trim();

const CATEGORIES = { "system alarm": "system", "process alarm": "process", "quality alarm": "quality" };
const SEVERITIES = ["critical", "major", "minor", "info"];
const NO_VALUE = new Set(["", "n/a", "na", "tbc", "-", "–"]);

/** Same units as buildAlarmRule()'s deriveUnit, plus the Guledgudda sheet's
 * abbreviations (RCL = residual chlorine, TU = turbidity). */
const UNITS = [
  [/\blevel\b/i, "m"],
  [/\bpressure\b/i, "bar"],
  [/\bflow\b/i, "m³/hr"],
  [/\bph\b/i, "pH"],
  [/\b(tu|turbidity)\b/i, "NTU"],
  [/\b(rcl|chlorine)\b/i, "mg/L"],
  [/\bconductivity\b/i, "µS/cm"],
];

const tidy = (v) => (v === null || v === undefined ? "" : String(v).replace(/\s+/g, " ").trim());

/** The sheet's unit spellings -> the app's (Settings, reports, cards). */
const UNIT_ALIASES = { "m³/h": "m³/hr", "m3/h": "m³/hr", "m3/hr": "m³/hr" };
const normalizeUnit = (u) => (u ? (UNIT_ALIASES[u.toLowerCase()] ?? u) : null);

/** "0.2 mg/L" -> { value: 0.2, unit: "mg/L" }; N/A / TBC / blank -> nulls;
 * "TBC (m³/h)" -> { value: null, unit: "m³/hr" } (limit still to be confirmed,
 * engineering unit known). */
function parseLimit(raw) {
  if (typeof raw === "number") return { value: raw, unit: null };
  const s = tidy(raw);
  if (NO_VALUE.has(s.toLowerCase())) return { value: null, unit: null };
  const pending = /^(tbc|n\/a|na)\s*\(\s*([^)]+?)\s*\)$/i.exec(s);
  if (pending) return { value: null, unit: normalizeUnit(pending[2]) };
  const m = /^(-?\d+(?:\.\d+)?)\s*(.*)$/.exec(s);
  if (!m) return { error: `"${s}" is not a number, N/A or TBC` };
  return { value: Number(m[1]), unit: normalizeUnit(m[2] || null) };
}

/** "5 Min" -> 300, "1 Hour" / "1hr" -> 3600, "24 Hours" -> 86400,
 * "Immediate" -> 0. A trailing note in brackets ("5 min (proposed)") is
 * ignored; the full text stays visible in the rule's Trigger / Condition. */
function parseDelay(raw) {
  const s = tidy(raw)
    .toLowerCase()
    .replace(/\s*\([^)]*\)\s*$/, "");
  if (s === "immediate" || s === "0") return 0;
  const m = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/.exec(s);
  if (!m) return null;
  const mult = { s: 1, m: 60, h: 3600, d: 86400 }[m[2][0]];
  return Math.round(Number(m[1]) * mult);
}

function directionOf(type) {
  if (/status|fault/i.test(type)) return null;
  if (/\blow\b/i.test(type)) return "low";
  if (/\bhigh\b/i.test(type)) return "high";
  return null;
}

/**
 * "Trigger / Condition" text -> trigger_json (AlarmTrigger, see the
 * frontend's src/api/types.ts and src/evaluator.js). Returns { trigger } or
 * { error }. Only wordings in the Guledgudda sheet are recognised; anything
 * else is an error rather than a guess.
 */
function buildTrigger(id, text, direction) {
  const key = PARAMETER_KEYS[id] ?? null;
  if (/\bno fresh telemetry\b|\bapi heartbeat\b/i.test(text)) return { trigger: { kind: "no_data" } };
  // "Pump House RTU Status Low for 1 hour" (the hour is the rule's Delay / Debounce).
  if (/\brtu\b.*\bheartbeat\b.*\babsent\b|\brtu status low\b/i.test(text)) {
    return { trigger: { kind: "status_off", parameterId: key } };
  }
  const frozen = /\bfrozen\b.*\bcontinuously for (\d+(?:\.\d+)?)\s*(hours?|hrs?|minutes?|mins?)\b/i.exec(text);
  if (frozen) {
    const seconds = Math.round(Number(frozen[1]) * (frozen[2].toLowerCase().startsWith("h") ? 3600 : 60));
    return { trigger: { kind: "frozen_value", parameterId: key, durationSeconds: seconds } };
  }
  // "Constant Data for 24 Hours" — same parser the evaluator uses (src/frozenDuration.js).
  const constantSeconds = parseConstantDataSeconds(text);
  if (constantSeconds !== null) {
    return { trigger: { kind: "frozen_value", parameterId: key, durationSeconds: constantSeconds } };
  }
  if (/\bpump run feedback unexpectedly drops\b|\bstatus changes from run to off\b/i.test(text)) {
    return { trigger: { kind: "run_to_off", parameterId: key } };
  }
  // "Either of PW pump running but outlet flow below minimum ( flow Zero)".
  // Needs the flow key AND the pump run-status keys; until both are mapped the
  // flow key is left out, so the evaluator can't judge it (rather than
  // silently treating "no pumps listed" as "no pump running").
  if (/\bpumps?\b.*\brunning\b.*\bflow\b.*\b(below minimum|zero)\b/i.test(text)) {
    const pumps = PUMP_INTERLOCKS[id] ?? [];
    return {
      trigger: { kind: "no_flow_while_running", parameterId: pumps.length ? key : null, runningParameterIds: pumps },
    };
  }
  if (/\babnormally low relative to\b/i.test(text)) {
    // AL-058: PSF outlet vs pump outlet flow. No deviation amount in the sheet
    // and no PSF outlet signal — stored as-is; the evaluator skips unknown kinds.
    return {
      trigger: {
        kind: "not_supported",
        parameterId: null,
        description: "Relative flow comparison with no amount given and no PSF outlet signal in the plant API",
      },
    };
  }
  // Low / High limit wordings, e.g. "Level below Low setpoint", "Below
  // configured minimum", "Flow above high operating limit".
  if (/\b(below|above)\b.*\b(threshold|level|limit|setpoint|minimum|maximum)\b|\blimit exceeded\b/i.test(text)) {
    if (!direction) return { error: "a Low/High threshold condition, but the Alarm Type has no Low or High" };
    const said = /\bbelow\b|\blow limit\b/i.test(text) ? "low" : /\babove\b|\bhigh limit\b/i.test(text) ? "high" : null;
    if (said && said !== direction) return { error: `condition says ${said} but the Alarm Type says ${direction}` };
    const trigger = { kind: "threshold", parameterId: key, direction };
    // "... while associated pump running", "... while pump is running",
    // "... while at least one PW pump is running".
    if (/\bwhile\b.*\bpumps?\b.*\brunning\b/i.test(text)) {
      const pumps = PUMP_INTERLOCKS[id];
      trigger.interlock = pumps?.length
        ? { kind: "any_running", parameterIds: pumps }
        : { kind: "unmapped_signal", description: "Associated pump run status (no such signal confirmed in the plant API)" };
    } else if (/\bwhen\b.*\b(filling|valve)\b/i.test(text)) {
      // "... when filling command/valve open": no such signal in the instrument list.
      trigger.interlock = {
        kind: "unmapped_signal",
        description: "Filling command / valve open (no such signal in the instrument list or plant API)",
      };
    }
    return { trigger };
  }
  return { error: `Trigger / Condition not recognised: "${text}"` };
}

/** Reads the sheet and converts every row. Returns { rules, problems, notes };
 * `problems` non-empty means the sheet must not be imported. */
export function rulesFromSheet(file, sheet = DEFAULT_SHEET) {
  const rows = readXlsxSheet(file, sheet);
  const problems = [];
  const notes = [];
  const header = rows.find((r) => r.cells.some((c) => tidy(c) !== ""));
  if (!header) return { rules: [], problems: ["the sheet is empty"], notes };
  const col = {};
  for (const [field, name] of Object.entries(COLUMNS)) {
    const i = header.cells.findIndex((c) => headerKey(c) === headerKey(name));
    if (i < 0) problems.push(`column "${name}" not found in the header row`);
    else col[field] = i;
  }
  const known = new Set(Object.values(COLUMNS).map(headerKey));
  const extra = header.cells.map(tidy).filter((c) => c && !known.has(headerKey(c)));
  if (extra.length) notes.push(`ignored extra column(s): ${extra.join(", ")}`);
  if (problems.length) return { rules: [], problems, notes };

  const rules = [];
  const seen = new Map();
  for (const row of rows.slice(rows.indexOf(header) + 1)) {
    const get = (f) => row.cells[col[f]] ?? null;
    if (Object.keys(COLUMNS).every((f) => tidy(get(f)) === "")) continue; // blank row
    const id = tidy(get("id"));
    const where = `row ${row.rowNumber}${id ? ` (${id})` : ""}`;
    const bad = (msg) => problems.push(`${where}: ${msg}`);

    if (!/^AL-\d+$/.test(id)) {
      bad(`Sr No "${id}" is not like AL-001`);
      continue;
    }
    if (seen.has(id)) bad(`duplicate Sr No (also row ${seen.get(id)})`);
    seen.set(id, row.rowNumber);
    for (const f of ["location", "parameter", "message", "type", "triggerText", "operatorAction"]) {
      if (!tidy(get(f))) bad(`"${COLUMNS[f]}" is blank`);
    }

    const type = tidy(get("type"));
    const category = CATEGORIES[tidy(get("category")).toLowerCase()];
    if (!category) bad(`unknown Alarm Category "${tidy(get("category"))}"`);
    const severity = tidy(get("severity")).toLowerCase();
    if (!SEVERITIES.includes(severity)) bad(`unknown Suggested Severity "${tidy(get("severity"))}"`);
    const delaySeconds = parseDelay(get("delay"));
    if (delaySeconds === null) bad(`Delay / Debounce "${tidy(get("delay"))}" not understood`);
    const autoResetText = tidy(get("autoReset")).toLowerCase();
    if (!["yes", "no"].includes(autoResetText)) bad(`Auto Reset? "${tidy(get("autoReset"))}" is not Yes/No`);

    const setpoint = parseLimit(get("setpoint"));
    const reset = parseLimit(get("resetPoint"));
    if (setpoint.error) bad(`Default SetPoint Value: ${setpoint.error}`);
    if (reset.error) bad(`Auto Reset Point: ${reset.error}`);

    const direction = directionOf(type);
    const triggerText = tidy(get("triggerText"));
    const built = buildTrigger(id, triggerText, direction);
    if (built.error) {
      bad(built.error);
      continue;
    }
    const usesLimits = built.trigger.kind === "threshold";
    if (!usesLimits && (setpoint.value != null || reset.value != null)) {
      bad(`has a numeric set point / reset, but its condition (${built.trigger.kind}) uses no limits`);
    }

    const derivedUnit = UNITS.find(([re]) => re.test(type))?.[1] ?? "-";
    const unit = setpoint.unit ?? reset.unit ?? derivedUnit;
    if ((setpoint.unit || reset.unit) && unit !== derivedUnit && derivedUnit !== "-") {
      notes.push(`${id}: unit "${unit}" from the set point differs from the usual "${derivedUnit}" for "${type}"`);
    }

    const lim = (dir, v) => (usesLimits && direction === dir ? v : null);
    const rule = {
      id,
      category,
      parameter: tidy(get("parameter")),
      location: tidy(get("location")),
      type,
      message: tidy(get("message")),
      parameterId: built.trigger.parameterId ?? null,
      lowLimit: lim("low", setpoint.value ?? null),
      lowLimitReset: lim("low", reset.value ?? null),
      highLimit: lim("high", setpoint.value ?? null),
      highLimitReset: lim("high", reset.value ?? null),
      unit,
      enabled: false,
      severity,
      delaySeconds,
      autoReset: autoResetText === "yes",
      triggerText,
      trigger: built.trigger,
      operatorAction: tidy(get("operatorAction")),
    };
    const invalid = validate(rule, {});
    if (invalid) bad(invalid);
    rules.push(rule);
  }

  for (const map of [PARAMETER_KEYS, PUMP_INTERLOCKS]) {
    for (const id of Object.keys(map)) {
      if (!seen.has(id)) problems.push(`guledguddaAlarmKeys.js lists ${id}, which is not in the sheet`);
    }
  }
  if (!rules.length && !problems.length) problems.push("no alarm rows found");
  return { rules, problems, notes };
}

// ---------------------------------------------------------------- database

const SELECT_RULES = `
  SELECT id, category, parameter, location, type, message, parameter_id AS "parameterId",
         low_limit AS "lowLimit", low_limit_reset AS "lowLimitReset",
         high_limit AS "highLimit", high_limit_reset AS "highLimitReset",
         unit, enabled, severity, delay_seconds AS "delaySeconds", auto_reset AS "autoReset",
         trigger_text AS "triggerText", trigger_json AS "trigger", operator_action AS "operatorAction",
         updated_by AS "updatedBy"
  FROM alarm_rules`;

const FIELDS = [
  ["category", "category"],
  ["parameter", "parameter"],
  ["location", "location"],
  ["type", "type"],
  ["message", "message"],
  ["parameterId", "parameter_id"],
  ["lowLimit", "low_limit"],
  ["lowLimitReset", "low_limit_reset"],
  ["highLimit", "high_limit"],
  ["highLimitReset", "high_limit_reset"],
  ["unit", "unit"],
  ["enabled", "enabled"],
  ["severity", "severity"],
  ["delaySeconds", "delay_seconds"],
  ["autoReset", "auto_reset"],
  ["triggerText", "trigger_text"],
  ["trigger", "trigger_json"],
  ["operatorAction", "operator_action"],
];
const SETTINGS_FIELDS = ["lowLimit", "lowLimitReset", "highLimit", "highLimitReset", "enabled"];

/** JSON with sorted keys, so jsonb read back from PostgreSQL compares equal. */
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

const editedInSettings = (row) => row.updatedBy != null && row.updatedBy !== IMPORT_USER && row.updatedBy !== "system";

const count = async (client, table) => (await client.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n;

async function resetState(client, ruleId, reason, now) {
  const { rowCount: clearedAlarms } = await client.query(
    "UPDATE alarms SET cleared_at = $1, cleared_reason = $2 WHERE rule_id = $3 AND cleared_at IS NULL",
    [now, reason, ruleId],
  );
  await client.query(
    `INSERT INTO alarm_rule_state (rule_id, state, pending_since, active_alarm_id) VALUES ($1, 'normal', NULL, NULL)
     ON CONFLICT (rule_id) DO UPDATE SET state = 'normal', pending_since = NULL, active_alarm_id = NULL`,
    [ruleId],
  );
  return clearedAlarms;
}

class DryRun extends Error {}

/**
 * Upserts `rules` (from rulesFromSheet) in one verified transaction.
 * opts: { dryRun, overwriteLimits, actor ({ id, username } for the audit
 * entry), auditAction ("ALARM_RULES_IMPORTED" | "ALARM_RULES_SEEDED"),
 * dataMigrationNames (recorded as applied — the old template revisions in
 * seedAlarmRules.js, so they never run against this list) }.
 */
export async function importRules(rules, opts, source) {
  opts = {
    dryRun: false,
    overwriteLimits: false,
    actor: { id: null, username: "cli" },
    auditAction: "ALARM_RULES_IMPORTED",
    dataMigrationNames: [],
    ...opts,
  };
  const now = new Date();
  const summary = {
    before: {},
    after: {},
    inserted: [],
    updated: [],
    unchanged: [],
    removed: [],
    retained: [],
    preservedSettings: [],
    alarmsCleared: 0,
  };

  try {
    await withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock($1)", [EVALUATION_LOCK_KEY]);
      for (const t of ["alarm_rules", "alarm_rule_state", "alarms"]) summary.before[t] = await count(client, t);
      const activeBefore = (await client.query("SELECT count(*) AS n FROM alarms WHERE cleared_at IS NULL")).rows[0].n;

      const existing = new Map((await client.query(SELECT_RULES)).rows.map((r) => [r.id, r]));
      const history = new Map(
        (await client.query("SELECT rule_id, count(*) AS n FROM alarms GROUP BY rule_id")).rows.map((r) => [r.rule_id, r.n]),
      );
      const problems = [];

      for (const sheetRule of rules) {
        const current = existing.get(sheetRule.id);
        const next = { ...sheetRule };
        const keep = current && !opts.overwriteLimits && editedInSettings(current);
        if (keep) {
          for (const f of SETTINGS_FIELDS) next[f] = current[f];
          const invalid = validate(next, {});
          if (invalid) {
            problems.push(
              `${next.id}: its Settings-edited limits no longer fit the sheet's condition (${invalid}) — fix them in Settings or re-run with --overwrite-limits`,
            );
            continue;
          }
          summary.preservedSettings.push(next.id);
        }
        const values = FIELDS.map(([f]) => (f === "trigger" ? JSON.stringify(next.trigger) : next[f]));

        if (!current) {
          await client.query(
            `INSERT INTO alarm_rules (id, ${FIELDS.map(([, c]) => c).join(", ")}, updated_at, updated_by)
             VALUES ($1, ${FIELDS.map(([f], i) => (f === "trigger" ? `$${i + 2}::jsonb` : `$${i + 2}`)).join(", ")}, $${FIELDS.length + 2}, $${FIELDS.length + 3})`,
            [next.id, ...values, now, IMPORT_USER],
          );
          await resetState(client, next.id, "rule_changed", now);
          summary.inserted.push(next.id);
          continue;
        }

        const changed = FIELDS.filter(([f]) => stable(current[f]) !== stable(next[f])).map(([f]) => f);
        if (!changed.length) {
          summary.unchanged.push(next.id);
          continue;
        }
        // Kept Settings edits keep their editor as updated_by, so the next
        // re-run still recognises them.
        const by = keep ? current.updatedBy : IMPORT_USER;
        await client.query(
          `UPDATE alarm_rules SET ${FIELDS.map(([f, c], i) => `${c} = $${i + 2}${f === "trigger" ? "::jsonb" : ""}`).join(", ")},
             updated_at = $${FIELDS.length + 2}, updated_by = $${FIELDS.length + 3}
           WHERE id = $1`,
          [next.id, ...values, now, by],
        );
        summary.alarmsCleared += await resetState(client, next.id, "rule_changed", now);
        summary.updated.push({ id: next.id, fields: changed });
      }
      if (problems.length) throw new Error(`import refused:\n  ${problems.join("\n  ")}`);

      const sheetIds = new Set(rules.map((r) => r.id));
      for (const id of existing.keys()) {
        if (sheetIds.has(id)) continue;
        if (history.get(id)) {
          // Alarm rows reference the rule: keep it (disabled) so history stays whole.
          await client.query("UPDATE alarm_rules SET enabled = false, updated_at = $2, updated_by = $3 WHERE id = $1", [
            id,
            now,
            IMPORT_USER,
          ]);
          summary.alarmsCleared += await resetState(client, id, "rule_disabled", now);
          summary.retained.push(id);
        } else {
          await client.query("DELETE FROM alarm_rule_state WHERE rule_id = $1", [id]);
          await client.query("DELETE FROM alarm_rules WHERE id = $1", [id]);
          summary.removed.push(id);
        }
      }

      // The old template revisions in seedAlarmRules.js — mark them done so
      // they never run against this list.
      for (const name of opts.dataMigrationNames) {
        await client.query("INSERT INTO data_migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
          name,
          now,
        ]);
      }

      // Verify before committing.
      for (const t of ["alarm_rules", "alarm_rule_state", "alarms"]) summary.after[t] = await count(client, t);
      const expectedRules = rules.length + summary.retained.length;
      const checks = [];
      if (summary.after.alarm_rules !== expectedRules) {
        checks.push(`alarm_rules has ${summary.after.alarm_rules} rows, expected ${expectedRules}`);
      }
      const { rows: missing } = await client.query("SELECT id FROM alarm_rules WHERE NOT (id = ANY($1)) AND NOT (id = ANY($2))", [
        [...sheetIds],
        summary.retained,
      ]);
      if (missing.length) checks.push(`unexpected rules left: ${missing.map((r) => r.id).join(", ")}`);
      const { rows: noState } = await client.query(
        "SELECT r.id FROM alarm_rules r LEFT JOIN alarm_rule_state s ON s.rule_id = r.id WHERE s.rule_id IS NULL",
      );
      if (noState.length) checks.push(`rules without a state row: ${noState.map((r) => r.id).join(", ")}`);
      if (summary.after.alarm_rule_state !== summary.after.alarm_rules) {
        checks.push(`alarm_rule_state has ${summary.after.alarm_rule_state} rows for ${summary.after.alarm_rules} rules`);
      }
      if (summary.after.alarms !== summary.before.alarms) {
        checks.push(`alarms changed from ${summary.before.alarms} to ${summary.after.alarms} rows — history must not change`);
      }
      const activeAfter = (await client.query("SELECT count(*) AS n FROM alarms WHERE cleared_at IS NULL")).rows[0].n;
      if (activeBefore - activeAfter !== summary.alarmsCleared) checks.push("active alarm count doesn't add up");
      if (checks.length) throw new Error(`verification failed, nothing changed:\n  ${checks.join("\n  ")}`);

      await audit(
        {
          actor: opts.actor,
          action: opts.auditAction,
          module: "Alarm Configuration",
          target: `${rules.length} rules`,
          details: {
            source,
            inserted: summary.inserted.length,
            updated: summary.updated.map((u) => u.id),
            unchanged: summary.unchanged.length,
            removed: summary.removed,
            retainedWithHistory: summary.retained,
            keptSettingsEdits: summary.preservedSettings,
            overwriteLimits: opts.overwriteLimits,
            alarmsCleared: summary.alarmsCleared,
          },
        },
        client,
      );

      if (opts.dryRun) throw new DryRun();
    });
  } catch (err) {
    if (!(err instanceof DryRun)) throw err;
  }
  return summary;
}
