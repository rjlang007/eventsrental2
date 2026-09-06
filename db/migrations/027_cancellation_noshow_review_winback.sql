-- Migration 027: cancellation/no-show auto-fees + post-event review nudge tracking.
--
-- 1) Cancellation/no-show fees, tied to the EXISTING deposit/refund policy
--    (business_settings.full_refund_days_before). Today, cancelling inside
--    that window just silently withholds the refund (payment_status stays
--    'paid', nothing else happens) — there's no configurable rate and no
--    record of what was kept as a fee vs. what's just uncollected revenue.
--    This adds:
--      - a configurable percentage for each case (default 100, so existing
--        behavior — the full deposit is forfeited — doesn't change until an
--        admin deliberately turns it down)
--      - a place to record the computed amount so it shows up on the
--        booking and in the audit log, not just as an absence of a refund
--    See routes/bookings.js PATCH /:id/status for where this is applied,
--    and routes/settings.js PATCH /business for where admin edits the %.
ALTER TABLE business_settings
  ADD COLUMN IF NOT EXISTS late_cancellation_fee_percent NUMERIC DEFAULT 100, -- % of deposit_paid kept when cancelled inside the full_refund_days_before window
  ADD COLUMN IF NOT EXISTS no_show_fee_percent NUMERIC DEFAULT 100;          -- % of deposit_paid kept when a booking is marked no_show

ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS cancellation_fee_amount NUMERIC DEFAULT 0; -- auto-computed at status-change time; 0 if the cancellation qualified for a full refund

-- 2) Post-event review request nudge tracking. services/review-nudges.js
--    (new) needs to tell "already asked, don't ask again" apart from
--    "never asked yet" without scanning notifications/mail-debug.log for a
--    fuzzy text match.
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS review_requested_at TIMESTAMP;

COMMENT ON COLUMN business_settings.late_cancellation_fee_percent IS 'Percent of deposit_paid forfeited when a booking is cancelled inside the full_refund_days_before window. Default 100 preserves the existing no-refund behavior.';
COMMENT ON COLUMN business_settings.no_show_fee_percent IS 'Percent of deposit_paid forfeited when a booking is marked no_show.';
COMMENT ON COLUMN bookings.cancellation_fee_amount IS 'Amount of the deposit kept as a cancellation/no-show fee, auto-computed at status-change time.';
COMMENT ON COLUMN bookings.review_requested_at IS 'Timestamp the automated post-event review-request nudge was sent. NULL = not sent yet.';

-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/027_cancellation_noshow_review_winback.sql
