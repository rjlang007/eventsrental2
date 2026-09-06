-- One-time data update (not a schema migration — nothing here changes any
-- table structure, so it isn't numbered alongside db/migrations/*.sql).
-- Run this once against your EXISTING local database, which already has
-- Randall/Mother/Wife seeded at a 33/33/34 placeholder split.
--
-- Real numbers, from actual capital invested:
--   Randall: ₱17,400 invested (tables & chairs) -> 17,400 / 21,800 = 79.82%
--   Therese: ₱ 4,400 invested                   ->  4,400 / 21,800 = 20.18%
--   Total invested: ₱21,800  ->  79.82% + 20.18% = 100.00% (balanced)
--
-- What this does:
--   1. Sets Randall's investment_percent to 79.82 (he keeps runs_business
--      = true, so he still collects the management fee on top of this).
--   2. Adds Therese as a new active owner at 20.18%, if she isn't already
--      in the table (safe to re-run).
--   3. Deactivates the placeholder "Mother" and "Wife" owners — kept as
--      rows (not deleted) rather than removed outright, in case any
--      inventory_batches/earnings rows already reference them; inactive
--      owners are automatically excluded from every future booking's
--      earnings split (services/earnings.js only queries is_active
--      owners), so this alone is enough to take them out of the split.
--
-- From now on, adding another investor is just:
--   POST /owners  { name, investment_percent, contact_info }
-- (or admin Settings > Earnings tab > "Add a new owner / investor")
-- and rebalancing everyone's % back to 100 — no code change needed, and
-- the earnings split for every booking completed from that point on
-- picks it up automatically (see services/earnings.js, which reads
-- owners.investment_percent live at the moment each booking completes).
--
-- Run once:
--   psql $env:DATABASE_URL -f db/set-real-owners.sql

UPDATE owners SET investment_percent = 79.82 WHERE name = 'Randall';

INSERT INTO owners (name, investment_percent, contact_info, runs_business, is_active)
SELECT 'Therese', 20.18, NULL, false, true
WHERE NOT EXISTS (SELECT 1 FROM owners WHERE name = 'Therese');

UPDATE owners SET is_active = false WHERE name IN ('Mother', 'Wife');

-- Sanity check — should print exactly 100.00 for active owners' total.
SELECT SUM(investment_percent) AS active_investment_percent_total
FROM owners WHERE is_active = true;
