-- Migration 022: call-confirmation checkpoint on bookings.
--
-- Lightweight log of "did admin actually call the customer to confirm this
-- order before approving it". Nullable/optional by design - nothing else
-- in the schema requires these to be set. Enforcement (if any) lives at
-- the application level: PATCH /bookings/:id/call-confirmation
-- (routes/bookings.js) sets call_confirmed_at, and the admin UI shows a
-- soft warning - not a hard block - if "Approve booking" is clicked before
-- a call has been logged (see public/admin.js).
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/022_call_confirmation.sql

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS call_confirmed_at TIMESTAMP;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS call_notes TEXT;
