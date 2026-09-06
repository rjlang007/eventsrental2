-- Migration: open-ended holds for ongoing (not-yet-returned) bookings
--
-- Context: check_item_availability() (migration 001) and the mirrored
-- query in GET /inventory/availability (routes/inventory.js) both decide
-- whether a unit is "committed" purely from date math — does the
-- requested date fall inside [event_date, event_date + days_rented - 1]?
--
-- That works fine for future/upcoming bookings, but it has a real-world
-- gap: once a booking's originally-scheduled window ends, the date math
-- stops counting it as committed and the item shows as available again —
-- even if the admin hasn't actually gotten the tables/chairs back yet and
-- the booking is still sitting in 'ongoing' status. A late pickup, a
-- client asking to keep items an extra day, or the admin simply not
-- having gotten around to logging the return yet would all silently
-- oversell stock that isn't physically back in the warehouse.
--
-- The actual, authoritative "these units are back" signal already exists
-- in this codebase: PATCH /bookings/:id/status moving a booking to
-- 'completed' is the exact moment inventory_units flip from 'rented' back
-- to 'available' (see routes/bookings.js). So the fix here is: as long as
-- a booking is 'ongoing' (i.e. NOT YET marked 'completed'), it continues
-- to block every date from today onward, regardless of what its original
-- days_rented window said — not just its originally scheduled dates.
-- The moment an admin marks it 'completed' (materials recalled/collected
-- back), it drops out of this clause immediately and the stock reappears
-- as available on the very next availability check.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/033_open_ended_holds_for_ongoing_bookings.sql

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

    -- Quantity already committed by overlapping active bookings, OR by any
    -- 'ongoing' booking that hasn't been marked 'completed' (recalled/
    -- collected) yet — see migration header above for why the latter has
    -- to be open-ended instead of date-bounded.
    SELECT COALESCE(SUM(bi.quantity), 0) INTO committed
    FROM booking_items bi
    JOIN bookings b ON bi.booking_id = b.id
    WHERE bi.item_type_id = p_item_type_id
      AND b.status NOT IN ('rejected', 'cancelled')
      AND (p_exclude_booking_id IS NULL OR b.id != p_exclude_booking_id)
      AND (
        (
          b.event_date <= (p_start_date + (p_days - 1))
          AND (b.event_date + (COALESCE(bi.days_rented, 1) - 1)) >= p_start_date
        )
        OR (b.status = 'ongoing' AND p_start_date >= CURRENT_DATE)
      );

    RETURN total_usable - committed;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION check_item_availability IS
  'Returns remaining bookable quantity of an item_type over [p_start_date, p_start_date + p_days - 1]. Pass p_exclude_booking_id when re-checking an existing booking (e.g. on edit) so it does not double-count against itself. Any booking still in ''ongoing'' status (materials out, not yet marked ''completed''/recalled) blocks every date from today onward regardless of its original days_rented window.';
