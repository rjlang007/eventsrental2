-- Migration: turns guest-count rules into a real capacity-planning tool,
-- not just a ratio calculator.
--
-- Adds ONE new optional column:
--   space_sqm_per_unit - how much floor space one unit of this item type
--   needs when set up (table + chairs + walking room around it, a tent's
--   footprint, etc). Optional/nullable - leave it blank for item types
--   where floor space isn't the limiting factor (linens, centerpieces,
--   speakers...). When set, it powers two new things computed in
--   services/capacity.js (no new tables needed for this part):
--     1. "80 guests needs about 62 sqm of setup space" - forward, from
--        guest count to space required.
--     2. "This 100 sqm venue can comfortably fit about 130 guests" -
--        reverse, from available venue space to a guest ceiling.
--
-- The other half of "complete data" - "how many guests can we ACTUALLY
-- serve right now given what's in stock" - needs no new column at all.
-- It's computed live in services/capacity.js from inventory_units.status
-- and (when a date is given) the existing check_item_availability()
-- function from migration 001, so a rule's suggested quantity is always
-- checked against real stock, not just abstract ratio math.
--
-- Run this once:
--   psql $env:DATABASE_URL -f db/migrations/010_guestcount_capacity_and_space.sql

ALTER TABLE guest_count_rules ADD COLUMN IF NOT EXISTS space_sqm_per_unit NUMERIC;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'guest_count_rules_space_sqm_check'
  ) THEN
    ALTER TABLE guest_count_rules ADD CONSTRAINT guest_count_rules_space_sqm_check
      CHECK (space_sqm_per_unit IS NULL OR space_sqm_per_unit > 0);
  END IF;
END $$;
