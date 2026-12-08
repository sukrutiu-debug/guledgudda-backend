import { query } from "./db/connection.js";

/** Hours re-aggregated on each hourly run. Readings only ever arrive in real
 * time (from the poll that also triggers this), so recent hours are all that
 * can change; the monthly archive re-rolls a whole month before its raw rows
 * are removed (see src/archive.js), which covers any hour missed while the
 * server was off. */
const RECOMPUTE_HOURS = 6;
const HOUR_MS = 3_600_000;

/**
 * Rolls raw readings in [from, to) into readings_hourly, per parameter per
 * UTC hour: avg/min/max/first/last over valid samples, with
 * communication-failure zeros left out and counted (readings_valid view,
 * migration 006). Re-running updates the same rows. `from`/`to` should be
 * whole hours.
 */
export async function rollupRange(from, to, db = { query }) {
  const { rowCount } = await db.query(
    `INSERT INTO readings_hourly
       (parameter_id, hour_start, avg_value, min_value, max_value, sample_count, first_value, last_value, excluded_count)
     SELECT parameter_id, date_trunc('hour', recorded_at),
            AVG(value) FILTER (WHERE NOT comm_fail),
            MIN(value) FILTER (WHERE NOT comm_fail),
            MAX(value) FILTER (WHERE NOT comm_fail),
            COUNT(*) FILTER (WHERE NOT comm_fail),
            (array_agg(value ORDER BY recorded_at) FILTER (WHERE NOT comm_fail))[1],
            (array_agg(value ORDER BY recorded_at DESC) FILTER (WHERE NOT comm_fail))[1],
            COUNT(*) FILTER (WHERE comm_fail)
     FROM readings_valid
     WHERE recorded_at >= $1 AND recorded_at < $2
     GROUP BY parameter_id, date_trunc('hour', recorded_at)
     HAVING COUNT(*) FILTER (WHERE NOT comm_fail) > 0
     ON CONFLICT (parameter_id, hour_start) DO UPDATE SET
       avg_value = EXCLUDED.avg_value, min_value = EXCLUDED.min_value,
       max_value = EXCLUDED.max_value, sample_count = EXCLUDED.sample_count,
       first_value = EXCLUDED.first_value, last_value = EXCLUDED.last_value,
       excluded_count = EXCLUDED.excluded_count`,
    [from, to],
  );
  return rowCount;
}

/**
 * The hourly summary step, run once an hour by the poll job: re-aggregates
 * the last RECOMPUTE_HOURS complete hours. readings_hourly is never deleted.
 *
 * Removing old raw readings and API responses is no longer done here: the
 * monthly archive (src/archive.js) removes a month only after writing and
 * verifying its files.
 */
export async function runRollup(now = new Date()) {
  const currentHour = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
  const recomputeFrom = new Date(currentHour.getTime() - RECOMPUTE_HOURS * HOUR_MS);
  const hours = await rollupRange(recomputeFrom, currentHour);
  return { hours };
}
