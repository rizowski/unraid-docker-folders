-- Migration 019: when a container schedule's container was first seen gone.
-- missing_since is the time of the first sweep that found the container name
-- absent from a successful Docker list, and missing_sweeps counts the sweeps
-- that found it absent since. Both reset when the name is seen again. The
-- orphan sweep deletes a schedule only after 24 hours and at least twelve
-- sweeps (#62). A failed Docker list never touches either column.
ALTER TABLE schedules ADD COLUMN missing_since INTEGER;
ALTER TABLE schedules ADD COLUMN missing_sweeps INTEGER NOT NULL DEFAULT 0;
