-- Migration 020: why a schedule was switched off by the plugin (#62).
-- disabled_reason is NULL for a schedule the user controls, 'container_missing'
-- when the orphan sweep turned it off because its container is gone (it turns
-- back on when the container returns), and 'repeated_failures' when it failed
-- several runs in a row (it never turns back on by itself).
-- consecutive_failures counts runs that ended in 'error' since the last
-- success. A skipped run neither counts nor resets it.
ALTER TABLE schedules ADD COLUMN disabled_reason TEXT;
ALTER TABLE schedules ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
