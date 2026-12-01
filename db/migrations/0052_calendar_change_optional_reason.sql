-- Migration 0052: the reason of a calendar change becomes optional.
--
-- 0041 required every calendar_changes row to carry a 1-2000 char reason, so
-- every manual change, day reconciliation and "keep current" decision forced
-- the user to type one. The reason is now optional: a change without one is
-- stored as NULL. When present it keeps the same 1-2000 char bound.
-- Existing rows already satisfy the new rule; no data is modified.

ALTER TABLE calendar_changes ALTER COLUMN reason DROP NOT NULL;

ALTER TABLE calendar_changes DROP CONSTRAINT IF EXISTS calendar_changes_reason_check;

ALTER TABLE calendar_changes ADD CONSTRAINT calendar_changes_reason_check
  CHECK (reason IS NULL OR char_length(btrim(reason)) BETWEEN 1 AND 2000);
