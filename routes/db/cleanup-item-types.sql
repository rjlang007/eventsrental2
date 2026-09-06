-- One-time cleanup (not a schema migration). Run AFTER
-- db/migrations/008_item_type_active.sql.
--
-- 1. Deletes the unused duplicate item_types rows (ids 1-4: old-naming
--    "6ft Table"/"4ft Table"/"Chair" plus "Tent") — confirmed safe via a
--    prior diagnostic: 0 inventory_batches and 0 booking_items reference
--    any of them. The real, in-use rows are "6ft Table (Lifetime
--    foldable)", "4ft Table (Lifetime foldable)", and "Monoblock Chair",
--    which already carry real stock.
-- 2. Sets the real per-day rates on those real rows.
-- 3. Deletes 10 excess chair units (system had 30, you actually own 20).
--    Only removes units still 'available' (never a rented/out one), and
--    only the 10 most-recently-added, so any older/still-in-service chair
--    stays put. Chair had 0 bookings ever, so this is fully safe.
-- 4. Resyncs inventory_batches.quantity for every chair batch to match its
--    actual remaining unit count, since quantity is a stored total (used
--    by the availability calculation) rather than something automatically
--    derived from inventory_units.
--
-- Run once:
--   psql $env:DATABASE_URL -f db/cleanup-item-types.sql

BEGIN;

-- 1. Remove the unused duplicates (Tent, old-naming Chair/4ft/6ft Table).
DELETE FROM item_types WHERE id IN (1, 2, 3, 4);

-- 2. Real rates on the actual, in-use rows.
UPDATE item_types SET base_rental_rate = 12  WHERE name = 'Monoblock Chair';
UPDATE item_types SET base_rental_rate = 100 WHERE name = '4ft Table (Lifetime foldable)';
UPDATE item_types SET base_rental_rate = 130 WHERE name = '6ft Table (Lifetime foldable)';

-- 3. Delete 10 excess chair units (most-recently-added, still available).
DELETE FROM inventory_units
WHERE id IN (
  SELECT u.id
  FROM inventory_units u
  JOIN inventory_batches b ON b.id = u.batch_id
  JOIN item_types it ON it.id = b.item_type_id
  WHERE it.name = 'Monoblock Chair'
    AND u.status = 'available'
  ORDER BY u.id DESC
  LIMIT 10
);

-- 4. Resync each remaining chair batch's stored quantity to its actual
--    unit count, so availability math (which sums inventory_batches.quantity)
--    stays accurate.
UPDATE inventory_batches b
SET quantity = (SELECT COUNT(*) FROM inventory_units u WHERE u.batch_id = b.id)
WHERE b.item_type_id = (SELECT id FROM item_types WHERE name = 'Monoblock Chair');

COMMIT;

-- Sanity check — should show exactly 3 rows: chair @ ₱12 w/ 20 units,
-- 4ft table @ ₱100 w/ 2 units, 6ft table @ ₱130 w/ 4 units.
SELECT
    it.id, it.name, it.base_rental_rate, it.is_active,
    COALESCE(SUM(b.quantity), 0) AS total_stock_qty
FROM item_types it
LEFT JOIN inventory_batches b ON b.item_type_id = it.id
GROUP BY it.id, it.name, it.base_rental_rate, it.is_active
ORDER BY it.id;