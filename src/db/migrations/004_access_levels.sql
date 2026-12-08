-- User access levels, user management fields and the audit trail
-- (USER_ACCESS_PLAN.md in the frontend repo).

-- What a user may do: view < edit < acknowledge < admin (each includes the
-- ones before it). `role` stays as a display-only designation (Engineer,
-- Operator, ...) and grants nothing.
ALTER TABLE users ADD COLUMN access_level TEXT;
UPDATE users SET access_level = CASE role
  WHEN 'Administrator' THEN 'admin'
  WHEN 'Engineer'      THEN 'acknowledge'
  WHEN 'Operator'      THEN 'acknowledge'
  WHEN 'Maintenance'   THEN 'edit'
  ELSE 'view'
END;
ALTER TABLE users ALTER COLUMN access_level SET NOT NULL;
ALTER TABLE users ADD CONSTRAINT users_access_level_check
  CHECK (access_level IN ('view', 'edit', 'acknowledge', 'admin'));
ALTER TABLE users ADD CONSTRAINT users_status_check CHECK (status IN ('Active', 'Inactive'));
ALTER TABLE users ALTER COLUMN role DROP NOT NULL;
ALTER TABLE users ADD COLUMN mobile     TEXT;
ALTER TABLE users ADD COLUMN updated_at timestamptz;
-- "Admin" and "admin" are the same account name.
CREATE UNIQUE INDEX users_username_lower ON users (lower(username));

-- Who acknowledged, as an account (acknowledged_by keeps the display name, so
-- history still reads correctly after the account is deleted).
ALTER TABLE alarms ADD COLUMN acknowledged_by_user_id bigint REFERENCES users (id) ON DELETE SET NULL;

-- Who did what, when. username is copied in so entries survive the account
-- being deleted; user_id is NULL for failed logins and CLI changes.
CREATE TABLE audit_log (
  id          bigserial   PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  user_id     bigint,
  username    TEXT        NOT NULL,
  action      TEXT        NOT NULL,
  module      TEXT        NOT NULL,
  target      TEXT,
  details     jsonb       NOT NULL DEFAULT '{}'::jsonb,
  ip_address  TEXT
);
CREATE INDEX idx_audit_log_at ON audit_log (at DESC);
