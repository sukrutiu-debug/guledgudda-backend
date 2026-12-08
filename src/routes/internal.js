import { Router } from "express";
import crypto from "node:crypto";
import { config } from "../config.js";
import { runPollJob, slotStartFor } from "../pollJob.js";
import { asyncHandler } from "./asyncHandler.js";

export const internalRouter = Router();

/** Constant-time comparison of the presented secret with CRON_SECRET
 * (hashing first makes both the same length, as timingSafeEqual requires). */
function secretMatches(presented) {
  if (!config.cronSecret || typeof presented !== "string" || presented === "") return false;
  const a = crypto.createHash("sha256").update(presented).digest();
  const b = crypto.createHash("sha256").update(config.cronSecret).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * POST /internal/poll — trigger one poll job run from an external scheduler
 * (cron-job.org every 5 min on the Render demo; an Azure Functions timer
 * later). Requires `Authorization: Bearer <CRON_SECRET>`. Disabled (404)
 * when CRON_SECRET isn't set.
 *
 * Replies 202 immediately and runs the job in the background, so a slow
 * start (Render waking from sleep) can't make the scheduler's request time
 * out — the outcome is in the logs and in api_responses. `?wait=true` waits
 * for the job and returns its result instead (handy for manual testing).
 * Calling it twice in one slot is harmless: the second run is skipped.
 */
internalRouter.post(
  "/poll",
  asyncHandler(async (req, res) => {
    if (!config.cronSecret) return res.status(404).json({ error: "Not found." });

    const header = req.headers.authorization ?? "";
    const [scheme, token] = header.split(" ");
    if (scheme !== "Bearer" || !secretMatches(token)) {
      return res.status(401).json({ error: "Missing or invalid trigger secret." });
    }

    if (req.query.wait === "true") {
      return res.json(await runPollJob());
    }
    const slotStart = slotStartFor(new Date()).toISOString();
    res.status(202).json({ accepted: true, slotStart });
    runPollJob(); // never throws; result is logged and stored
  }),
);
