-- Migration 002: turnaround buffer for same-day item reuse.
-- Adds a configurable buffer (minutes) applied after a booking's end_time
-- before that item is considered available again - covers pickup/return
-- travel time and cleaning, per business_settings' existing single-row pattern.
--
-- Run once:
--   psql -U postgres -d rental_system -f db/migrations/002_turnaround_buffer.sql

ALTER TABLE business_settings
    ADD COLUMN IF NOT EXISTS turnaround_buffer_minutes INT DEFAULT 60;

COMMENT ON COLUMN business_settings.turnaround_buffer_minutes IS
  'Minutes added after a booking''s end_time before the item is considered available again - covers driver travel back and cleaning. Applies to same-day turnover checks in services/availability.js.';