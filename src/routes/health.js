import { Router } from "express";
import { config } from "../config.js";
import { query } from "../db/connection.js";
import { asyncHandler } from "./asyncHandler.js";
import { communicationStatus } from "./status.js";

export const healthRouter = Router();

/** Public liveness + freshness check (no auth): counts and statuses only, no
 * readings. `lastPolledAt` = last successful poll; `lastAttempt` = last poll
 * of any outcome, so a failing plant API is visible here too;
 * `communication` = the top bar Communication rule (status + reason). */
healthRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const { rows } = await query(`
      SELECT
        (SELECT COUNT(*) FROM readings_raw)                    AS "readingCount",
        (SELECT MAX(recorded_at) FROM latest_readings)         AS "lastPolledAt",
        (SELECT COUNT(*) FROM alarms WHERE cleared_at IS NULL) AS "activeAlarmCount"`);
    const last = await query(
      "SELECT fetched_at AS at, ok, attempts, error FROM api_responses ORDER BY fetched_at DESC LIMIT 1",
    );
    const completed = await query(
      "SELECT ok, error, raw_json FROM api_responses WHERE attempts > 0 ORDER BY fetched_at DESC LIMIT 1",
    );
    const c = completed.rows[0];
    res.json({
      ok: true,
      ...rows[0],
      communication: communicationStatus(c ? { ok: c.ok, error: c.error, snapshot: c.raw_json } : null),
      lastAttempt: last.rows[0] ?? null,
      scheduler: { mode: config.schedulerMode, intervalMinutes: config.pollIntervalMs / 60_000 },
    });
  }),
);
