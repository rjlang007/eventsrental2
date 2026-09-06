-- Migration: deposit/payment auto-close after the damage-report window
-- (Phase 2, item #6)
--
-- Context: this business doesn't actually collect a damage/security
-- deposit (business_settings.damage_deposit_amount is kept at 0 by
-- design — see migration/schema comments), so there is no deposit to
-- "auto-refund." What this migration adds instead: once a booking is
-- marked 'completed', if no damage report gets filed against it within a
-- configurable window (default 48 hours), the system automatically marks
-- that booking's damage-report window as closed — a clear, hands-off
-- signal to admin that the booking is fully settled and no damage claim
-- is coming, instead of that judgment call staying open-ended/manual
-- forever.
--
-- Adds:
--   1. bookings.completed_at — timestamp set the moment a booking's
--      status transitions to 'completed' (routes/bookings.js). Did not
--      exist before; needed to measure "X hours since return." NULL for
--      any booking completed before this migration ran — those are
--      intentionally left alone by the auto-close job rather than
--      guessed at.
--   2. bookings.damage_window_closed_at — set once by the auto-close
--      job (services/damage-window.js) or by an admin's manual
--      "close now" override. NULL means still open/pending.
--   3. business_settings.damage_report_window_hours — admin-configurable
--      "X hours" cutoff, alongside the other deposit/refund numbers in
--      Settings > Terms & Deposits. Default 48h.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/006_damage_window_autoclose.sql

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS completed_at TIMESTAMP;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS damage_window_closed_at TIMESTAMP;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS damage_report_window_hours NUMERIC DEFAULT 48;
