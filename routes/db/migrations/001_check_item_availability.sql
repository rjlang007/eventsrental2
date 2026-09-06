-- Migration: check_item_availability()
-- Adds a reusable function to compute remaining stock of an item_type
-- for a given date range, accounting for:
--   - physical units removed from the usable pool (damaged/retired)
--   - quantity already committed by other active, overlapping bookings
--
-- "Active" bookings = anything not rejected/cancelled. Inquiry/pending_review
-- bookings still count as committed, since letting two people provisionally
-- hold the same stock defeats the purpose of checking at all.
--
-- Run this once against your rental_system database:
--   psql -U postgres -d rental_system -f db/migrations/001_check_item_availability.sql

CREATE OR REPLACE FUNCTION check_item_availability(
    p_item_type_id INT,
    p_start_date DATE,
    p_days INT,
    p_exclude_booking_id INT DEFAULT NULL
) RETURNS INT AS $$
DECLARE
    total_usable INT;
    committed INT;
BEGIN
    IF p_days < 1 THEN
        RAISE EXCEPTION 'p_days must be >= 1';
    END IF;

    -- Total physical stock still fit to rent (damaged/retired units are
    -- permanently out of the pool regardless of dates; maintenance is not
    -- excluded here on the assumption it's a temporary/current-only state —
    -- adjust if you want maintenance units excluded from future dates too).
    SELECT COUNT(*) INTO total_usable
    FROM inventory_units iu
    JOIN inventory_batches ib ON iu.batch_id = ib.id
    WHERE ib.item_type_id = p_item_type_id
      AND iu.status NOT IN ('damaged', 'retired');

    -- Quantity already committed by overlapping active bookings.
    -- Overlap test: two ranges [a_start, a_end] and [b_start, b_end] overlap
    -- when a_start <= b_end AND b_start <= a_end.
    SELECT COALESCE(SUM(bi.quantity), 0) INTO committed
    FROM booking_items bi
    JOIN bookings b ON bi.booking_id = b.id
    WHERE bi.item_type_id = p_item_type_id
      AND b.status NOT IN ('rejected', 'cancelled')
      AND (p_exclude_booking_id IS NULL OR b.id != p_exclude_booking_id)
      AND b.event_date <= (p_start_date + (p_days - 1))
      AND (b.event_date + (COALESCE(bi.days_rented, 1) - 1)) >= p_start_date;

    RETURN total_usable - committed;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION check_item_availability IS
  'Returns remaining bookable quantity of an item_type over [p_start_date, p_start_date + p_days - 1]. Pass p_exclude_booking_id when re-checking an existing booking (e.g. on edit) so it does not double-count against itself.';