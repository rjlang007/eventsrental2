-- Migration: seasonal / peak pricing surcharges (Phase 2, item #5)
--
-- Adds:
--   1. seasonal_pricing_rules - named date ranges (e.g. "Wedding Season",
--      "Christmas/New Year") with a surcharge % applied on top of the item
--      rental subtotal for any booking whose event_date falls inside the
--      range. Deliberately does NOT surcharge add-ons or delivery fees -
--      peak demand is on the actual tables/chairs inventory, not the
--      extras layered on top.
--   2. If a customer's event_date falls inside more than one active rule's
--      range (e.g. "Wedding Season" overlapping "Christmas Week"), only the
--      HIGHEST surcharge_percent applies - not both stacked. This is
--      enforced in code (services/pricing.js), not the DB, since it needs
--      a MAX() over whichever rules match a given date.
--   3. bookings.seasonal_surcharge_percent / seasonal_surcharge_amount -
--      snapshotted onto the booking at creation time, same pattern as
--      rate_used and terms_snapshot elsewhere in this schema. This means
--      editing or deleting a seasonal rule later never changes the total
--      of a booking that already used it.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/005_seasonal_pricing.sql

CREATE TABLE IF NOT EXISTS seasonal_pricing_rules (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    surcharge_percent NUMERIC NOT NULL CHECK (surcharge_percent > 0),
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMP DEFAULT now(),
    CHECK (end_date >= start_date)
);

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS seasonal_surcharge_percent NUMERIC DEFAULT 0;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS seasonal_surcharge_amount NUMERIC DEFAULT 0;
