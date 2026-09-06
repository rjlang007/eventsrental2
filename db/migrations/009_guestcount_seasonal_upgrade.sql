-- Migration: upgrades to guest-count suggestion rules and seasonal/peak
-- pricing surcharges (Phase 3 refinements).
--
-- Guest-count suggestion rules gain:
--   1. minimum_quantity — a floor so a suggestion never drops below a
--      sensible baseline even for tiny guest counts (e.g. always suggest
--      at least 1 tent regardless of ratio math).
--   2. buffer_quantity — a flat number of extra units always added on top
--      of the ratio math (e.g. "+2 spare chairs"), for damage/breakage
--      margin. Applied AFTER the ceil() rounding, so it's always a clean
--      add-on, not folded into the rounding.
--   3. notes — free-text admin context (e.g. "matches our 8-seat rounds").
--
-- Seasonal / peak pricing rules gain:
--   4. surcharge_type — 'percent' (existing behavior, % of item subtotal)
--      or 'flat' (a fixed peso amount regardless of subtotal size, useful
--      for e.g. a flat "holiday rush fee").
--   5. surcharge_amount — the flat-peso value, used when surcharge_type =
--      'flat'. surcharge_percent is used when surcharge_type = 'percent'.
--   6. When more than one active rule matches a date, the rule whose
--      COMPUTED surcharge is largest for that booking's subtotal wins
--      (not just the highest percent) — enforced in code
--      (services/pricing.js), since comparing a flat amount against a
--      percent requires knowing the subtotal first.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/009_guestcount_seasonal_upgrade.sql

ALTER TABLE guest_count_rules ADD COLUMN IF NOT EXISTS minimum_quantity INT NOT NULL DEFAULT 0;
ALTER TABLE guest_count_rules ADD COLUMN IF NOT EXISTS buffer_quantity INT NOT NULL DEFAULT 0;
ALTER TABLE guest_count_rules ADD COLUMN IF NOT EXISTS notes TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'guest_count_rules_minimum_quantity_check'
  ) THEN
    ALTER TABLE guest_count_rules ADD CONSTRAINT guest_count_rules_minimum_quantity_check CHECK (minimum_quantity >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'guest_count_rules_buffer_quantity_check'
  ) THEN
    ALTER TABLE guest_count_rules ADD CONSTRAINT guest_count_rules_buffer_quantity_check CHECK (buffer_quantity >= 0);
  END IF;
END $$;

ALTER TABLE seasonal_pricing_rules ADD COLUMN IF NOT EXISTS surcharge_type TEXT NOT NULL DEFAULT 'percent';
ALTER TABLE seasonal_pricing_rules ADD COLUMN IF NOT EXISTS surcharge_amount NUMERIC NOT NULL DEFAULT 0;

-- surcharge_percent was NOT NULL + CHECK(> 0) before; a 'flat' rule can
-- legitimately have surcharge_percent = 0, so relax that check and add an
-- either/or constraint instead.
ALTER TABLE seasonal_pricing_rules ALTER COLUMN surcharge_percent SET DEFAULT 0;
ALTER TABLE seasonal_pricing_rules ALTER COLUMN surcharge_percent DROP NOT NULL;
UPDATE seasonal_pricing_rules SET surcharge_percent = 0 WHERE surcharge_percent IS NULL;
ALTER TABLE seasonal_pricing_rules ALTER COLUMN surcharge_percent SET NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'seasonal_pricing_rules_surcharge_percent_check'
  ) THEN
    ALTER TABLE seasonal_pricing_rules DROP CONSTRAINT seasonal_pricing_rules_surcharge_percent_check;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'seasonal_pricing_rules_type_check'
  ) THEN
    ALTER TABLE seasonal_pricing_rules ADD CONSTRAINT seasonal_pricing_rules_type_check CHECK (surcharge_type IN ('percent', 'flat'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'seasonal_pricing_rules_value_check'
  ) THEN
    ALTER TABLE seasonal_pricing_rules ADD CONSTRAINT seasonal_pricing_rules_value_check CHECK (
      (surcharge_type = 'percent' AND surcharge_percent > 0) OR
      (surcharge_type = 'flat' AND surcharge_amount > 0)
    );
  END IF;
END $$;

-- Snapshot which surcharge_type/amount a booking actually used, same
-- freeze-at-creation pattern as seasonal_surcharge_percent already has.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS seasonal_surcharge_type TEXT DEFAULT 'percent';
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS seasonal_surcharge_rule_name TEXT;
