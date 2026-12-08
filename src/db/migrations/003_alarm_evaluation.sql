-- Stage 4: full alarm evaluation (every rule kind, per-rule delay, auto reset)
-- and editable alarm rules.

-- Alarms keep what the rule said when they were raised, so later edits to a
-- rule (via Settings) don't rewrite history.
ALTER TABLE alarms ADD COLUMN severity        text;          -- rule's Suggested Severity at raise time
ALTER TABLE alarms ADD COLUMN message         text;          -- rule's Alarm Message / Event at raise time
ALTER TABLE alarms ADD COLUMN condition_since timestamptz;   -- when the condition started (raised_at = when its delay ran out)
ALTER TABLE alarms ADD COLUMN cleared_reason  text;          -- 'reset' | 'rule_disabled' | 'rule_changed'
UPDATE alarms a
SET severity = r.severity, message = r.message, condition_since = a.raised_at
FROM alarm_rules r
WHERE r.id = a.rule_id;

-- Non-threshold alarms: "Communication Failure" (AL-1) has no single
-- parameter or value.
ALTER TABLE alarms ALTER COLUMN parameter_id   DROP NOT NULL;
ALTER TABLE alarms ALTER COLUMN value_at_raise DROP NOT NULL;

-- At most one active (uncleared) alarm per rule — enforced by the database,
-- not just by the evaluator's bookkeeping.
CREATE UNIQUE INDEX alarms_one_active_per_rule ON alarms (rule_id) WHERE cleared_at IS NULL;

-- alarm_rule_state now uses direction-free states: every rule has a single
-- direction (or none), so 'pending_low'/'active_high' etc. collapse to
-- 'normal' | 'pending' | 'active'.
UPDATE alarm_rule_state SET state = 'pending' WHERE state LIKE 'pending_%';
UPDATE alarm_rule_state SET state = 'active'  WHERE state LIKE 'active_%';

-- Who last changed a rule through the API (Settings > Alarm Configuration).
ALTER TABLE alarm_rules ADD COLUMN updated_at timestamptz;
ALTER TABLE alarm_rules ADD COLUMN updated_by text;
