-- 019_payment_requires_confirmed_booking.sql
--
-- Hardens the booking-approval gate at the database level: a booking's
-- payment_status may only be 'paid' once its status has actually reached
-- 'confirmed' (or later in the happy-path lifecycle: 'ongoing', 'completed').
-- It can never be 'paid' while still 'inquiry' or 'pending_review' (awaiting
-- admin action), nor once 'rejected'/'cancelled'.
--
-- This is a backstop, not the primary defense - the primary defense is the
-- application-level checks in routes/payments.js (POST /proof) and
-- routes/bookings.js (PATCH /:id/payment), both of which read
-- PAYMENT_ELIGIBLE_STATUSES from utils/bookingStatus.js. This constraint
-- exists so that even a bug, a future direct-SQL script, or a forgotten
-- check in some new code path can't silently produce an inconsistent row.
--
-- Uses NOT VALID + a separate VALIDATE step so applying this to a
-- database that may already contain legacy 'paid' bookings created under
-- the old (pre-hardening) flow doesn't fail outright - it starts
-- enforcing on all new writes immediately, and existing rows can be
-- reviewed/fixed before the VALIDATE step is run.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_paid_requires_confirmed_or_later'
      AND conrelid = 'bookings'::regclass
  ) THEN
    ALTER TABLE bookings
      ADD CONSTRAINT chk_paid_requires_confirmed_or_later
      CHECK (payment_status <> 'paid' OR status IN ('confirmed', 'ongoing', 'completed'))
      NOT VALID;
  END IF;
END $$;

-- Run this once any pre-existing violating rows (if any) have been
-- reviewed and corrected:
--   SELECT id, status, payment_status FROM bookings
--     WHERE payment_status = 'paid' AND status NOT IN ('confirmed', 'ongoing', 'completed');
-- ALTER TABLE bookings VALIDATE CONSTRAINT chk_paid_requires_confirmed_or_later;
