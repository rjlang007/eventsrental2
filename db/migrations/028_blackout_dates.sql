-- Migration: blackout dates (maintenance/holidays/owner unavailability)
--
-- Adds blackout_dates — admin-defined date ranges during which NO new
-- booking may be placed, independent of item-level stock availability
-- (check_item_availability()/services/availability.js still governs
-- whether specific ITEMS are free on a given date; this is a business-wide
-- "we're closed" switch on top of that, e.g. a warehouse move, a company
-- holiday, or a stretch reserved for fleet maintenance).
--
-- Modeled closely on seasonal_pricing_rules (same admin-editable date-range
-- + is_active pattern) so the admin UI and validation logic could reuse
-- that CRUD shape almost exactly — see routes/settings.js.
--
-- Enforcement: a customer-submitted booking (POST /bookings) whose
-- event_date falls inside an ACTIVE blackout range is rejected with 409
-- before any availability/stock checks run — see services/pricing.js
-- getBlackoutConflict() and routes/bookings.js. Admin-created bookings
-- (booking on a customer's behalf) are allowed to override a blackout
-- date, same as they already bypass the T&Cs-acceptance and
-- email-verification checks, since the admin is making a deliberate
-- exception rather than a customer self-serving around a closure.
--
-- Run this once against your existing database:
--   psql "$DATABASE_URL" -f db/migrations/028_blackout_dates.sql

CREATE TABLE IF NOT EXISTS blackout_dates (
    id SERIAL PRIMARY KEY,
    reason TEXT NOT NULL,           -- shown to admins on the list; e.g. "Warehouse inventory count"
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    is_active BOOLEAN DEFAULT true, -- deactivate instead of delete to keep history (e.g. reuse next year)
    created_by INT REFERENCES owners(id),
    created_at TIMESTAMP DEFAULT now(),
    CHECK (end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS idx_blackout_dates_range ON blackout_dates (start_date, end_date) WHERE is_active = true;
