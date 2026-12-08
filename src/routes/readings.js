import { Router } from "express";
import { config } from "../config.js";
import { getFrozenStatus, getLatestReadings, getReadingHistory, getSiteStatus } from "../db/readingsRepo.js";
import { buildSnapshot } from "../snapshot.js";
import { asyncHandler } from "./asyncHandler.js";

export const readingsRouter = Router();

/** Every parameter's latest stored reading, flat (latest_readings), with its
 * quality, the time it was stored and its last good value — stale values
 * included, flagged (see /snapshot for current good values only). */
readingsRouter.get(
  "/latest",
  asyncHandler(async (req, res) => {
    res.json(await getLatestReadings());
  }),
);

/** Current plant values for the pages: numbers only for current, good
 * readings; stale / offline / missing ones as null with their quality (see
 * snapshot.js), plus each site's quality and its own last update time. */
readingsRouter.get(
  "/snapshot",
  asyncHandler(async (req, res) => {
    const [latest, siteStatus] = await Promise.all([getLatestReadings(), getSiteStatus()]);
    res.json(buildSnapshot(latest, siteStatus, { freshForMs: config.communicationTimeoutMinutes * 60_000 }));
  }),
);

readingsRouter.get("/history", asyncHandler(async (req, res) => {
  const { parameter, from, to } = req.query;
  // Arrays (?parameter=a&parameter=b) and nested objects are rejected too.
  if (typeof parameter !== "string" || typeof from !== "string" || typeof to !== "string") {
    return res.status(400).json({ error: "parameter, from and to query params are required." });
  }
  if (!/^[a-z0-9_]+\.[a-z0-9_]+$/i.test(parameter) || parameter.length > 100) {
    return res.status(400).json({ error: 'parameter must look like "site.field", e.g. "pump_house.sump_level".' });
  }
  const fromDate = new Date(from);
  const toDate = new Date(to);
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate > toDate) {
    return res.status(400).json({ error: "from and to must be valid ISO dates, with from <= to." });
  }
  res.json(await getReadingHistory(parameter, fromDate, toDate));
}));

const MAX_FROZEN_PARAMETERS = 50;
const MAX_FROZEN_SECONDS = 7 * 24 * 3600;

/** "Constant Data for N Hours" sensor-fault check (frozen_value alarm
 * triggers): for each parameter, has it reported the exact same value for
 * the whole last `seconds`? `?parameters=oht_zone_1_2.tank_level,pump_house.outlet_flow_rate&seconds=21600`
 * -> `{ "oht_zone_1_2.tank_level": { frozen: false, value: null }, ... }` (`value`
 * is the stuck value when frozen). */
readingsRouter.get("/frozen", asyncHandler(async (req, res) => {
  const { parameters, seconds } = req.query;
  if (typeof parameters !== "string" || typeof seconds !== "string") {
    return res.status(400).json({ error: "parameters and seconds query params are required." });
  }
  const ids = parameters.split(",").filter(Boolean);
  if (ids.length === 0 || ids.length > MAX_FROZEN_PARAMETERS || !ids.every((p) => /^[a-z0-9_]+\.[a-z0-9_]+$/i.test(p))) {
    return res.status(400).json({ error: `parameters must be 1-${MAX_FROZEN_PARAMETERS} comma-separated ids like "pump_house.sump_level".` });
  }
  const windowSeconds = Number(seconds);
  if (!Number.isInteger(windowSeconds) || windowSeconds <= 0 || windowSeconds > MAX_FROZEN_SECONDS) {
    return res.status(400).json({ error: `seconds must be a whole number from 1 to ${MAX_FROZEN_SECONDS}.` });
  }
  const now = new Date();
  const results = await Promise.all(ids.map((id) => getFrozenStatus(id, windowSeconds, now)));
  res.json(Object.fromEntries(ids.map((id, i) => [id, results[i]])));
}));
