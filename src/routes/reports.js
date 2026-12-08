import { Router } from "express";
import { asyncHandler } from "./asyncHandler.js";
import {
  MAX_REPORT_DAYS,
  MAX_REPORT_PARAMETERS,
  PUMP_LOCATIONS,
  REPORT_INTERVALS,
  ReportRangeError,
  getPumpReport,
  getSeries,
  getVolumes,
  knownParameters,
} from "../db/reportsRepo.js";

/** Reports — mounted behind requireAuth: any logged-in user (View level or
 * higher) may run them. Timestamps in and out are UTC ISO strings. */
export const reportsRouter = Router();

const VOLUME_PERIODS = ["daily", "weekly", "monthly", "custom"];

/** Validates from/to; returns { from, to } or an error message. */
function parseRange(q) {
  if (typeof q.from !== "string" || typeof q.to !== "string") return "from and to are required (ISO dates, UTC).";
  const from = new Date(q.from);
  const to = new Date(q.to);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return "from and to must be valid ISO dates.";
  if (from > to) return "from must be before to.";
  if (to.getTime() - from.getTime() > MAX_REPORT_DAYS * 86_400_000) return `The range can be at most ${MAX_REPORT_DAYS} days.`;
  return { from, to };
}

function parseInterval(q, allowed = Object.keys(REPORT_INTERVALS)) {
  const interval = q.interval === "raw" ? "1m" : q.interval;
  return allowed.includes(interval) ? interval : null;
}

/** Runs a report, turning range/row-limit problems into a 400. */
async function run(res, fn) {
  try {
    res.json(await fn());
  } catch (err) {
    if (err instanceof ReportRangeError) return res.status(400).json({ error: err.message });
    throw err;
  }
}

/**
 * GET /reports/series?parameters=a,b&from=&to=&interval=1m|5m|15m|hourly|daily
 * One row per interval with { min, max, avg, last, samples, excluded } per
 * parameter (1m = each stored sample). Recent and older data are merged
 * automatically. At most 12 parameters and 5,000 rows.
 */
reportsRouter.get(
  "/series",
  asyncHandler(async (req, res) => {
    const range = parseRange(req.query);
    if (typeof range === "string") return res.status(400).json({ error: range });
    const interval = parseInterval(req.query);
    if (!interval) return res.status(400).json({ error: "interval must be one of: 1m, 5m, 15m, hourly, daily." });
    if (typeof req.query.parameters !== "string") return res.status(400).json({ error: "parameters is required." });
    const parameters = [...new Set(req.query.parameters.split(",").map((p) => p.trim()).filter(Boolean))];
    if (parameters.length === 0 || parameters.length > MAX_REPORT_PARAMETERS) {
      return res.status(400).json({ error: `Choose 1-${MAX_REPORT_PARAMETERS} parameters.` });
    }
    const known = await knownParameters();
    const unknown = parameters.filter((p) => !known.has(p));
    if (unknown.length) return res.status(400).json({ error: `Unknown parameter(s): ${unknown.join(", ")}` });

    await run(res, async () => {
      const result = await getSeries({ parameters, ...range, interval });
      return {
        interval,
        from: range.from.toISOString(),
        to: range.to.toISOString(),
        parameters: parameters.map((id) => ({ id, unit: known.get(id) ?? null })),
        ...result,
      };
    });
  }),
);

/**
 * GET /reports/volumes?from=&to=&period=daily|weekly|monthly|custom
 * Daily meter volumes (from each meter's
 * days-total counter) summed per period, with coverage.
 */
reportsRouter.get(
  "/volumes",
  asyncHandler(async (req, res) => {
    const range = parseRange(req.query);
    if (typeof range === "string") return res.status(400).json({ error: range });
    const period = req.query.period;
    if (!VOLUME_PERIODS.includes(period)) {
      return res.status(400).json({ error: `period must be one of: ${VOLUME_PERIODS.join(", ")}.` });
    }
    await run(res, () => getVolumes({ ...range, period }));
  }),
);

/**
 * GET /reports/pumps?location=pwph&from=&to=&interval=1m|5m|15m|hourly
 * Pump status / pressure / running hours / flow per interval plus a
 * summary. Figures the plant doesn't send come back null, with `notes`.
 */
reportsRouter.get(
  "/pumps",
  asyncHandler(async (req, res) => {
    const range = parseRange(req.query);
    if (typeof range === "string") return res.status(400).json({ error: range });
    const location = req.query.location;
    if (!Object.hasOwn(PUMP_LOCATIONS, location)) {
      return res.status(400).json({ error: `location must be one of: ${Object.keys(PUMP_LOCATIONS).join(", ")}.` });
    }
    const interval = parseInterval(req.query, ["1m", "5m", "15m", "hourly"]);
    if (!interval) return res.status(400).json({ error: "interval must be one of: 1m, 5m, 15m, hourly." });
    await run(res, () => getPumpReport({ location, ...range, interval }));
  }),
);
