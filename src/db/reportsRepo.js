import { query } from "./connection.js";
import { config } from "../config.js";
import { archivedMonths, readArchivedReadings } from "../archive.js";
import { DERIVED, PARAMETERS, SITES, rtuStatusId } from "../plantMapping.js";

/**
 * Report queries (REPORTS_BACKEND_PLAN.md and plan.md in the frontend repo).
 *
 * One request can span three storage tiers: readings_raw (every poll, kept
 * for the current + previous month) for recent data; for anything older,
 * readings_hourly (kept forever) for hourly / daily intervals, or the
 * monthly archive files (src/archive.js) for minute-level intervals — split
 * at the first whole hour raw data still covers.
 * Aggregation happens in SQL (index readings_raw(parameter_id, recorded_at),
 * unique readings_hourly(parameter_id, hour_start)). Communication-failure
 * zeros are left out of every figure and counted (readings_valid view,
 * migration 006).
 *
 * Every timestamp in and out is UTC. Daily buckets are aligned to midnight
 * India time (IST, UTC+5:30, no daylight saving) — that's when the plant's
 * "days total" counters reset — and 15-minute / hourly buckets to IST clock
 * times, which for hourly means hh:30 UTC. Hours that only exist in the
 * hourly table keep their UTC hour start.
 */

/** IST midnight, as the origin date_bin() aligns buckets to. */
const IST_ORIGIN = "2000-01-01T00:00:00+05:30";
const IST_OFFSET_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;

export const REPORT_INTERVALS = {
  "1m": { sql: null, ms: null }, // every stored sample (one per poll)
  "5m": { sql: "5 minutes", ms: 5 * 60_000 },
  "15m": { sql: "15 minutes", ms: 15 * 60_000 },
  hourly: { sql: "1 hour", ms: 3_600_000 },
  daily: { sql: "1 day", ms: DAY_MS },
};
export const MAX_REPORT_ROWS = 5000;
export const MAX_REPORT_PARAMETERS = 12;
export const MAX_REPORT_DAYS = 400;

export class ReportRangeError extends Error {}

/** Every mapped parameter (src/plantMapping.js, even one never received yet
 * — e.g. a site that has been offline since polling began: its series is
 * simply empty), plus any other parameter ever stored, with its unit.
 * Cached briefly. */
const MAPPED_UNITS = new Map([
  ...PARAMETERS.map((p) => [p.id, p.unit]),
  ...DERIVED.map((d) => [d.id, d.unit]),
  ...Object.keys(SITES).map((s) => [rtuStatusId(s), null]),
]);
let knownCache = { at: 0, units: new Map() };
export async function knownParameters() {
  if (Date.now() - knownCache.at < 5 * 60_000 && knownCache.units.size) return knownCache.units;
  const { rows } = await query("SELECT parameter_id, unit FROM latest_readings");
  const units = new Map(MAPPED_UNITS);
  for (const r of rows) units.set(r.parameter_id, r.unit);
  knownCache = { at: Date.now(), units };
  return knownCache.units;
}

/** Where stored data starts: `firstReadingAt` (oldest of either tier) and
 * `rawFrom` (first whole hour raw data covers; null if raw is empty). */
export async function dataCoverage() {
  const { rows } = await query(`
    SELECT (SELECT min(recorded_at) FROM readings_raw) AS raw_min,
           (SELECT min(hour_start) FROM readings_hourly) AS hourly_min`);
  const { raw_min: rawMin, hourly_min: hourlyMin } = rows[0];
  const rawFrom = rawMin ? new Date(Math.floor(rawMin.getTime() / 3_600_000) * 3_600_000) : null;
  const candidates = [rawMin, hourlyMin].filter(Boolean);
  const firstReadingAt = candidates.length ? new Date(Math.min(...candidates.map((d) => d.getTime()))) : null;
  return { firstReadingAt, rawFrom };
}

/** Combines two partial aggregates of the same bucket (raw + hourly). */
function mergeStats(a, b) {
  const samples = a.samples + b.samples;
  return {
    min: a.min === null ? b.min : b.min === null ? a.min : Math.min(a.min, b.min),
    max: a.max === null ? b.max : b.max === null ? a.max : Math.max(a.max, b.max),
    avg: samples ? ((a.avg ?? 0) * a.samples + (b.avg ?? 0) * b.samples) / samples : null,
    last: b.lastAt > a.lastAt ? b.last : a.last,
    lastAt: Math.max(a.lastAt, b.lastAt),
    samples,
    excluded: a.excluded + b.excluded,
  };
}

/**
 * Rows of min / max / avg / last per interval for the given parameters.
 * `interval`: "1m" (each stored sample), "5m", "15m" (database, or archive
 * files for older months), "hourly", "daily". Returns { rows: [{ t, source
 * (raw | hourly | archive | mixed), values: { [id]: stats } }],
 * firstReadingAt, rawFrom }. Buckets with no data at all are omitted.
 */
export async function getSeries({ parameters, from, to, interval, originOffsetMinutes = 0 }) {
  const spec = REPORT_INTERVALS[interval];
  // Daily volumes shift the day boundary a little past midnight (see
  // getVolumes); everything else uses IST midnight / clock times.
  const origin = new Date(new Date(IST_ORIGIN).getTime() + originOffsetMinutes * 60_000).toISOString();
  const { firstReadingAt, rawFrom } = await dataCoverage();
  const stepMs = spec.ms ?? config.pollIntervalMs;
  const estimatedRows = Math.ceil((to.getTime() - from.getTime()) / stepMs);
  if (estimatedRows > MAX_REPORT_ROWS) {
    throw new ReportRangeError(
      `That range at this interval is about ${estimatedRows.toLocaleString("en-US")} rows (limit ${MAX_REPORT_ROWS.toLocaleString("en-US")}). Choose a larger interval or a shorter range.`,
    );
  }
  // Raw tier from `boundary` on; hourly tier before it.
  const boundary = rawFrom ?? new Date(8.64e15);
  const useHourly = from < boundary;
  const useRaw = to >= boundary;

  // Sub-hour intervals need every reading. Older than the database's raw
  // data, those come from the monthly archive files (src/archive.js); a
  // month with hourly data but no archive file can't be shown at this
  // detail.
  const subHour = interval === "1m" || interval === "5m" || interval === "15m";
  let archiveMonths = null;
  if (subHour && useHourly) {
    archiveMonths = await archivedMonths();
    const { rows } = await query(
      `SELECT DISTINCT to_char(hour_start AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS month
       FROM readings_hourly WHERE parameter_id = ANY($1) AND hour_start >= $2 AND hour_start < $3`,
      [parameters, from, to < boundary ? to : boundary],
    );
    const missing = rows.map((r) => r.month).filter((m) => !archiveMonths[m]?.verified);
    if (missing.length) {
      throw new ReportRangeError(
        `Minute-level data for ${missing.join(", ")} isn't available (only hourly summaries were kept). Choose Hourly, or a later start.`,
      );
    }
  }

  const buckets = new Map(); // `${t}|${param}` -> stats
  const sources = new Map(); // t -> Set(source)
  const put = (t, param, stats, source) => {
    const key = `${t}|${param}`;
    buckets.set(key, buckets.has(key) ? mergeStats(buckets.get(key), stats) : stats);
    if (!sources.has(t)) sources.set(t, new Set());
    sources.get(t).add(source);
  };

  if (useRaw) {
    const rawFromTs = from > boundary ? from : boundary;
    if (!spec.sql) {
      const { rows } = await query(
        `SELECT parameter_id, recorded_at, value, comm_fail FROM readings_valid
         WHERE parameter_id = ANY($1) AND recorded_at >= $2 AND recorded_at <= $3`,
        [parameters, rawFromTs, to],
      );
      for (const r of rows) {
        const v = r.comm_fail ? null : r.value;
        const t = r.recorded_at.getTime();
        put(t, r.parameter_id, { min: v, max: v, avg: v, last: v, lastAt: t, samples: v === null ? 0 : 1, excluded: r.comm_fail ? 1 : 0 }, "raw");
      }
    } else {
      const { rows } = await query(
        `SELECT parameter_id, date_bin($4::interval, recorded_at, $5::timestamptz) AS t,
                MIN(value) FILTER (WHERE NOT comm_fail) AS min,
                MAX(value) FILTER (WHERE NOT comm_fail) AS max,
                AVG(value) FILTER (WHERE NOT comm_fail) AS avg,
                (array_agg(value ORDER BY recorded_at DESC) FILTER (WHERE NOT comm_fail))[1] AS last,
                MAX(recorded_at) FILTER (WHERE NOT comm_fail) AS last_at,
                COUNT(*) FILTER (WHERE NOT comm_fail)::int AS samples,
                COUNT(*) FILTER (WHERE comm_fail)::int AS excluded
         FROM readings_valid
         WHERE parameter_id = ANY($1) AND recorded_at >= $2 AND recorded_at <= $3
         GROUP BY 1, 2`,
        [parameters, rawFromTs, to, spec.sql, origin],
      );
      for (const r of rows) {
        put(r.t.getTime(), r.parameter_id, {
          min: r.min, max: r.max, avg: r.avg, last: r.last, lastAt: r.last_at?.getTime() ?? 0, samples: r.samples, excluded: r.excluded,
        }, "raw");
      }
    }
  }

  if (subHour && useHourly) {
    // From the archive files: aggregate in JS exactly like the SQL above
    // (same IST-aligned buckets, comm failures excluded and counted).
    const originMs = Date.parse(origin);
    const local = new Map(); // key -> { min, max, sum, samples, excluded, last, lastAt, t, param }
    await readArchivedReadings(
      { parameters, from, to: to < boundary ? new Date(to.getTime() + 1) : boundary, months: archiveMonths },
      (s) => {
        const t = spec.ms ? originMs + Math.floor((s.recordedAt - originMs) / spec.ms) * spec.ms : s.recordedAt;
        const key = `${t}|${s.parameterId}`;
        let a = local.get(key);
        if (!a) {
          a = { t, param: s.parameterId, min: null, max: null, sum: 0, samples: 0, excluded: 0, last: null, lastAt: 0 };
          local.set(key, a);
        }
        if (s.commFail) {
          a.excluded += 1;
          return;
        }
        a.min = a.min === null ? s.value : Math.min(a.min, s.value);
        a.max = a.max === null ? s.value : Math.max(a.max, s.value);
        a.sum += s.value;
        a.samples += 1;
        if (s.recordedAt >= a.lastAt) {
          a.last = s.value;
          a.lastAt = s.recordedAt;
        }
      },
    );
    for (const a of local.values()) {
      put(a.t, a.param, {
        min: a.min, max: a.max, avg: a.samples ? a.sum / a.samples : null, last: a.last,
        lastAt: a.lastAt, samples: a.samples, excluded: a.excluded,
      }, "archive");
    }
  }

  if (useHourly && !subHour) {
    const bucketExpr = interval === "hourly" ? "hour_start" : "date_bin($4::interval, hour_start, $5::timestamptz)";
    const params = [parameters, from, to < boundary ? to : boundary];
    if (interval !== "hourly") params.push(spec.sql, origin);
    const { rows } = await query(
      `SELECT parameter_id, ${bucketExpr} AS t,
              MIN(min_value) AS min, MAX(max_value) AS max,
              SUM(avg_value * sample_count) / NULLIF(SUM(sample_count), 0) AS avg,
              (array_agg(last_value ORDER BY hour_start DESC))[1] AS last,
              MAX(hour_start) AS last_at,
              SUM(sample_count)::int AS samples, SUM(excluded_count)::int AS excluded
       FROM readings_hourly
       WHERE parameter_id = ANY($1) AND hour_start >= $2 AND hour_start < $3
       GROUP BY 1, 2`,
      params,
    );
    for (const r of rows) {
      put(r.t.getTime(), r.parameter_id, {
        min: r.min, max: r.max, avg: r.avg, last: r.last, lastAt: r.last_at.getTime(), samples: r.samples, excluded: r.excluded,
      }, "hourly");
    }
  }

  const rows = [...sources.keys()].sort((a, b) => a - b).map((t) => {
    const values = {};
    for (const p of parameters) {
      const s = buckets.get(`${t}|${p}`);
      if (s) {
        const { lastAt, ...rest } = s;
        values[p] = rest;
      }
    }
    const src = sources.get(t);
    return { t: new Date(t).toISOString(), source: src.size > 1 ? "mixed" : [...src][0], values };
  });
  return { rows, firstReadingAt, rawFrom };
}

/* --------------------------------------------------------- volumes ---- */

/** The Guledgudda flow meters' "days total" counters (climb all day, reset
 * at 00:00 IST) — daily volume per meter. No loss / NRW figure is derived:
 * the mapping document defines none. */
export const VOLUME_METERS = {
  pumpHouseOutlet: "pump_house.outlet_days_total",
  ohtZone12Inlet: "oht_zone_1_2.inlet_days_total",
  oldGlsrZone3Outlet: "glsr_zone_3.old_outlet_days_total",
  newGlsrZone3Outlet: "glsr_zone_3.new_outlet_days_total",
};
/** A day with fewer valid samples than this share of the expected polls is
 * marked incomplete. */
export const COVERAGE_THRESHOLD = 0.8;

/** IST midnight at or before `d`, as a UTC Date. */
function istDayStart(d) {
  return new Date(Math.floor((d.getTime() + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS);
}

const sum = (xs) => xs.reduce((a, b) => a + b, 0);

/** The plant's days-total counters reset a minute or two AFTER midnight, so
 * the first samples of a new day still show yesterday's final total. Each
 * "day" for volumes therefore runs 00:15 → 00:15 IST: yesterday's tail
 * counts towards yesterday (where it belongs), and nothing from the new day
 * is lost — its counter carries those minutes forward. */
const VOLUME_DAY_GRACE_MIN = 15;

/**
 * Meter volumes per period. Daily volume of a meter = the highest value its
 * days-total counter reached during that IST day (see VOLUME_DAY_GRACE_MIN);
 * weekly / monthly / custom = the sum of those daily volumes (never a sum of
 * flow rates). `period`: daily | weekly | monthly | custom (one row for the
 * whole range).
 */
export async function getVolumes({ from, to, period }) {
  const meters = Object.values(VOLUME_METERS);
  const grace = VOLUME_DAY_GRACE_MIN * 60_000;
  const firstDay = istDayStart(from);
  const series = await getSeries({
    parameters: meters,
    from: new Date(firstDay.getTime() + grace),
    to: new Date(Math.min(to.getTime() + grace, Date.now() + grace)),
    interval: "daily",
    originOffsetMinutes: VOLUME_DAY_GRACE_MIN,
  });
  const expectedPerDay = DAY_MS / config.pollIntervalMs;

  // Every IST day in range, even ones with no data at all.
  const days = [];
  for (let d = firstDay; d <= to; d = new Date(d.getTime() + DAY_MS)) days.push(d);
  const byDay = new Map(series.rows.map((r) => [new Date(r.t).getTime() - grace, r.values]));
  const daily = days.map((d) => {
    const values = byDay.get(d.getTime()) ?? {};
    const volumes = {};
    let minCoverage = 1;
    for (const [key, param] of Object.entries(VOLUME_METERS)) {
      const s = values[param];
      volumes[key] = s && s.samples > 0 ? s.max : null;
      minCoverage = Math.min(minCoverage, (s?.samples ?? 0) / expectedPerDay);
    }
    return { start: d, volumes, coverage: minCoverage };
  });

  // Group the days into periods.
  const groups = [];
  if (period === "daily") daily.forEach((d) => groups.push([d]));
  else if (period === "weekly") for (let i = 0; i < daily.length; i += 7) groups.push(daily.slice(i, i + 7));
  else if (period === "monthly") {
    for (const d of daily) {
      const local = new Date(d.start.getTime() + IST_OFFSET_MS);
      const key = `${local.getUTCFullYear()}-${local.getUTCMonth()}`;
      const last = groups[groups.length - 1];
      if (last && last.key === key) last.push(d);
      else groups.push(Object.assign([d], { key }));
    }
  } else groups.push(daily);

  const rows = groups.map((g) => {
    const volumes = {};
    for (const key of Object.keys(VOLUME_METERS)) {
      const vals = g.map((d) => d.volumes[key]).filter((v) => v !== null);
      volumes[key] = vals.length ? Number(sum(vals).toFixed(2)) : null;
    }
    const coverage = Math.min(...g.map((d) => d.coverage));
    const end = new Date(g[g.length - 1].start.getTime() + DAY_MS - 1);
    return {
      start: g[0].start.toISOString(),
      end: (end > to ? to : end).toISOString(),
      days: g.length,
      volumes,
      coverage: Number((coverage * 100).toFixed(1)),
      incomplete: coverage < COVERAGE_THRESHOLD,
    };
  });
  return { rows, firstReadingAt: series.firstReadingAt };
}

/* ----------------------------------------------------------- pumps ---- */

/** Guledgudda has one pump location: the Pure Water Pump House (PW Pump 1 / 2).
 * hoursToday = the derived "hours + minutes" running time today
 * (plantMapping.js DERIVED). */
export const PUMP_LOCATIONS = {
  pwph: {
    label: "PWPH",
    status: ["pump_house.pump1_status", "pump_house.pump2_status"],
    pressure: ["pump_house.pump1_pressure", "pump_house.pump2_pressure"],
    hoursToday: ["pump_house.pump1_hours_today", "pump_house.pump2_hours_today"],
    flow: "pump_house.outlet_flow_rate",
  },
};

/** A status tag that has never once been non-zero isn't wired at the plant
 * (e.g. a pump that has never run since storage began). Checked across all stored data, so it starts
 * working by itself once the plant sends a real signal. */
async function everNonZero(parameter) {
  const { rows } = await query(
    `SELECT EXISTS (SELECT 1 FROM readings_raw WHERE parameter_id = $1 AND quality = 'good' AND value <> 0)
         OR EXISTS (SELECT 1 FROM readings_hourly WHERE parameter_id = $1 AND max_value <> 0) AS yes`,
    [parameter],
  );
  return rows[0].yes;
}

const NOT_REPORTED = "Not reported by the plant";

/**
 * Pump report rows (status / pressure / running hours today / flow per
 * interval) plus a summary. Only what the stored data supports: status-based
 * figures need a status tag that has ever been non-zero; running hours need
 * a PLC hours counter (PWPH only); starts are counted from 0→1 status changes
 * between stored samples (so a run shorter than one poll can be missed).
 * Energy isn't stored at all.
 */
export async function getPumpReport({ location, from, to, interval }) {
  const loc = PUMP_LOCATIONS[location];
  const params = [...loc.status, ...loc.pressure, ...loc.hoursToday.filter(Boolean), loc.flow];
  const series = await getSeries({ parameters: params, from, to, interval });
  const reported = await Promise.all(loc.status.map(everNonZero));
  const notes = [];

  const rows = series.rows.map((r) => {
    const v = r.values;
    const pump = (i) => ({
      status: reported[i] ? (v[loc.status[i]]?.last === 1 ? "RUN" : v[loc.status[i]]?.last === 0 ? "STANDBY" : null) : null,
      pressure: v[loc.pressure[i]]?.avg ?? null,
      runningHoursToday: loc.hoursToday[i] ? (v[loc.hoursToday[i]]?.last ?? null) : null,
    });
    return { t: r.t, source: r.source, pump1: pump(0), pump2: pump(1), flowRate: v[loc.flow]?.avg ?? null };
  });

  // Running hours in range: per IST day, how far the daily counter climbed.
  const totalHours = await Promise.all(
    loc.hoursToday.map(async (param) => {
      if (!param) return null;
      const daily = await getSeries({ parameters: [param], from, to, interval: "daily" });
      const perDay = daily.rows.map((d) => d.values[param]).filter((s) => s && s.samples > 0);
      return perDay.length ? Number(sum(perDay.map((s) => s.max - s.min)).toFixed(2)) : null;
    }),
  );

  // Starts: 0 -> 1 between consecutive valid raw samples.
  const starts = await Promise.all(
    loc.status.map(async (param, i) => {
      if (!reported[i]) return null;
      const { rows: tr } = await query(
        `SELECT COUNT(*)::int AS n FROM (
           SELECT value, lag(value) OVER (ORDER BY recorded_at) AS prev
           FROM readings_valid WHERE parameter_id = $1 AND NOT comm_fail AND recorded_at >= $2 AND recorded_at <= $3
         ) x WHERE prev = 0 AND value = 1`,
        [param, from, to],
      );
      return tr[0].n;
    }),
  );

  const place = loc.label;
  reported.forEach((ok, i) => {
    if (!ok) {
      notes.push(`${place} Pump ${i + 1} status: ${NOT_REPORTED} (its status signal has never been non-zero), so its status and starts can't be shown.`);
    }
  });
  if (!loc.hoursToday[0]) notes.push(`Running hours: ${NOT_REPORTED} — there is no running-hours counter at this location.`);
  if (series.rawFrom && from < series.rawFrom && (reported[0] || reported[1])) {
    notes.push(`Starts are counted from ${series.rawFrom.toISOString()} (older readings are in the monthly archive files and aren't counted here).`);
  }
  notes.push(`Starts are counted from status changes between stored readings (one every ${Math.round(config.pollIntervalMs / 60_000)} minute(s)); a run shorter than that can be missed.`);
  notes.push("Pump energy isn't recorded by the plant.");

  // Only a current good value — never a stale site's frozen number.
  const { rows: nowRows } = await query(
    "SELECT value FROM latest_readings WHERE parameter_id = $1 AND quality = 'good'",
    [loc.flow],
  );
  return {
    rows,
    summary: {
      pump1TotalRunningHours: totalHours[0],
      pump2TotalRunningHours: totalHours[1],
      pump1Starts: starts[0],
      pump2Starts: starts[1],
      flowRateNow: nowRows[0]?.value ?? null,
      statusReported: { pump1: reported[0], pump2: reported[1] },
    },
    notes,
    firstReadingAt: series.firstReadingAt,
  };
}
