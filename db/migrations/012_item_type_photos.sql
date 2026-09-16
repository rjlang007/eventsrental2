-- Migration: product photos for the customer-facing catalog
--
-- Adds item_types.image_url so each rentable item (6ft table, 4ft table,
-- monoblock chair, etc.) can show a real photo in the customer kiosk-style
-- catalog, instead of a generic icon. Nullable - items without a photo
-- fall back to the existing icon automatically, nothing breaks.
--
-- Run this once against your existing database:
--   psql "$DATABASE_URL" -f db/migrations/012_item_type_photos.sql

ALTER TABLE item_types ADD COLUMN IF NOT EXISTS image_url TEXT;
