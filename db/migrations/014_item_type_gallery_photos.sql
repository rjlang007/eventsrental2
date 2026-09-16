-- Migration: multi-photo carousel for the customer-facing catalog
--
-- item_types.image_url (added in 012) only ever held ONE photo per item.
-- This adds a proper gallery table so each item type can show several
-- photos (a mix of clean product shots and real photos of your own
-- stock) as a swipeable carousel in the catalog, without touching or
-- removing the existing single-photo column - it's still used as the
-- fallback/cover photo for anything that has no gallery rows yet.
--
-- Run this once against your existing database:
--   psql "$DATABASE_URL" -f db/migrations/014_item_type_gallery_photos.sql

CREATE TABLE IF NOT EXISTS item_type_photos (
    id            SERIAL PRIMARY KEY,
    item_type_id  INT REFERENCES item_types(id) ON DELETE CASCADE,
    image_url     TEXT NOT NULL,
    sort_order    INT NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_item_type_photos_item_type_id
    ON item_type_photos(item_type_id);

-- One-time: link the extra photos you picked (in addition to each item's
-- existing cover photo from migration 013). The files themselves already
-- live under public/uploads/item-photos/ in this project folder.
--
-- Safe to re-run any time - it skips an item type if it already has
-- gallery rows, so re-running won't create duplicates. To change photos
-- later, just delete rows from item_type_photos (or add an admin UI for
-- it) - no need to touch this file again.

INSERT INTO item_type_photos (item_type_id, image_url, sort_order)
SELECT it.id, v.image_url, v.sort_order
FROM item_types it
JOIN (VALUES
    ('%6ft%table%', '/uploads/item-photos/table-6ft-folded-profile.jpg', 1),
    ('%6ft%table%', '/uploads/item-photos/table-6ft-open-and-folded.jpg', 2),
    ('%6ft%table%', '/uploads/item-photos/table-6ft-actual-stock.jpg', 3),
    ('%4ft%table%', '/uploads/item-photos/table-4ft-straight-on.jpg', 1),
    ('%monoblock%chair%', '/uploads/item-photos/chair-classic101-back.jpg', 1),
    ('%monoblock%chair%', '/uploads/item-photos/chair-actual-stock.jpg', 2)
) AS v(name_pattern, image_url, sort_order)
  ON it.name ILIKE v.name_pattern
WHERE NOT EXISTS (
    SELECT 1 FROM item_type_photos existing WHERE existing.item_type_id = it.id
);
