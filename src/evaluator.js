import { POLL_STATEMENT_TIMEOUT, getFrozenStatuses } from "./db/readingsRepo.js";
import { frozenDurationSeconds } from "./frozenDuration.js";

/*
 * Alarm evaluation (ALARM_TRIGGER_PLAN.md section 6). After every poll, each
 * rule in alarm_rules is judged against the new values using the rule's own
 * stored fields — limits and reset levels, Delay/Debounce, Trigger/Condition
 * (structured as trigger_json), Severity, Message, Auto Reset — so edits made
 * in Settings take effect at the next poll.
 *
 * Per rule, a small state machine kept in alarm_rule_state:
 *
 *   normal --condition true--> pending (since T) --still true after the rule's
 *   delay--> active (an alarm row is raised) --clear condition met and Auto
 *   Reset = yes--> normal (alarm row cleared)
 *
 *   pending --condition false before the delay ran out--> normal (no alarm)
 *
 * "Unknown" (the data needed isn't in this poll — e.g. the poll failed, or a
 * sensor isn't reported) changes nothing: a pending rule keeps its start
 * time, an active alarm stays active.
 *
 * The pure parts (assessRule, decideRule, effectiveDelaySeconds) take plain
 * objects and are unit-tested in test/evaluator.test.js; evaluateAlarms() does
 * the database work.
 */

/** ctx.frozen key: one parameter can be watched over more than one window. */
export const frozenKey = (parameterId, seconds) => `${seconds}:${parameterId}`;

const anyRunning = (ids, readings) => ids.some((id) => readings.get(id) === 1);
const allKnown = (ids, readings) => ids.every((id) => readings.has(id));

/**
 * Judges one rule against this poll. Returns one of:
 * - `{ kind: "na" }` — the rule can't be evaluated as configured (no limit,
 *   no such signal in the API...). Treated like a disabled rule.
 * - `{ kind: "unknown" }` — the data it needs isn't available this time.
 * - `{ kind: "known", breach, cleared, value }` — `breach` = the alarm
 *   condition holds now; `cleared` = an active alarm's clear condition holds
 *   now (the reset level for limits — hysteresis); `value` = the reading to
 *   record on the alarm (null if there's no single value).
 *
 * @param {object} rule  alarm_rules row: { trigger, lowLimit, lowLimitReset, highLimit, highLimitReset, ... }
 * @param {{ readings: Map<string, number>, previous: Map<string, number>, pollOk: boolean,
 *           frozen: Map<string, { covered: boolean, frozen: boolean }> }} ctx  frozen is keyed by
 *           frozenKey(parameterId, window seconds)
 */
export function assessRule(rule, ctx) {
  const t = rule.trigger;
  if (!t || !t.kind) return { kind: "na" };
  const { readings } = ctx;
  const value = t.parameterId ? readings.get(t.parameterId) : undefined;
  const known = (breach, cleared, v = value ?? null) => ({ kind: "known", breach, cleared, value: v });
  const unknown = { kind: "unknown" };

  switch (t.kind) {
    case "threshold": {
      if (!t.parameterId) return { kind: "na" };
      if (t.interlock?.kind === "unmapped_signal") return { kind: "na" }; // e.g. "valve open" — not in the API
      const limit = t.direction === "low" ? rule.lowLimit : rule.highLimit;
      if (limit == null) return { kind: "na" };
      if (value === undefined) return unknown;
      if (t.interlock?.kind === "any_running") {
        const ids = t.interlock.parameterIds;
        if (!anyRunning(ids, readings)) {
          // Pump(s) stopped: the condition doesn't apply. If we can't even see
          // the pump statuses, we don't know.
          return allKnown(ids, readings) ? known(false, true) : unknown;
        }
      }
      if (t.direction === "low") {
        const reset = rule.lowLimitReset ?? limit;
        return known(value < limit, value >= reset);
      }
      const reset = rule.highLimitReset ?? limit;
      return known(value > limit, value <= reset);
    }
    case "deviation_below_reference": {
      const ref = readings.get(t.referenceParameterId);
      if (value === undefined || ref === undefined) return unknown;
      const breach = value < ref - t.amount;
      return known(breach, !breach);
    }
    case "status_off": {
      if (value === undefined) return unknown;
      return known(value === 0, value !== 0);
    }
    case "run_to_off": {
      if (value === undefined) return unknown;
      const before = ctx.previous.get(t.parameterId);
      return known(before === 1 && value === 0, value === 1);
    }
    case "no_flow_while_running": {
      const ids = t.runningParameterIds;
      if (value === undefined || !allKnown(ids, readings)) return unknown;
      const breach = anyRunning(ids, readings) && value <= 0;
      return known(breach, !breach);
    }
    case "frozen_value": {
      const seconds = frozenDurationSeconds(rule);
      if (!t.parameterId || seconds === null) return { kind: "na" };
      const f = ctx.frozen.get(frozenKey(t.parameterId, seconds));
      if (!f || !f.covered || value === undefined) return unknown; // not enough history to judge
      return known(f.frozen, !f.frozen);
    }
    case "no_data":
      return known(!ctx.pollOk, ctx.pollOk, null);
    default:
      return { kind: "na" };
  }
}

/**
 * How long (seconds) the condition must hold before the alarm is raised: the
 * rule's Delay/Debounce. For "Constant Data for N hours" rules the N hours of
 * identical readings already IS the persistence check, so the delay is not
 * added on top a second time (the sheet gave both as "6 hours"; now 24).
 */
export function effectiveDelaySeconds(rule) {
  const delay = Math.max(0, rule.delaySeconds ?? 0);
  if (rule.trigger?.kind === "frozen_value") {
    return Math.max(0, delay - (frozenDurationSeconds(rule) ?? 0));
  }
  return delay;
}

/**
 * The state transition for one rule.
 * @param {object} rule  needs enabled, autoReset, delaySeconds, trigger
 * @param {{ state: string, pendingSince: Date|null }} current  from alarm_rule_state
 * @param {ReturnType<typeof assessRule>} assessment
 * @param {Date} now
 * @returns {{ state: "normal"|"pending"|"active", pendingSince: Date|null,
 *   action: "none"|"raise"|"clear", conditionSince?: Date, clearReason?: string }}
 */
export function decideRule(rule, current, assessment, now) {
  const state = ["normal", "pending", "active"].includes(current.state) ? current.state : "normal";
  const stay = { state, pendingSince: current.pendingSince ?? null, action: "none" };
  const toNormal = { state: "normal", pendingSince: null, action: "none" };

  // Disabled, or no longer evaluable as configured: stand down, clearing any
  // active alarm so it can't stay active forever.
  if (!rule.enabled || assessment.kind === "na") {
    if (state === "active") {
      return { ...toNormal, action: "clear", clearReason: rule.enabled ? "rule_changed" : "rule_disabled" };
    }
    return toNormal;
  }
  if (assessment.kind === "unknown") return stay;

  const { breach, cleared } = assessment;
  if (state === "active") {
    // Auto Reset = no: stays active until an operator clears it (later phase).
    return cleared && rule.autoReset ? { ...toNormal, action: "clear", clearReason: "reset" } : stay;
  }
  if (!breach) return toNormal;

  const since = state === "pending" && current.pendingSince ? new Date(current.pendingSince) : now;
  if (now.getTime() - since.getTime() >= effectiveDelaySeconds(rule) * 1000) {
    return { state: "active", pendingSince: since, action: "raise", conditionSince: since };
  }
  return { state: "pending", pendingSince: since, action: "none" };
}

/** Shared by every instance; see migrate.js for the other one. */
const EVALUATION_LOCK_KEY = 72_810_002;

const SELECT_RULES = `
  SELECT id, enabled, parameter_id AS "parameterId", low_limit AS "lowLimit", low_limit_reset AS "lowLimitReset",
         high_limit AS "highLimit", high_limit_reset AS "highLimitReset", severity, message,
         delay_seconds AS "delaySeconds", auto_reset AS "autoReset", trigger_text AS "triggerText",
         trigger_json AS trigger
  FROM alarm_rules`;

/**
 * Evaluates every rule after a poll and applies the results, in one
 * transaction under an advisory lock (one evaluation at a time across all
 * instances). Called after every poll — failed ones too, with `pollOk:
 * false` and no readings, so "Communication Failure" (no_data) can be judged
 * while every other rule sees "unknown" and holds its state.
 *
 * @param {import("pg").Pool} db
 * @param {{ readings: Map<string, number>, previous?: Map<string, number>, pollOk?: boolean }} input
 * @param {Date} now
 */
export async function evaluateAlarms(db, input, now = new Date()) {
  const ctx = {
    readings: input.readings,
    previous: input.previous ?? new Map(),
    pollOk: input.pollOk ?? true,
    frozen: new Map(),
  };
  const client = await db.connect();
  const raised = [];
  const cleared = [];
  try {
    await client.query("BEGIN");
    // A stuck lock or query fails this evaluation instead of hanging the poll.
    await client.query(`SET LOCAL statement_timeout = '${POLL_STATEMENT_TIMEOUT}'`);
    // A second evaluation waits here, then sees the first one's committed state.
    await client.query("SELECT pg_advisory_xact_lock($1)", [EVALUATION_LOCK_KEY]);

    const { rows: rules } = await client.query(SELECT_RULES);
    const { rows: states } = await client.query(
      `SELECT rule_id, state, pending_since AS "pendingSince", active_alarm_id AS "activeAlarmId" FROM alarm_rule_state`,
    );
    const stateByRule = new Map(states.map((s) => [s.rule_id, s]));

    // "Constant Data" history for every enabled frozen_value rule — one query
    // per distinct window length (from each rule's condition text).
    if (ctx.pollOk) {
      const byWindow = new Map();
      for (const r of rules) {
        const w = r.enabled && r.trigger?.kind === "frozen_value" && r.trigger.parameterId ? frozenDurationSeconds(r) : null;
        if (w !== null) byWindow.set(w, [...(byWindow.get(w) ?? []), r.trigger.parameterId]);
      }
      for (const [windowSeconds, ids] of byWindow) {
        for (const [id, status] of await getFrozenStatuses(ids, windowSeconds, now, client)) {
          ctx.frozen.set(frozenKey(id, windowSeconds), status);
        }
      }
    }

    for (const rule of rules) {
      const stored = stateByRule.get(rule.id);
      const current = { state: stored?.state ?? "normal", pendingSince: stored?.pendingSince ?? null };
      const assessment = assessRule(rule, ctx);
      const next = decideRule(rule, current, assessment, now);
      let activeAlarmId = stored?.activeAlarmId ?? null;

      if (next.action === "raise") {
        const direction = rule.trigger.kind === "threshold" ? rule.trigger.direction : rule.trigger.kind;
        const { rows } = await client.query(
          `INSERT INTO alarms (rule_id, parameter_id, direction, value_at_raise, raised_at, condition_since, severity, message)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (rule_id) WHERE cleared_at IS NULL DO NOTHING
           RETURNING id`,
          [rule.id, rule.trigger.parameterId ?? null, direction, assessment.value, now, next.conditionSince, rule.severity, rule.message],
        );
        if (rows[0]) {
          activeAlarmId = rows[0].id;
          raised.push({ ruleId: rule.id, alarmId: activeAlarmId, severity: rule.severity, message: rule.message, value: assessment.value });
        } else {
          // Already an active alarm for this rule (state was out of step) — adopt it, never duplicate.
          activeAlarmId = (
            await client.query("SELECT id FROM alarms WHERE rule_id = $1 AND cleared_at IS NULL", [rule.id])
          ).rows[0].id;
        }
      } else if (next.action === "clear") {
        const { rows } = await client.query(
          `UPDATE alarms SET cleared_at = $1, cleared_reason = $2
           WHERE rule_id = $3 AND cleared_at IS NULL RETURNING id`,
          [now, next.clearReason, rule.id],
        );
        for (const r of rows) cleared.push({ ruleId: rule.id, alarmId: r.id, reason: next.clearReason });
        activeAlarmId = null;
      }
      if (next.state !== "active") activeAlarmId = null;

      const changed =
        !stored ||
        stored.state !== next.state ||
        (stored.pendingSince?.getTime?.() ?? null) !== (next.pendingSince?.getTime?.() ?? null) ||
        (stored.activeAlarmId ?? null) !== activeAlarmId;
      if (changed) {
        await client.query(
          `INSERT INTO alarm_rule_state (rule_id, state, pending_since, active_alarm_id)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (rule_id) DO UPDATE SET
             state = EXCLUDED.state, pending_since = EXCLUDED.pending_since, active_alarm_id = EXCLUDED.active_alarm_id`,
          [rule.id, next.state, next.pendingSince, activeAlarmId],
        );
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { raised, cleared };
}
