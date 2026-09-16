-- One-time: link the photos you picked to your existing item types.
-- The image files themselves already live under public/uploads/item-photos/
-- in this project folder (same place the admin upload button saves to).
--
-- Run this once against your database:
--   psql "$DATABASE_URL" -f db/migrations/013_set_default_catalog_photos.sql
--
-- Safe to re-run any time - it only touches rows matching these names, and
-- you can always overwrite a photo later from Admin Console → Inventory →
-- Item Types → Upload photo, no SQL needed after this first time.

UPDATE item_types
SET image_url = '/uploads/item-photos/table-6ft-lifetime.jpg'
WHERE name ILIKE '%6ft%table%';

UPDATE item_types
SET image_url = '/uploads/item-photos/table-4ft-lifetime.jpg'
WHERE name ILIKE '%4ft%table%';

UPDATE item_types
SET image_url = '/uploads/item-photos/monoblock-chair-classic101.webp'
WHERE name ILIKE '%monoblock%chair%' OR name ILIKE '%chair%';
