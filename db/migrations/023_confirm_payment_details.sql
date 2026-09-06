-- Migration 023: payment details captured at booking confirmation.
--
-- Context: PATCH /bookings/:id/review (admin approve/reject) is the
-- "confirm with payment details" step — when an admin approves a booking,
-- they now also pick which payment_qr_codes row to show the customer and
-- finalize the delivery fee (subtotal/labor_fee were already fixed at
-- booking-creation time; delivery_fee is the one figure admin still needs
-- to confirm, since the address-based estimate at creation may not be
-- final). See routes/bookings.js.
--
-- payment_qr_code_id is a reference for traceability (which QR row admin
-- picked), but the four payment_qr_* columns are a SNAPSHOT of that row's
-- provider/account_name/account_number/image_url taken at confirm time.
-- The booking must keep showing the customer the exact QR/account details
-- they were quoted even if admin later edits or retires that QR code in
-- Settings — which is also why the FK is ON DELETE SET NULL rather than
-- blocking deletion: losing the FK reference is fine, the snapshot columns
-- are what the customer-facing payment summary actually reads from (see
-- public/app.js), never a live join back to payment_qr_codes.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/023_confirm_payment_details.sql

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_qr_code_id INT REFERENCES payment_qr_codes(id) ON DELETE SET NULL;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_qr_provider TEXT;        -- snapshot of payment_qr_codes.provider at confirm time
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_qr_account_name TEXT;    -- snapshot of payment_qr_codes.account_name at confirm time
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_qr_account_number TEXT; -- snapshot of payment_qr_codes.account_number at confirm time
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_qr_image_url TEXT;      -- snapshot of payment_qr_codes.image_url at confirm time
