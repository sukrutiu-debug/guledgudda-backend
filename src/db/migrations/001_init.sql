-- Guledgudda backend schema, PostgreSQL. Applied once by src/db/migrate.js
-- (recorded in schema_migrations). Same tables as the earlier SQLite
-- version (ALARM_TRIGGER_PLAN.md in the original Alnavar project), plus api_responses
-- and the unit / api_response_id columns on readings_raw.
--
-- Every timestamp is timestamptz (an absolute instant, stored as UTC). The
-- server and APIs work in UTC; only the UI converts to local time.

-- One row per poll of the plant API — successful or not.
CREATE TABLE api_responses (
  id           bigserial PRIMARY KEY,
  fetched_at   timestamptz NOT NULL,          -- when the poll started (server clock, UTC)
  ok           boolean     NOT NULL,          -- true = valid snapshot stored
  http_status  integer,                       -- null when no HTTP response (timeout, DNS, refused)
  duration_ms  integer,
  error        text,                          -- why it failed (null when ok)
  raw_json     json,                          -- full body exactly as received, when it parsed as JSON
  raw_body     text                           -- body as received when it did NOT parse (truncated)
);
CREATE INDEX idx_api_responses_fetched_at ON api_responses (fetched_at);

-- One row per parameter per successful poll ("detail" table).
CREATE TABLE readings_raw (
  id               bigserial PRIMARY KEY,
  api_response_id  bigint REFERENCES api_responses (id) ON DELETE SET NULL,  -- null for history imported from SQLite
  parameter_id     text             NOT NULL,   -- parameter key, e.g. "jackwell.level"
  value            double precision NOT NULL,
  unit             text,                        -- as sent by the API ("M", "CUM/HR", ...); null if none
  recorded_at      timestamptz      NOT NULL    -- = api_responses.fetched_at of its poll
);
CREATE INDEX idx_readings_raw_param_time ON readings_raw (parameter_id, recorded_at);
CREATE INDEX idx_readings_raw_time ON readings_raw (recorded_at);
CREATE INDEX idx_readings_raw_response ON readings_raw (api_response_id);

CREATE TABLE readings_hourly (
  id            bigserial PRIMARY KEY,
  parameter_id  text             NOT NULL,
  hour_start    timestamptz      NOT NULL,
  avg_value     double precision NOT NULL,
  min_value     double precision NOT NULL,
  max_value     double precision NOT NULL,
  sample_count  integer          NOT NULL,
  UNIQUE (parameter_id, hour_start)
);

CREATE TABLE latest_readings (
  parameter_id     text PRIMARY KEY,
  value            double precision NOT NULL,
  unit             text,
  recorded_at      timestamptz      NOT NULL,
  api_response_id  bigint REFERENCES api_responses (id) ON DELETE SET NULL
);

CREATE TABLE alarm_rules (
  id                TEXT PRIMARY KEY,
  category          TEXT NOT NULL,
  parameter         TEXT NOT NULL,
  location          TEXT NOT NULL,
  type              TEXT NOT NULL,
  message           TEXT NOT NULL,
  parameter_id      TEXT,
  low_limit         double precision,
  low_limit_reset   double precision,
  high_limit        double precision,
  high_limit_reset  double precision,
  unit              TEXT    NOT NULL,
  enabled           boolean NOT NULL DEFAULT true,
  severity          TEXT,                       -- 'critical' | 'major' | 'minor' | 'info'
  delay_seconds     integer,                    -- "Delay / Debounce"; 0 = immediate
  auto_reset        boolean,
  trigger_text      TEXT,                       -- "Trigger / Condition", sheet wording
  trigger_json      jsonb,                      -- same, structured (AlarmTrigger)
  operator_action   TEXT
);

CREATE TABLE alarm_rule_state (
  rule_id          TEXT PRIMARY KEY REFERENCES alarm_rules (id),
  state            TEXT NOT NULL DEFAULT 'normal',
  pending_since    timestamptz,
  active_alarm_id  bigint
);

CREATE TABLE alarms (
  id               bigserial PRIMARY KEY,
  rule_id          TEXT             NOT NULL REFERENCES alarm_rules (id),
  parameter_id     TEXT             NOT NULL,
  direction        TEXT             NOT NULL,
  value_at_raise   double precision NOT NULL,
  raised_at        timestamptz      NOT NULL,
  cleared_at       timestamptz,
  acknowledged_by  TEXT,
  acknowledged_at  timestamptz,
  comment          TEXT
);
CREATE INDEX idx_alarms_raised ON alarms (raised_at);
CREATE INDEX idx_alarms_active ON alarms (cleared_at);

CREATE TABLE users (
  id             bigserial PRIMARY KEY,
  username       TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  email          TEXT,
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'Active',
  created_at     timestamptz NOT NULL,
  last_login_at  timestamptz
);

-- One-time data changes already applied (see applyDataMigrations in
-- seedAlarmRules.js), so each runs exactly once per database.
CREATE TABLE data_migrations (
  name        TEXT PRIMARY KEY,
  applied_at  timestamptz NOT NULL
);
