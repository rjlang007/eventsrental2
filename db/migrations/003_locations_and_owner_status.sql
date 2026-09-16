-- Migration: shop location (map pin), delivery radius, and owner active status
--
-- Adds:
--   1. owners.is_active - lets you "remove" a co-owner from FUTURE earnings
--      splits without deleting their row (their past earnings/audit history
--      stays intact, since earnings.owner_id references owners(id)).
--      services/earnings.js only pulls owners WHERE is_active = true when it
--      runs the split on a newly-completed booking - so adding or
--      deactivating an owner takes effect automatically on the very next
--      booking that completes, no code change needed.
--   2. business_settings.business_lat / business_lng / business_address -
--      the shop/warehouse's pinned location, settable from the admin map UI
--      instead of only via BUSINESS_LAT/BUSINESS_LNG in .env. The .env
--      values are still used as a one-time fallback until you save a pin.
--   3. business_settings.max_delivery_radius_km - the delivery perimeter
--      around that pin. Customers whose pinned location falls outside this
--      radius still get a quotation, but it's flagged as outside the normal
--      service area instead of a silent guess.
--
-- Run this once against your existing database:
--   psql "$DATABASE_URL" -f db/migrations/003_locations_and_owner_status.sql

ALTER TABLE owners ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true;

ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS business_lat NUMERIC;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS business_lng NUMERIC;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS business_address TEXT;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS max_delivery_radius_km NUMERIC DEFAULT 20;

-- Backfill business_lat/lng from a pre-existing .env pin if one was already
-- configured, so upgrading doesn't blank out a location you already set.
-- This UPDATE is a no-op if you never had BUSINESS_LAT/BUSINESS_LNG set -
-- edit the two values below to match your .env before running, or just skip
-- this block and set the pin from the admin Settings > Shop Location map
-- instead, which is easier anyway.
-- UPDATE business_settings SET business_lat = <your BUSINESS_LAT>, business_lng = <your BUSINESS_LNG> WHERE id = 1;
