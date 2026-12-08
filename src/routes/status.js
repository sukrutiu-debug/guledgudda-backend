import { Router } from "express";
import { config } from "../config.js";
import { query } from "../db/connection.js";
import { SITES } from "../plantMapping.js";
import { allApiValues, mappedSiteEntries } from "../flattenReading.js";
import { getSiteStatus } from "../db/readingsRepo.js";
import { asyncHandler } from "./asyncHandler.js";

/** Mounted behind requireAuth. */
export const statusRouter = Router();

const MINUTE_MS = 60_000;

/**
 * When the plant's newest data was produced, on THIS server's clock.
 *
 * Preferred: `fetchedAt` (our clock) minus the smallest site `secondsAgo`
 * (worked out by the plant server against its own clock). Both halves are
 * measured on one clock each, so a difference between the two machines'
 * clocks can't make fresh data look old (or old data fresh).
 * Fallback, when no site sends `secondsAgo`: the newest `lastUpdateUtc`.
 * null if neither is usable.
 */
export function latestSiteUpdate(snapshot, fetchedAt = null) {
  // Guledgudda's own sites only — another site sharing the endpoint must not
  // make the Data Logger look connected.
  const sites = mappedSiteEntries(snapshot);
  const ages = sites
    .map((s) => s?.secondsAgo)
    .filter((a) => typeof a === "number" && Number.isFinite(a) && a >= 0);
  if (fetchedAt && ages.length) return new Date(new Date(fetchedAt).getTime() - Math.min(...ages) * 1000);
  const times = sites
    .map((s) => (typeof s?.lastUpdateUtc === "string" ? new Date(s.lastUpdateUtc) : null))
    .filter((d) => d && !Number.isNaN(d.getTime()));
  return times.length ? new Date(Math.max(...times.map((d) => d.getTime()))) : null;
}

/**
 * Every parameter value in a plant API response is 0? Looks at every numeric
 * `value` of every GULEDGUDDA site in the raw response (allApiValues — other
 * sites sharing the endpoint are ignored), whatever its quality. Missing, null or
 * non-numeric values are skipped: they count neither as zero nor as
 * non-zero. A response with no numeric value at all also counts as all-zero
 * (nothing usable arrived).
 */
export function allValuesZero(snapshot) {
  return allApiValues(snapshot).every((v) => v === 0);
}

/**
 * Communication (top bar): Normal / Fault from the backend's latest COMPLETED
 * request to the plant API. Fault only when
 * - there's no completed request yet (no response),
 * - that request failed: network error, timeout, non-200 or an error
 *   response (plantApi.js marks all of those not-ok), or
 * - it succeeded but every parameter value is 0 (allValuesZero).
 * The plant's own data timestamp plays no part, and a single zero or missing
 * value doesn't cause Fault.
 */
export function communicationStatus(lastCompleted) {
  if (!lastCompleted) {
    return { status: "fault", reason: "No response from the plant API yet." };
  }
  if (!lastCompleted.ok) {
    return {
      status: "fault",
      reason: `The latest request to the plant API failed: ${lastCompleted.error ?? "no response"}`,
    };
  }
  if (allValuesZero(lastCompleted.snapshot)) {
    return { status: "fault", reason: "The plant API answered, but every parameter value is 0." };
  }
  return { status: "normal", reason: "Receiving data from the plant." };
}

/**
 * Data Logger (footer) — unchanged from before: Normal / Fault from how old
 * the plant's own data timestamp is. Both times are cut to the whole minute
 * first; IST is a whole number of minutes from UTC, so the comparison is
 * between exact instants, never UTC text against local text.
 */
export function dataLoggerStatus(deviceTime, now, toleranceMinutes) {
  if (!deviceTime) {
    return { status: "fault", reason: "No data timestamp from the plant yet.", ageMinutes: null };
  }
  const ageMinutes = Math.floor(now.getTime() / MINUTE_MS) - Math.floor(deviceTime.getTime() / MINUTE_MS);
  if (ageMinutes > toleranceMinutes) {
    return {
      status: "fault",
      reason: `No new data from the plant for ${ageMinutes} minutes (limit ${toleranceMinutes}).`,
      ageMinutes,
    };
  }
  if (ageMinutes < -toleranceMinutes) {
    return {
      status: "fault",
      reason: `The plant's clock is ${-ageMinutes} minutes ahead of the server — its timestamps can't be trusted.`,
      ageMinutes,
    };
  }
  return { status: "normal", reason: "Receiving data from the plant.", ageMinutes };
}

/**
 * GET /status/communication
 * - status / reason: the top bar's Communication box (communicationStatus).
 *   A poll still in progress (its row is claimed with attempts = 0 until it
 *   finishes) is skipped, so a running poll never shows as a failure.
 * - dataLogger: the footer's Data Logger indicator (dataLoggerStatus,
 *   timestamp-based, as before).
 * - lastAttempt: the very latest api_responses row (the footer's
 *   "Communication: Online/Offline" reads its `ok`, as before).
 * Times are UTC ISO strings; the frontend shows them in IST.
 */
statusRouter.get(
  "/communication",
  asyncHandler(async (req, res) => {
    const { rows: completedRows } = await query(
      `SELECT fetched_at, ok, error, raw_json FROM api_responses
       WHERE attempts > 0 ORDER BY fetched_at DESC LIMIT 1`,
    );
    const { rows: okRows } = await query(
      "SELECT fetched_at, raw_json FROM api_responses WHERE ok ORDER BY fetched_at DESC LIMIT 1",
    );
    const { rows: lastRows } = await query(
      "SELECT fetched_at, ok, error FROM api_responses ORDER BY fetched_at DESC LIMIT 1",
    );
    const now = new Date();
    const completed = completedRows[0];
    const result = communicationStatus(
      completed ? { ok: completed.ok, error: completed.error, snapshot: completed.raw_json } : null,
    );
    const latestOk = okRows[0];
    const deviceTime = latestOk ? latestSiteUpdate(latestOk.raw_json, latestOk.fetched_at) : null;
    // Each site's quality from the latest poll (site_status): a modem that is
    // offline (or data that stopped updating) shows as that site's own status,
    // separate from Communication.
    const stored = await getSiteStatus();
    const sites = Object.fromEntries(
      Object.entries(SITES).map(([id, meta]) => {
        const st = stored[id];
        const recent = st && now.getTime() - new Date(st.checkedAt).getTime() <= config.communicationTimeoutMinutes * MINUTE_MS;
        return [id, {
          label: meta.label,
          quality: recent ? st.quality : "no_data",
          apiStatus: st?.apiStatus ?? null,
          lastUpdateUtc: st?.lastUpdateUtc?.toISOString() ?? null,
          ageSeconds: st?.ageSeconds ?? null,
          staleLimitSeconds: st?.staleLimitSeconds ?? null,
        }];
      }),
    );
    const logger = dataLoggerStatus(deviceTime, now, config.communicationTimeoutMinutes);
    const last = lastRows[0];
    res.json({
      ...result,
      deviceTime: deviceTime?.toISOString() ?? null,
      checkedAt: now.toISOString(),
      lastCompletedAt: completed?.fetched_at?.toISOString() ?? null,
      lastSuccessfulPollAt: latestOk?.fetched_at?.toISOString() ?? null,
      lastAttempt: last ? { at: last.fetched_at.toISOString(), ok: last.ok, error: last.error } : null,
      dataLogger: { ...logger, toleranceMinutes: config.communicationTimeoutMinutes },
      /** Each Guledgudda site's quality (good / stale / offline / no_data)
       * and own last update — shown next to Communication (e.g. "Pump House:
       * Offline"); it doesn't change `status`. */
      sites,
    });
  }),
);
