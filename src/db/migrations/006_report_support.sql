-- Reports on real data (REPORTS_BACKEND_PLAN.md in the frontend repo).

-- Which RTU-status parameter says whether a reading's source was online.
-- NULL for status/mode parameters themselves.
CREATE FUNCTION reading_rtu_param(p text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN p ~ 'rtu_status$' OR p ~ 'auto_mode$' THEN NULL
    WHEN p ~ '^zone_[0-9]+\.pmp$' THEN split_part(p, '.', 1) || '.pmp_rtu_status'
    WHEN p ~ '^zone_[0-9]+\.residual_chlorine$' THEN split_part(p, '.', 1) || '.rcl_rtu_status'
    ELSE split_part(p, '.', 1) || '.rtu_status'
  END
$$;

-- Raw readings with a communication-failure flag. The plant API reports 0
-- for everything behind an RTU that's offline, which would drag averages
-- and minimums down. A sample counts as a comm failure only when BOTH its
-- RTU reports offline (0) AND the value is exactly 0: the RTU flags alone
-- aren't reliable (e.g. zone tank levels keep reporting real values while
-- zone_N.rtu_status = 0), so a non-zero value is always kept.
CREATE VIEW readings_valid AS
SELECT r.parameter_id, r.value, r.recorded_at,
       (r.value = 0 AND s.value = 0) IS TRUE AS comm_fail
FROM readings_raw r
LEFT JOIN readings_raw s
  ON s.parameter_id = reading_rtu_param(r.parameter_id) AND s.recorded_at = r.recorded_at;

-- Hourly roll-up gains first/last values (counters, "last value" report
-- cells) and how many comm-failure samples were left out of it.
ALTER TABLE readings_hourly ADD COLUMN first_value    double precision;
ALTER TABLE readings_hourly ADD COLUMN last_value     double precision;
ALTER TABLE readings_hourly ADD COLUMN excluded_count integer NOT NULL DEFAULT 0;

-- Rebuild every hour that raw data still fully covers, with the new columns
-- and comm failures excluded. Hours whose raw data is already gone keep
-- their old values (first/last stay NULL).
DELETE FROM readings_hourly
WHERE hour_start >= date_trunc('hour', (SELECT min(recorded_at) FROM readings_raw)) + interval '1 hour';

INSERT INTO readings_hourly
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
WHERE recorded_at >= date_trunc('hour', (SELECT min(recorded_at) FROM readings_raw)) + interval '1 hour'
  AND recorded_at < date_trunc('hour', now())
GROUP BY parameter_id, date_trunc('hour', recorded_at)
HAVING COUNT(*) FILTER (WHERE NOT comm_fail) > 0
ON CONFLICT (parameter_id, hour_start) DO NOTHING;
