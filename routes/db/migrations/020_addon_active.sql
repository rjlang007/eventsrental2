-- Migration: enable/disable toggle for add-ons (Table Skirting, Elastic
-- Table Cover, Rectangular Elastic Tablecloth, etc.) without deleting them.
--
-- Mirrors db/migrations/008_item_type_active.sql for item_types. Disabled
-- add-ons:
--   - disappear from the public/customer "Add-ons (optional)" picker
--     (GET /settings/addons)
--   - are rejected if a booking is created referencing them (routes/bookings.js)
--   - are excluded from live quotes (services/quotation.js)
-- but stay fully visible to admin (GET /settings/addons/all) so they can be
-- re-enabled anytime. Past bookings/receipts referencing a since-disabled
-- add-on are unaffected - rate_used is already frozen per-booking.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/020_addon_active.sql

ALTER TABLE addons ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true;
