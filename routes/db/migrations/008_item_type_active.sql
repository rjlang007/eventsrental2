-- Migration: enable/disable toggle for item types (catalog categories,
-- e.g. "Monoblock Chair", "6ft Table") without deleting them.
--
-- Context: item_types has no unique constraint on name, which already let
-- duplicate rows accumulate from repeated seed runs. Rather than deleting
-- a category whenever it's temporarily out of stock/unavailable (which
-- would orphan any inventory_batches/booking_items still pointing at it),
-- admin can just flip is_active off. Disabled types:
--   - disappear from the public/customer catalog (GET /inventory/item-types)
--   - are rejected if a booking is created for them (routes/bookings.js)
--   - are excluded from live quotes (services/quotation.js)
-- but stay fully visible to admin (GET /inventory/item-types/all) so they
-- can be re-enabled anytime, and all past bookings/receipts referencing
-- them are completely unaffected either way (rate_used is already frozen
-- per-booking regardless of the type's current active state).
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/008_item_type_active.sql

ALTER TABLE item_types ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true;