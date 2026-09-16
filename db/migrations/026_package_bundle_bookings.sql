-- Migration 026: bookable package bundles at a fixed price.
--
-- Migration 004 added `packages` / `package_items` as a "convenience
-- shortcut" only - applying a package just pre-filled the itemized cart,
-- and the customer was still charged per-item rates (package_price was
-- explicitly a reference/marketing figure, never the amount actually
-- billed). This migration turns packages into real bookable bundles:
-- a customer can now order N sets of "1x 6ft Table + 6x Chairs" and be
-- charged package_price × N flat, instead of the sum of each item's rate.
--
-- Adds:
--   1. booking_packages - one row per package bundle added to a booking
--      (booking_id, which package, how many sets, and a SNAPSHOT of the
--      name/unit price at booking time - same pattern as
--      bookings.terms_snapshot / payment_qr_* columns elsewhere in this
--      schema, so a later edit to the package's name or price never
--      retroactively changes what an existing booking shows it was
--      charged).
--   2. booking_items.booking_package_id - nullable FK tagging which
--      booking_packages row (if any) generated that item line. Items
--      tagged this way still represent real inventory allocations
--      (batch_id, quantity - used for availability/inventory tracking
--      exactly like a normal line item) but their rate_used is
--      informational only; the actual charge for that item is already
--      included in booking_packages.line_total, so routes/bookings.js
--      and services/quotation.js must NOT add rate_used × quantity for
--      these lines into the booking subtotal (that would double-charge).
--
-- A package can still be used the old way (as a cart-fill shortcut) if
-- it has no package_price set - see routes/bookings.js / public/app.js.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/026_package_bundle_bookings.sql

CREATE TABLE IF NOT EXISTS booking_packages (
    id SERIAL PRIMARY KEY,
    booking_id INT REFERENCES bookings(id) ON DELETE CASCADE,
    package_id INT REFERENCES packages(id) ON DELETE SET NULL, -- SET NULL, not blocked: an
                                                                 -- admin deleting/renaming a
                                                                 -- package later must not
                                                                 -- affect past bookings.
    package_name TEXT NOT NULL,   -- snapshot of packages.name at booking time
    quantity INT NOT NULL CHECK (quantity > 0),      -- how many sets of this bundle
    unit_price NUMERIC NOT NULL CHECK (unit_price >= 0), -- snapshot of packages.package_price
    line_total NUMERIC NOT NULL,  -- unit_price * quantity, stored (not recomputed) for the
                                   -- same "never drifts" reason as the snapshot columns above
    created_at TIMESTAMP DEFAULT now()
);

ALTER TABLE booking_items
    ADD COLUMN IF NOT EXISTS booking_package_id INT REFERENCES booking_packages(id) ON DELETE SET NULL;
