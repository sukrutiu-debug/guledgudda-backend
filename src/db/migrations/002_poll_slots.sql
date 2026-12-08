-- Stage 3: one poll per time slot, whoever triggers it.
--
-- slot_start = the poll's time floored to POLL_INTERVAL_MS (e.g. 07:05:00 for
-- anything from 07:05:00 to 07:09:59 with a 5-minute interval). The poll job
-- claims its slot by inserting this row FIRST; the UNIQUE index makes a second
-- claim for the same slot fail — so two instances, or a timer and an HTTP
-- trigger firing together, can never both poll the same slot.
-- Rows from before this migration keep slot_start NULL (NULLs never clash).
ALTER TABLE api_responses ADD COLUMN slot_start timestamptz;
CREATE UNIQUE INDEX api_responses_slot_start_key ON api_responses (slot_start);

-- How many fetch attempts the poll took (1, or 2 when the retry was needed).
-- 0 = claimed but never completed (the process stopped mid-poll).
ALTER TABLE api_responses ADD COLUMN attempts integer NOT NULL DEFAULT 1;
