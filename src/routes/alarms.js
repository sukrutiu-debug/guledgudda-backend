import { Router } from "express";
import bcrypt from "bcryptjs";
import { query, withTransaction } from "../db/connection.js";
import { asyncHandler } from "./asyncHandler.js";
import { requireLevel } from "../auth/middleware.js";
import { MAX_PASSWORD_LENGTH } from "../auth/userRules.js";
import { auditRequest } from "../audit.js";

export const alarmsRouter = Router();

// camelCase aliases are quoted: PostgreSQL lowercases unquoted identifiers.
//
// severity / message are what the rule said when the alarm was raised (stored
// on the alarm, so later rule edits don't rewrite it); older alarms without
// them fall back to the rule's current values. currentValue = the monitored
// parameter's latest stored reading (null if the alarm has no single
// parameter, e.g. AL-1 Communication Failure).
const SELECT_ALARM = `
  SELECT
    a.id, a.rule_id AS "ruleId", a.parameter_id AS "parameterId", a.direction,
    a.value_at_raise AS "valueAtRaise", a.raised_at AS "raisedAt", a.cleared_at AS "clearedAt",
    a.condition_since AS "conditionSince", a.cleared_reason AS "clearedReason",
    a.acknowledged_by AS "acknowledgedBy", a.acknowledged_at AS "acknowledgedAt", a.comment,
    COALESCE(a.severity, r.severity) AS severity, COALESCE(a.message, r.message) AS message,
    r.id AS code, r.category, r.parameter, r.location, r.type, r.unit,
    -- Current value only while it is good: a stale site's frozen number is not shown.
    CASE WHEN l.quality = 'good' THEN l.value END AS "currentValue",
    CASE WHEN l.quality = 'good' THEN l.recorded_at END AS "currentValueAt"
  FROM alarms a
  JOIN alarm_rules r ON r.id = a.rule_id
  LEFT JOIN latest_readings l ON l.parameter_id = a.parameter_id
`;

/** Active = not yet cleared by the value recovering past its reset limit.
 * Note this is independent of operator acknowledgment — see
 * ALARM_BACKEND_PLAN.md Open Question 3: an alarm can be both "active" (not
 * cleared) and "acknowledged" (an operator has seen it) at the same time. */
alarmsRouter.get(
  "/active",
  asyncHandler(async (req, res) => {
    const { rows } = await query(`${SELECT_ALARM} WHERE a.cleared_at IS NULL ORDER BY a.raised_at DESC`);
    res.json(rows);
  }),
);

alarmsRouter.get(
  "/history",
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `${SELECT_ALARM} WHERE a.cleared_at IS NOT NULL ORDER BY a.cleared_at DESC LIMIT 500`,
    );
    res.json(rows);
  }),
);

/** Alarms an operator has acknowledged — independent of whether the condition
 * has cleared yet (see the /active comment above). This is what the
 * frontend's "Acknowledgment History" section actually means, distinct from
 * /history (cleared-by-recovery, regardless of acknowledgment). */
alarmsRouter.get(
  "/acknowledged",
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `${SELECT_ALARM} WHERE a.acknowledged_at IS NOT NULL ORDER BY a.acknowledged_at DESC LIMIT 500`,
    );
    res.json(rows);
  }),
);

const MAX_COMMENT_LENGTH = 500;
const MAX_IDS_PER_ACK = 200;

/**
 * Shared by both acknowledge routes. The acknowledger is ALWAYS the logged-in
 * user (from the token, re-checked by requireAuth) — never a name sent by the
 * browser — and they must re-enter their password, which is verified here
 * (an e-signature-style confirmation). Wrong password = 403, not 401 (401
 * would log them out).
 *
 * All or nothing: one transaction marks every selected alarm acknowledged
 * (who, when, comment) and writes an audit entry for each; if any selected
 * alarm doesn't exist, nothing is written. Alarms already acknowledged are
 * skipped (never acknowledged twice) and reported back.
 * Returns { acknowledged, alreadyAcknowledged, notFound } (alarm ids), or
 * { status, error } when the request is rejected.
 */
async function acknowledge(req, ids) {
  const { password, comment } = req.body ?? {};
  if (typeof password !== "string" || !password) {
    return { status: 400, error: "Enter your password to acknowledge." };
  }
  if (comment !== undefined && comment !== null && typeof comment !== "string") {
    return { status: 400, error: '"comment" must be a string.' };
  }
  if (typeof comment === "string" && comment.length > MAX_COMMENT_LENGTH) {
    return { status: 400, error: `"comment" must be at most ${MAX_COMMENT_LENGTH} characters.` };
  }
  const { rows: me } = await query("SELECT password_hash FROM users WHERE id = $1", [req.user.id]);
  if (password.length > MAX_PASSWORD_LENGTH || !me[0] || !(await bcrypt.compare(password, me[0].password_hash))) {
    return { status: 403, error: "Password is incorrect." };
  }
  const note = typeof comment === "string" && comment.trim() ? comment.trim() : null;

  const result = await withTransaction(async (client) => {
    const { rows: found } = await client.query(
      `SELECT a.id, a.rule_id, a.acknowledged_at, r.parameter
       FROM alarms a JOIN alarm_rules r ON r.id = a.rule_id
       WHERE a.id = ANY($1) FOR UPDATE OF a`,
      [ids],
    );
    const byId = new Map(found.map((a) => [a.id, a]));
    const out = { acknowledged: [], alreadyAcknowledged: [], notFound: [] };
    for (const id of ids) {
      const alarm = byId.get(id);
      if (!alarm) out.notFound.push(id);
      else if (alarm.acknowledged_at) out.alreadyAcknowledged.push(id);
      else out.acknowledged.push(id);
    }
    // All or nothing: a missing alarm rejects the whole request (nothing written).
    if (out.notFound.length) return out;
    if (out.acknowledged.length) {
      await client.query(
        `UPDATE alarms SET acknowledged_by = $1, acknowledged_by_user_id = $2, acknowledged_at = now(), comment = $3
         WHERE id = ANY($4)`,
        [req.user.name, req.user.id, note, out.acknowledged],
      );
      for (const id of out.acknowledged) {
        const alarm = byId.get(id);
        await auditRequest(
          req,
          {
            action: "ALARM_ACKNOWLEDGED",
            module: "Alarms",
            target: `${alarm.rule_id} (alarm ${id})`,
            details: { alarmId: id, ruleId: alarm.rule_id, parameter: alarm.parameter, comment: note },
          },
          client,
        );
      }
    }
    return out;
  });
  return result;
}

/** POST /alarms/acknowledge — body { ids: [..], password, comment? }. */
alarmsRouter.post(
  "/acknowledge",
  requireLevel("acknowledge", "to acknowledge alarms"),
  asyncHandler(async (req, res) => {
    const ids = req.body?.ids;
    if (
      !Array.isArray(ids) || ids.length === 0 || ids.length > MAX_IDS_PER_ACK ||
      !ids.every((id) => Number.isSafeInteger(id) && id > 0)
    ) {
      return res.status(400).json({ error: `"ids" must be 1-${MAX_IDS_PER_ACK} positive integer alarm ids.` });
    }
    const result = await acknowledge(req, [...new Set(ids)]);
    if (result.error) return res.status(result.status).json({ error: result.error });
    if (result.notFound.length) {
      const n = result.notFound.length;
      return res.status(404).json({
        error: `${n} of the selected alarms no longer exist${n === 1 ? "s" : ""}. Nothing was acknowledged — refresh the page and try again.`,
        ...result,
        acknowledged: [],
      });
    }
    res.json({ ok: true, ...result });
  }),
);

/** POST /alarms/:id/acknowledge — body { password, comment? }. */
alarmsRouter.post(
  "/:id/acknowledge",
  requireLevel("acknowledge", "to acknowledge alarms"),
  asyncHandler(async (req, res) => {
    if (!/^[1-9]\d{0,15}$/.test(req.params.id)) {
      return res.status(400).json({ error: "Alarm id must be a positive integer." });
    }
    const result = await acknowledge(req, [Number(req.params.id)]);
    if (result.error) return res.status(result.status).json({ error: result.error });
    if (result.notFound.length) return res.status(404).json({ error: "Alarm not found." });
    if (result.alreadyAcknowledged.length) {
      return res.status(409).json({ error: "This alarm has already been acknowledged." });
    }
    res.json({ ok: true });
  }),
);
