-- Migration: QR tags for count-out (loading the truck) / count-in (return)
--
-- inventory_units already has a unique unit_code (e.g. 'CHAIR-0042') from
-- the original schema — this migration doesn't need to add that. What's
-- missing is somewhere to record *which physical units* were scanned out
-- for a given booking and scanned back in, so a delivery crew can print/
-- stick a QR label (encoding unit_code) on each chair/table and use a
-- phone camera to check items off a job instead of hand-counting, and so
-- admins can see at a glance if fewer units came back than went out.

CREATE TABLE IF NOT EXISTS unit_scan_events (
    id SERIAL PRIMARY KEY,
    booking_id INT NOT NULL REFERENCES bookings(id),
    inventory_unit_id INT NOT NULL REFERENCES inventory_units(id),
    direction TEXT NOT NULL CHECK (direction IN ('out', 'in')), -- 'out' = loaded for delivery, 'in' = returned
    scanned_by_staff_id INT REFERENCES staff(id),
    scanned_at TIMESTAMP NOT NULL DEFAULT now(),
    -- Prevents scanning the exact same unit in the exact same direction
    -- twice for one booking (e.g. bumping the phone against the same tag
    -- twice shouldn't double-count it).
    UNIQUE (booking_id, inventory_unit_id, direction)
);

CREATE INDEX IF NOT EXISTS idx_unit_scan_events_booking ON unit_scan_events(booking_id);

-- Convenience view: per booking, expected quantity (from booking_items,
-- summed by item_type) vs how many distinct units were actually scanned
-- out and scanned back in. Used by GET /staff/jobs/:bookingId/scan-summary
-- to flag shortfalls (e.g. 5 chairs expected, only 4 scanned back in).
CREATE OR REPLACE VIEW booking_scan_summary AS
SELECT
    bi.booking_id,
    bi.item_type_id,
    it.name AS item_type_name,
    SUM(bi.quantity) AS expected_quantity,
    COUNT(DISTINCT CASE WHEN use_out.direction = 'out' THEN use_out.inventory_unit_id END) AS scanned_out_count,
    COUNT(DISTINCT CASE WHEN use_in.direction = 'in' THEN use_in.inventory_unit_id END) AS scanned_in_count
FROM booking_items bi
JOIN item_types it ON it.id = bi.item_type_id
LEFT JOIN inventory_units iu_all ON iu_all.batch_id = bi.batch_id
LEFT JOIN unit_scan_events use_out
    ON use_out.booking_id = bi.booking_id AND use_out.direction = 'out'
    AND use_out.inventory_unit_id IN (SELECT id FROM inventory_units WHERE batch_id = bi.batch_id)
LEFT JOIN unit_scan_events use_in
    ON use_in.booking_id = bi.booking_id AND use_in.direction = 'in'
    AND use_in.inventory_unit_id IN (SELECT id FROM inventory_units WHERE batch_id = bi.batch_id)
GROUP BY bi.booking_id, bi.item_type_id, it.name;
