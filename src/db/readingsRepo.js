import { query, withTransaction } from "./connection.js";
import { config } from "../config.js";

/** Time limit for each statement of a poll's database work (storing readings,
 * alarm evaluation). Normally milliseconds; this only stops a stuck query or
 * lock wait from holding up polling. */
export const POLL_STATEMENT_TIMEOUT = "45s";

/**
 * Claims a poll slot by inserting its api_responses row up front, marked
 * "not completed" until storePoll() fills it in. Returns the row id, or null
 * if the slot is already taken (another instance / trigger polled it) — the
 * UNIQUE index on slot_start makes this atomic across processes.
 */
export async function claimSlot(slotStart, now = new Date()) {
  const { rows } = await query(
    `INSERT INTO api_responses (fetched_at, slot_start, ok, attempts, error)
     VALUES ($1, $2, false, 0, 'Poll claimed but not completed (the process stopped mid-poll).')
     ON CONFLICT (slot_start) DO NOTHING
     RETURNING id`,
    [now, slotStart],
  );
  return rows[0]?.id ?? null;
}

/**
 * Stores one poll: its api_responses row and — for a successful poll — every
 * flattened reading in readings_raw (history) and latest_readings (current
 * value per parameter), all in ONE transaction, so the response and its
 * readings can never disagree (both written, or neither).
 *
 * With `apiResponseId` (a row from claimSlot) that row is completed in
 * place; without it a new row is inserted.
 *
 * @param {ReturnType<typeof import("../plantApi.js").fetchPlantSnapshot> extends Promise<infer R> ? R : never} fetchResult
 * Every reading carries a quality (good / stale / offline / no_data, see
 * flattenReading.js); all are stored, but `readingsByParam` — what the alarm
 * evaluator sees — holds only GOOD values. latest_readings keeps the latest
 * reading of any quality plus the last good value and its time. `sites`
 * (siteStatuses() of this response) is saved in site_status.
 *
 * @param {{ parameterId: string, value: number|null, unit: string|null, quality?: string }[]} readings  empty for a failed poll
 * @param {Date} fetchedAt  when the attempt that produced `fetchResult` started
 * @param {{ apiResponseId?: number, attempts?: number, sites?: Record<string, object> }} [options]
 * @returns {Promise<{ apiResponseId: number, readingsByParam: Map<string, number> }>}
 */
export async function storePoll(fetchResult, readings, fetchedAt, { apiResponseId: claimedId, attempts = 1, sites = null } = {}) {
  return withTransaction(async (client) => {
    // A stuck lock or query fails this poll instead of hanging it forever.
    await client.query(`SET LOCAL statement_timeout = '${POLL_STATEMENT_TIMEOUT}'`);
    const values = [
      fetchedAt,
      fetchResult.ok,
      fetchResult.httpStatus,
      fetchResult.durationMs,
      fetchResult.error,
      fetchResult.rawJsonText,
      fetchResult.rawText,
      attempts,
    ];
    const { rows } = claimedId
      ? await client.query(
          `UPDATE api_responses SET fetched_at = $1, ok = $2, http_status = $3, duration_ms = $4,
             error = $5, raw_json = $6::json, raw_body = $7, attempts = $8
           WHERE id = $9 RETURNING id`,
          [...values, claimedId],
        )
      : await client.query(
          `INSERT INTO api_responses (fetched_at, ok, http_status, duration_ms, error, raw_json, raw_body, attempts)
           VALUES ($1, $2, $3, $4, $5, $6::json, $7, $8)
           RETURNING id`,
          values,
        );
    if (!rows[0]) throw new Error(`api_responses row ${claimedId} not found`);
    const apiResponseId = rows[0].id;

    const readingsByParam = new Map();
    if (readings.length) {
      // One multi-row statement per table instead of a round trip per reading.
      const ids = readings.map((r) => r.parameterId);
      const values = readings.map((r) => r.value);
      const units = readings.map((r) => r.unit);
      const qualities = readings.map((r) => r.quality ?? "good");
      await client.query(
        `INSERT INTO readings_raw (api_response_id, parameter_id, value, unit, quality, recorded_at)
         SELECT $1, p, v, u, q, $6
         FROM unnest($2::text[], $3::float8[], $4::text[], $5::text[]) AS t(p, v, u, q)`,
        [apiResponseId, ids, values, units, qualities, fetchedAt],
      );
      await client.query(
        `INSERT INTO latest_readings
           (parameter_id, value, unit, quality, recorded_at, api_response_id, last_good_value, last_good_at)
         SELECT p, v, u, q, $5, $6,
                CASE WHEN q = 'good' THEN v END,
                CASE WHEN q = 'good' THEN $5::timestamptz END
         FROM unnest($1::text[], $2::float8[], $3::text[], $4::text[]) AS t(p, v, u, q)
         ON CONFLICT (parameter_id) DO UPDATE SET
           value = EXCLUDED.value, unit = EXCLUDED.unit, quality = EXCLUDED.quality,
           recorded_at = EXCLUDED.recorded_at, api_response_id = EXCLUDED.api_response_id,
           last_good_value = CASE WHEN EXCLUDED.quality = 'good' THEN EXCLUDED.value ELSE latest_readings.last_good_value END,
           last_good_at = CASE WHEN EXCLUDED.quality = 'good' THEN EXCLUDED.recorded_at ELSE latest_readings.last_good_at END`,
        [ids, values, units, qualities, fetchedAt, apiResponseId],
      );
      for (const r of readings) {
        if ((r.quality ?? "good") === "good" && r.value !== null) readingsByParam.set(r.parameterId, r.value);
      }
    }
    if (sites) {
      for (const [siteId, st] of Object.entries(sites)) {
        await client.query(
          `INSERT INTO site_status (site_id, quality, api_status, last_update_utc, last_update_changed_at,
                                    age_seconds, stale_limit_seconds, checked_at, last_good_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $2 = 'good' THEN $8::timestamptz END)
           ON CONFLICT (site_id) DO UPDATE SET
             quality = EXCLUDED.quality, api_status = EXCLUDED.api_status,
             last_update_utc = EXCLUDED.last_update_utc, last_update_changed_at = EXCLUDED.last_update_changed_at,
             age_seconds = EXCLUDED.age_seconds, stale_limit_seconds = EXCLUDED.stale_limit_seconds,
             checked_at = EXCLUDED.checked_at,
             last_good_at = CASE WHEN EXCLUDED.quality = 'good' THEN EXCLUDED.checked_at ELSE site_status.last_good_at END`,
          [siteId, st.quality, st.apiStatus, st.lastUpdateUtc, st.lastUpdateChangedAt,
           st.ageSeconds === null ? null : Math.round(st.ageSeconds), st.staleLimitSeconds, fetchedAt],
        );
      }
    }
    return { apiResponseId, readingsByParam };
  });
}

/** latest_readings: the latest reading of every parameter (any quality),
 * with its last good value and when that was stored. */
export async function getLatestReadings() {
  const { rows } = await query(
    `SELECT parameter_id AS "parameterId", value, unit, quality, recorded_at AS "recordedAt",
            last_good_value AS "lastGoodValue", last_good_at AS "lastGoodAt"
     FROM latest_readings`,
  );
  return rows;
}

/** Every site's state as of the latest successful poll (site_status), keyed
 * by site id: { quality, apiStatus, lastUpdateUtc, lastUpdateChangedAt,
 * ageSeconds, staleLimitSeconds, checkedAt, lastGoodAt }. */
export async function getSiteStatus(db = { query }) {
  const { rows } = await db.query(
    `SELECT site_id, quality, api_status AS "apiStatus", last_update_utc AS "lastUpdateUtc",
            last_update_changed_at AS "lastUpdateChangedAt", age_seconds AS "ageSeconds",
            stale_limit_seconds AS "staleLimitSeconds", checked_at AS "checkedAt", last_good_at AS "lastGoodAt"
     FROM site_status`,
  );
  return Object.fromEntries(rows.map(({ site_id, ...r }) => [site_id, r]));
}

/** The latest successful plant API response (time + parsed JSON), or null. */
export async function getLatestOkResponse() {
  const { rows } = await query(
    `SELECT fetched_at AS "fetchedAt", raw_json AS "rawJson" FROM api_responses
     WHERE ok ORDER BY fetched_at DESC LIMIT 1`,
  );
  return rows[0] ?? null;
}

export async function getReadingHistory(parameterId, fromIso, toIso) {
  const { rows } = await query(
    // Good readings only: stale / offline / no-data samples are gaps.
    `SELECT value, recorded_at AS "recordedAt" FROM readings_raw
     WHERE parameter_id = $1 AND recorded_at >= $2 AND recorded_at <= $3 AND quality = 'good'
     ORDER BY recorded_at ASC`,
    [parameterId, fromIso, toIso],
  );
  return rows;
}

/** Readings may land up to this long after a window edge (poll interval +
 * slack) and still count as covering it. */
const FROZEN_COVERAGE_SLACK_MS = 15 * 60_000;
/** Share of the window's expected polls that must hold a valid reading for
 * the window to count — e.g. 24 h at one poll a minute: at least 1,152 of
 * 1,440. Less than that (the server was down, the plant didn't answer) and we
 * don't know: the rule holds its state instead of raising or clearing. */
export const FROZEN_MIN_COVERAGE = 0.8;

/**
 * Judges one parameter's window from its aggregated valid readings (pure, so
 * it's unit-tested). `covered` = enough readings, reaching back to the start
 * of the window and up to now; `frozen` = covered AND every reading
 * identical; `value` = that stuck value.
 *
 * @param {{ n: number|string, minValue: number, maxValue: number, firstAt: Date, lastAt: Date } | undefined} row
 */
export function judgeFrozenWindow(row, windowSeconds, now, pollIntervalMs = config.pollIntervalMs) {
  if (!row) return { covered: false, frozen: false, value: null };
  const windowStart = now.getTime() - windowSeconds * 1000;
  const expected = (windowSeconds * 1000) / pollIntervalMs;
  const n = Number(row.n);
  const covered =
    n >= 2 &&
    n >= expected * FROZEN_MIN_COVERAGE &&
    row.firstAt.getTime() <= windowStart + FROZEN_COVERAGE_SLACK_MS &&
    row.lastAt.getTime() >= now.getTime() - FROZEN_COVERAGE_SLACK_MS;
  const frozen = covered && row.minValue === row.maxValue;
  return { covered, frozen, value: frozen ? row.minValue : null };
}

/**
 * "Constant Data for N" check for several parameters over the same window,
 * in one query — see judgeFrozenWindow. Communication-failure zeros (value 0
 * while the station's RTU reports 0 — as in the readings_valid view) are left out:
 * they're missing data, not a change of value, so a comm blip neither
 * restarts a stuck sensor's window nor counts as a reading.
 *
 * @returns {Promise<Map<string, { covered: boolean, frozen: boolean, value: number|null }>>}
 */
export async function getFrozenStatuses(parameterIds, windowSeconds, now = new Date(), db = { query }) {
  const windowStart = new Date(now.getTime() - windowSeconds * 1000);
  const { rows } = await db.query(
    // Same rule as the readings_valid view, written out so every lookup stays
    // inside the window: the RTU id is worked out once per parameter, and only
    // the window's RTU-offline samples are looked at (the view took ~5x longer).
    `WITH params AS MATERIALIZED (
       SELECT p, reading_rtu_param(p) AS rtu FROM unnest($1::text[]) AS p
     ),
     rtu_down AS MATERIALIZED (
       SELECT s.parameter_id, s.recorded_at FROM readings_raw s
       WHERE s.parameter_id IN (SELECT rtu FROM params WHERE rtu IS NOT NULL)
         AND s.recorded_at >= $2 AND s.recorded_at <= $3 AND s.value = 0
     )
     SELECT r.parameter_id AS "parameterId", COUNT(*) AS n, MIN(r.value) AS "minValue", MAX(r.value) AS "maxValue",
            MIN(r.recorded_at) AS "firstAt", MAX(r.recorded_at) AS "lastAt"
     FROM readings_raw r JOIN params ON params.p = r.parameter_id
     WHERE r.parameter_id = ANY($1) AND r.recorded_at >= $2 AND r.recorded_at <= $3
       AND r.quality = 'good' AND r.value IS NOT NULL
       AND NOT (r.value = 0 AND EXISTS (
         SELECT 1 FROM rtu_down d WHERE d.parameter_id = params.rtu AND d.recorded_at = r.recorded_at))
     GROUP BY r.parameter_id`,
    [parameterIds, windowStart, now],
  );
  const byId = new Map(rows.map((r) => [r.parameterId, r]));
  return new Map(parameterIds.map((id) => [id, judgeFrozenWindow(byId.get(id), windowSeconds, now)]));
}

/** Has `parameterId` reported one identical value for the whole last
 * `windowSeconds`? Only says yes with evidence (see getFrozenStatuses) — a
 * gap in polling is reported as not frozen rather than a sensor fault. */
export async function getFrozenStatus(parameterId, windowSeconds, now = new Date()) {
  const status = (await getFrozenStatuses([parameterId], windowSeconds, now)).get(parameterId);
  return { frozen: status.frozen, value: status.value };
}

/** Current GOOD value of every parameter (latest_readings), as a Map — read
 * just before a poll is stored, so the evaluator can see what changed (pump
 * run -> off). A parameter whose latest reading isn't good is left out, so a
 * stale / offline gap can never complete a "Run to Off" change. */
export async function getLatestValues() {
  const { rows } = await query(
    "SELECT parameter_id, value FROM latest_readings WHERE quality = 'good' AND value IS NOT NULL",
  );
  return new Map(rows.map((r) => [r.parameter_id, r.value]));
}
