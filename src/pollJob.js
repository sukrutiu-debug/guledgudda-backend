import { pool } from "./db/connection.js";
import { config } from "./config.js";
import { fetchPlantSnapshot } from "./plantApi.js";
import { flattenReading, siteStatuses } from "./flattenReading.js";
import { claimSlot, getLatestValues, getSiteStatus, storePoll } from "./db/readingsRepo.js";
import { evaluateAlarms } from "./evaluator.js";
import { runRollup } from "./rollup.js";
import { runArchiveCycle } from "./archive.js";

/** Start of the slot `date` falls in: time floored to POLL_INTERVAL_MS
 * (07:07:31 -> 07:07:00 with the default 1-minute interval), in UTC. */
export function slotStartFor(date, intervalMs = config.pollIntervalMs) {
  return new Date(Math.floor(date.getTime() / intervalMs) * intervalMs);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The scheduled job — the one function every trigger runs (in-process timer,
 * POST /internal/poll from cron-job.org, an Azure Functions timer...):
 *
 * 1. Claim this slot (api_responses row with a UNIQUE slot_start). If it's
 *    already claimed, another instance/trigger polled it: stop, do nothing.
 * 2. Fetch the plant API (timeout PLANT_API_TIMEOUT_MS); on failure wait
 *    POLL_RETRY_DELAY_MS and retry once.
 * 3. Store the outcome in that row + its readings, in one transaction. A
 *    failed poll is stored too (error text, attempts, no readings).
 * 4. Evaluate the alarm rules (after failed polls too — only "Communication
 *    Failure" can be judged then; every other rule sees "unknown").
 * 5. In the slot that starts each hour, run retention: the hourly summary,
 *    then (in the background) the monthly archive pass, which writes a
 *    finished month to files and removes months older than the previous
 *    one from the database once their files are verified.
 *
 * Never throws — every failure is logged and returned — so a timer or HTTP
 * trigger can never crash the process.
 *
 * Options are for tests: `now` picks the slot, `fetchSnapshot` replaces the
 * real API call, `retryDelayMs` shortens the wait.
 */
export async function runPollJob({
  now = new Date(),
  fetchSnapshot = fetchPlantSnapshot,
  retryDelayMs = config.pollRetryDelayMs,
  logger = console,
} = {}) {
  const slotStart = slotStartFor(now);
  const slot = slotStart.toISOString();
  try {
    const apiResponseId = await claimSlot(slotStart, now);
    if (!apiResponseId) {
      logger.log(`[poll] slot ${slot} already polled — skipping`);
      return { skipped: true, slotStart: slot };
    }

    let fetchedAt = new Date();
    let result = await fetchSnapshot();
    let attempts = 1;
    if (!result.ok) {
      const firstError = result.error;
      logger.warn(`[poll] slot ${slot} attempt 1 failed: ${firstError} — retrying in ${retryDelayMs} ms`);
      await sleep(retryDelayMs);
      fetchedAt = new Date();
      result = await fetchSnapshot();
      attempts = 2;
      if (!result.ok) result = { ...result, error: `Attempt 1: ${firstError} | Attempt 2: ${result.error}` };
    }

    // Each site's quality (good / stale / offline / no_data) — with the
    // previous poll's site state, for the "lastUpdateUtc hasn't moved" check.
    const sites = result.ok
      ? siteStatuses(result.snapshot, { now: fetchedAt, previous: await getSiteStatus() })
      : null;
    const readings = result.ok ? flattenReading(result.snapshot, { sites }) : [];
    // GOOD values as they were before this poll — for "Status changes from Run to Off".
    const previous = await getLatestValues();
    // Every reading is stored with its quality; only good ones reach the evaluator.
    const { readingsByParam } = await storePoll(result, readings, fetchedAt, { apiResponseId, attempts, sites });
    const { raised, cleared } = await evaluateAlarms(
      pool,
      { readings: readingsByParam, previous, pollOk: result.ok },
      fetchedAt,
    );
    logAlarmChanges(raised, cleared, logger);

    if (!result.ok) {
      logger.error(`[poll] slot ${slot} FAILED after ${attempts} attempts (api_responses #${apiResponseId}): ${result.error}`);
      await maybeRunRetention(slotStart, logger);
      return { ok: false, slotStart: slot, apiResponseId, attempts, error: result.error, raised: raised.length, cleared: cleared.length };
    }

    const alarmNote = raised.length || cleared.length ? `, raised ${raised.length} / cleared ${cleared.length} alarm(s)` : "";
    logger.log(
      `[poll] slot ${slot}: stored ${readings.length} readings (api_responses #${apiResponseId}` +
        `${attempts > 1 ? ", after retry" : ""}; sites ${Object.entries(sites).map(([id, st]) => `${id}=${st.quality}`).join(" ")})${alarmNote}`,
    );
    await maybeRunRetention(slotStart, logger);
    return {
      ok: true,
      slotStart: slot,
      apiResponseId,
      attempts,
      readingCount: readings.length,
      raised: raised.length,
      cleared: cleared.length,
    };
  } catch (err) {
    // Database unreachable, etc. — log, report, carry on; the next slot retries.
    logger.error(`[poll] slot ${slot} job error: ${err.message}`);
    return { ok: false, slotStart: slot, error: err.message };
  }
}

function logAlarmChanges(raised, cleared, logger) {
  for (const a of raised) {
    logger.log(`[alarm] RAISED ${a.ruleId} (${a.severity}) ${a.message}${a.value != null ? ` — value ${a.value}` : ""} [alarm #${a.alarmId}]`);
  }
  for (const a of cleared) logger.log(`[alarm] cleared ${a.ruleId} (${a.reason}) [alarm #${a.alarmId}]`);
}

/** Retention runs once an hour — in the slot that starts the hour — so it
 * works identically with an in-process timer and an external scheduler,
 * with no extra timer or state. A missed top-of-hour slot just means it runs
 * the next hour. Two steps:
 * 1. the hourly summary (readings_hourly) for the last few hours;
 * 2. the monthly archive pass (src/archive.js) — started in the background
 *    and not awaited: writing a finished month's files can take a minute,
 *    and must never delay the next poll. It does nothing unless a month has
 *    ended (or a backup needs retrying). */
async function maybeRunRetention(slotStart, logger) {
  if (slotStart.getTime() % 3_600_000 !== 0) return;
  try {
    const { hours } = await runRollup();
    logger.log(`[retention] hourly rollup done (${hours} parameter-hour row(s) updated)`);
  } catch (err) {
    logger.error(`[retention] hourly rollup failed: ${err.message}`);
  }
  startArchiveCycle(logger);
}

let archiveRunning = false;

/** Runs one archive pass in the background (at most one at a time in this
 * process; across processes the pass takes a database lock). */
export function startArchiveCycle(logger = console) {
  if (archiveRunning) return;
  archiveRunning = true;
  runArchiveCycle({ logger })
    .then((r) => {
      if (r.archived?.length || r.removed?.length || r.backups?.length || r.failed?.length) {
        const problems = [...new Set(r.failed.map((f) => `${f.month} (${f.step})`))];
        logger.log(
          `[archive] pass done: archived ${r.archived.join(", ") || "none"}; ` +
            `removed from database ${r.removed.join(", ") || "none"}; backups retried ${r.backups.join(", ") || "none"}; ` +
            `problems ${problems.join(", ") || "none"}`,
        );
      }
    })
    .catch((err) => logger.error(`[archive] pass failed: ${err.message}`))
    .finally(() => {
      archiveRunning = false;
    });
}
