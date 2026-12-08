import { Router } from "express";
import { query, withTransaction } from "../db/connection.js";
import { asyncHandler } from "./asyncHandler.js";
import { requireLevel } from "../auth/middleware.js";
import { auditRequest } from "../audit.js";

export const alarmRulesRouter = Router();

// Already the frontend's AlarmRule shape (src/api/types.ts) plus parameterId:
// booleans are real booleans and trigger_json is jsonb (parsed by pg).
// camelCase aliases are quoted: PostgreSQL lowercases unquoted identifiers.
const SELECT_RULE = `
  SELECT
    id, category, parameter, location, type, message, parameter_id AS "parameterId",
    low_limit AS "lowLimit", low_limit_reset AS "lowLimitReset",
    high_limit AS "highLimit", high_limit_reset AS "highLimitReset",
    unit, enabled, severity, delay_seconds AS "delaySeconds", auto_reset AS "autoReset",
    trigger_text AS "triggerText", trigger_json AS "trigger", operator_action AS "operatorAction",
    updated_at AS "updatedAt", updated_by AS "updatedBy"
  FROM alarm_rules
`;
const ORDER = "ORDER BY CAST(substr(id, 4) AS INTEGER)";

/** All rules, sorted AL-1, AL-2, ... AL-98 (not as text, which would put
 * AL-10 before AL-2). */
alarmRulesRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const { rows } = await query(`${SELECT_RULE} ${ORDER}`);
    res.json(rows);
  }),
);

alarmRulesRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const { rows } = await query(`${SELECT_RULE} WHERE id = $1`, [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Alarm rule not found." });
    res.json(rows[0]);
  }),
);

/** What Settings > Alarm Configuration can change. Everything else on a rule
 * (condition, severity, delay, message...) comes from the master list. */
const EDITABLE = ["lowLimit", "lowLimitReset", "highLimit", "highLimitReset", "enabled"];
const COLUMN = {
  lowLimit: "low_limit",
  lowLimitReset: "low_limit_reset",
  highLimit: "high_limit",
  highLimitReset: "high_limit_reset",
  enabled: "enabled",
};
const MAX_RULES_PER_SAVE = 200;

/** Merges a patch into the stored rule and checks the result makes sense
 * for that rule's condition. Returns an error message, or null if valid.
 * Also used by scripts/import-alarm-rules.js (with an empty patch), so an
 * imported rule passes exactly the checks a Settings save would. */
export function validate(current, patch) {
  for (const key of Object.keys(patch)) {
    if (key !== "id" && !EDITABLE.includes(key)) return `"${key}" can't be changed here`;
  }
  for (const key of EDITABLE.slice(0, 4)) {
    if (key in patch && patch[key] !== null && !(typeof patch[key] === "number" && Number.isFinite(patch[key]))) {
      return `${key} must be a number or null`;
    }
  }
  if ("enabled" in patch && typeof patch.enabled !== "boolean") return "enabled must be true or false";

  const r = { ...current, ...patch };
  const kind = current.trigger?.kind;
  const direction = kind === "threshold" ? current.trigger.direction : kind === "deviation_below_reference" ? "low" : null;
  const lowSet = r.lowLimit !== null || r.lowLimitReset !== null;
  const highSet = r.highLimit !== null || r.highLimitReset !== null;
  if (direction === null && (lowSet || highSet)) return "this rule's condition doesn't use limits — leave them empty";
  if (direction === "low" && highSet) return "this is a Low rule — High Limit / High Limit Reset must be empty";
  if (direction === "high" && lowSet) return "this is a High rule — Low Limit / Low Limit Reset must be empty";
  if (r.lowLimitReset !== null && r.lowLimit === null) return "Low Limit Reset needs a Low Limit";
  if (r.highLimitReset !== null && r.highLimit === null) return "High Limit Reset needs a High Limit";
  // Hysteresis: a Low alarm clears once the value is back UP at the reset
  // level, a High alarm once it's back DOWN at it.
  if (r.lowLimit !== null && r.lowLimitReset !== null && r.lowLimitReset < r.lowLimit) {
    return `Low Limit Reset (${r.lowLimitReset}) must be at or above the Low Limit (${r.lowLimit})`;
  }
  if (r.highLimit !== null && r.highLimitReset !== null && r.highLimitReset > r.highLimit) {
    return `High Limit Reset (${r.highLimitReset}) must be at or below the High Limit (${r.highLimit})`;
  }
  return null;
}

/**
 * PUT /alarm-rules — save edits from Settings > Alarm Configuration.
 * Body: `{ "rules": [{ "id": "AL-13", "lowLimit": 3, "lowLimitReset": 3.5, "enabled": true }, ...] }`
 * (only the fields being changed are needed). All-or-nothing: any invalid
 * entry rejects the whole save (400, listing every problem). Needs Edit
 * access or higher (403 otherwise). Each changed rule is written to the audit
 * trail. Returns the full, updated rule list. The evaluator uses the new
 * values at the next poll.
 */
alarmRulesRouter.put(
  "/",
  requireLevel("edit", "to change alarm configuration"),
  asyncHandler(async (req, res) => {
    const patches = req.body?.rules;
    if (!Array.isArray(patches) || patches.length === 0 || patches.length > MAX_RULES_PER_SAVE) {
      return res.status(400).json({ error: `Body must be { "rules": [ ... ] } with 1-${MAX_RULES_PER_SAVE} entries.` });
    }
    if (!patches.every((p) => p && typeof p === "object" && typeof p.id === "string")) {
      return res.status(400).json({ error: 'Every entry needs an "id" like "AL-13".' });
    }
    if (new Set(patches.map((p) => p.id)).size !== patches.length) {
      return res.status(400).json({ error: "Each rule may appear only once per save." });
    }

    const { rows: existing } = await query(`${SELECT_RULE} WHERE id = ANY($1)`, [patches.map((p) => p.id)]);
    const byId = new Map(existing.map((r) => [r.id, r]));
    const problems = [];
    for (const patch of patches) {
      const current = byId.get(patch.id);
      const problem = current ? validate(current, patch) : "no such rule";
      if (problem) problems.push(`${patch.id}: ${problem}`);
    }
    if (problems.length) return res.status(400).json({ error: problems.join("; "), problems });

    const editor = req.user.username;
    await withTransaction(async (client) => {
      for (const patch of patches) {
        const keys = EDITABLE.filter((k) => k in patch);
        if (!keys.length) continue;
        const sets = keys.map((k, i) => `${COLUMN[k]} = $${i + 1}`);
        await client.query(
          `UPDATE alarm_rules SET ${sets.join(", ")}, updated_at = now(), updated_by = $${keys.length + 1}
           WHERE id = $${keys.length + 2}`,
          [...keys.map((k) => patch[k]), editor, patch.id],
        );
        // One audit entry per rule, with only the values that really changed.
        const current = byId.get(patch.id);
        const changes = {};
        for (const k of keys) {
          if (patch[k] !== current[k]) changes[k] = { from: current[k], to: patch[k] };
        }
        if (Object.keys(changes).length) {
          await auditRequest(
            req,
            {
              action: "ALARM_RULE_UPDATED",
              module: "Alarm Configuration",
              target: patch.id,
              details: { parameter: current.parameter, location: current.location, changes },
            },
            client,
          );
        }
      }
    });
    console.log(`[rules] ${editor} updated ${patches.map((p) => p.id).join(", ")}`);

    const { rows } = await query(`${SELECT_RULE} ${ORDER}`);
    res.json(rows);
  }),
);
