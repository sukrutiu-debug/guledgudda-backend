import { config } from "./config.js";
import { runPollJob, slotStartFor } from "./pollJob.js";

/** Fire a little after each slot boundary, never exactly on it. */
const SLOT_OFFSET_MS = 2_000;

/**
 * Starts whatever SCHEDULER_MODE asks for (see config.js):
 * - "interval": run the poll job now (claims the current slot unless it's
 *   already polled), then at the start of every following slot. Uses a
 *   setTimeout chain aligned to slot boundaries rather than setInterval, so
 *   it never drifts across slots. The next slot is scheduled as soon as a
 *   poll STARTS, not when it finishes: a slow or stuck poll can never stop
 *   the polls after it (overlapping polls are safe — each claims its own
 *   slot, and alarm evaluation is serialized by an advisory lock).
 * - "http" / "off": no timer. Polls only arrive via POST /internal/poll.
 */
export function startScheduler(logger = console, { run = runPollJob } = {}) {
  const minutes = config.pollIntervalMs / 60_000;
  if (config.schedulerMode !== "interval") {
    logger.log(
      config.schedulerMode === "http"
        ? `[scheduler] mode=http — no timer; waiting for POST /internal/poll (every ${minutes} min)`
        : "[scheduler] mode=off — not polling",
    );
    return;
  }

  logger.log(`[scheduler] mode=interval — polling every ${minutes} min`);
  if (!config.plantApiUrl) {
    logger.warn("[scheduler] PLANT_API_URL is not set — every poll will be recorded as failed. Use SCHEDULER_MODE=off until the Guledgudda API is configured.");
  }
  let running = 0;
  let runningSince = 0;
  const poll = () => {
    if (running > 0) {
      const secs = Math.round((Date.now() - runningSince) / 1000);
      logger.warn(`[scheduler] previous poll still running after ${secs}s — starting this slot's poll anyway`);
    } else {
      runningSince = Date.now();
    }
    running++;
    Promise.resolve()
      .then(() => run({ logger }))
      .catch((err) => logger.error(`[scheduler] poll failed: ${err?.message ?? err}`))
      .finally(() => {
        running--;
        if (running > 0) runningSince = Date.now();
      });
  };
  poll();

  const scheduleNext = () => {
    const now = Date.now();
    const nextSlot = slotStartFor(new Date(now)).getTime() + config.pollIntervalMs;
    const timer = setTimeout(() => {
      scheduleNext(); // first, so nothing in the poll can stop the chain
      poll();
    }, nextSlot + SLOT_OFFSET_MS - now);
    timer.unref?.();
  };
  scheduleNext();
}
