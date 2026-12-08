-- Reading quality (stale-data handling).
--
-- The Guledgudda plant API keeps sending a site's LAST values when its modem
-- goes offline (e.g. the Pump House), marked only by the site's `status`
-- ("offline") and `secondsAgo`. Every stored reading now carries a quality:
--   good     the site is online and its data is at most SITE_STALE_SECONDS old
--   stale    the site says online, but its data is older than the limit (or
--            its lastUpdateUtc hasn't moved for longer than the limit)
--   offline  the site reports status "offline"
--   no_data  the parameter (or its whole site) is missing from the response
-- Only `good` readings are used by alarms, rollups, reports, trends and the
-- live pages; the others are kept for audit only. See src/flattenReading.js.

ALTER TABLE readings_raw ADD COLUMN quality text NOT NULL DEFAULT 'good'
  CHECK (quality IN ('good', 'stale', 'offline', 'no_data'));
-- A no_data reading has no value.
ALTER TABLE readings_raw ALTER COLUMN value DROP NOT NULL;
ALTER TABLE readings_raw ADD CONSTRAINT readings_raw_value_present
  CHECK (quality = 'no_data' OR value IS NOT NULL);

-- latest_readings: the latest reading of ANY quality (with its quality),
-- plus the last GOOD value and when it was stored.
ALTER TABLE latest_readings ADD COLUMN quality text NOT NULL DEFAULT 'good'
  CHECK (quality IN ('good', 'stale', 'offline', 'no_data'));
ALTER TABLE latest_readings ALTER COLUMN value DROP NOT NULL;
ALTER TABLE latest_readings ADD COLUMN last_good_value double precision;
ALTER TABLE latest_readings ADD COLUMN last_good_at timestamptz;
UPDATE latest_readings SET last_good_value = value, last_good_at = recorded_at;

-- Each site's state as of the latest successful poll. last_update_changed_at
-- (our clock) is when the site's own lastUpdateUtc last moved — the
-- "unchanged for longer than the limit" stale check needs it across polls.
CREATE TABLE site_status (
  site_id                 text PRIMARY KEY,
  quality                 text NOT NULL CHECK (quality IN ('good', 'stale', 'offline', 'no_data')),
  api_status              text,
  last_update_utc         timestamptz,
  last_update_changed_at  timestamptz,
  age_seconds             integer,
  stale_limit_seconds     integer NOT NULL,
  checked_at              timestamptz NOT NULL,
  last_good_at            timestamptz
);

-- readings_valid: comm_fail now also covers every reading that is not good,
-- so rollups, reports and the archive's flag skip (and count) them with no
-- other change. The old "0 while its RTU reports 0" rule is kept.
CREATE OR REPLACE VIEW readings_valid AS
SELECT r.parameter_id, r.value, r.recorded_at,
       (r.quality <> 'good' OR r.value IS NULL OR (r.value = 0 AND s.value = 0)) IS TRUE AS comm_fail,
       r.quality
FROM readings_raw r
LEFT JOIN readings_raw s
  ON s.parameter_id = reading_rtu_param(r.parameter_id) AND s.recorded_at = r.recorded_at;
