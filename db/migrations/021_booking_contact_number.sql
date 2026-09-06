-- Migration 021: per-booking contact number snapshot.
--
-- Every booking now captures its own "who do we call to confirm this
-- order" number at submission time, independent of customers.contact_number.
-- A customer's profile number can change (or be blank) after the fact
-- without retroactively changing what's on file for a past order — same
-- snapshot principle already used for terms_snapshot/seasonal_surcharge_*
-- on this table.
--
-- Backfilled from the customer's profile number for any pre-existing rows
-- so historical bookings aren't left with a blank field; new bookings
-- always populate this directly from the checkout form (see the
-- contact_number validation in routes/bookings.js POST /).
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/021_booking_contact_number.sql

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS contact_number TEXT;

UPDATE bookings b
SET contact_number = c.contact_number
FROM customers c
WHERE b.customer_id = c.id
  AND b.contact_number IS NULL
  AND c.contact_number IS NOT NULL;
