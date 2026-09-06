-- Delivery route optimization (Section: Quick Wins / Big Builds — Route
-- Optimization). Adds a per-job stop order so an admin can plan an
-- efficient delivery run for a given day and staff member, and the
-- delivery staff app can show jobs in that order instead of just by
-- start_time.
--
-- route_sequence is NULL until an admin computes/saves a route for that
-- staff member's day; the delivery app falls back to sorting by
-- start_time when it's NULL (unchanged behavior for anyone who never
-- uses this feature).
ALTER TABLE booking_staff ADD COLUMN IF NOT EXISTS route_sequence INT;

COMMENT ON COLUMN booking_staff.route_sequence IS
  'Stop order (1, 2, 3...) within this staff member''s route for the booking''s event_date. Set by POST /staff/route/save. NULL = no route planned yet, falls back to start_time ordering.';
