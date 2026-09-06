-- Migration 026: add a photo to each package bundle.
-- Safe to re-run: ALTER TABLE ... ADD COLUMN IF NOT EXISTS is idempotent.
--
-- Run this once against your database:
--   psql "$env:DATABASE_URL" -f db/migrations/026_package_photos.sql

ALTER TABLE packages ADD COLUMN IF NOT EXISTS image_url TEXT;
