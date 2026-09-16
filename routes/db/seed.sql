-- ============================================================
-- Starting seed data.
-- EVERY number below is a placeholder default, not a locked-in value.
-- Every one of them is editable at any time through the existing API -
-- change it whenever you like, no code changes needed:
--   owners.investment_percent     -> PATCH /owners/:id
--   business_settings.management_fee_percent -> PATCH /settings/business
--   item_types rate/cost          -> PATCH /inventory/item-types/:id
--   delivery_zones                -> POST/PATCH /settings/delivery-zones
--   business_settings (terms)     -> PATCH /settings/business
-- ============================================================

-- *** ACTION NEEDED BEFORE YOU GO LIVE ***
-- investment_percent below is seeded as an EQUAL 3-way split (33/33/34)
-- purely as a placeholder - it is almost certainly not what each of you
-- actually invested. Replace these with each owner's real share of total
-- capital invested (their total ÷ everyone's combined total × 100) via
-- PATCH /owners/:id before accepting real bookings, since this % drives
-- every future payout.
-- WHERE NOT EXISTS guards below make this file safe to re-run: none of
-- these tables have a UNIQUE constraint on name, so without the guard a
-- second run would silently insert duplicate rows (not an error you'd
-- notice - just doubled owners/item types/etc.). If you've already edited
-- these rows via the admin UI, re-running is still a no-op since the
-- match is on name, not exact values.
-- *** UPDATE (this session) ***
-- The 33/33/34 placeholder below has been superseded - real investment %s
-- are now set for the two actual owners (Randall and Therese), computed
-- from actual capital invested: Randall ₱17,400 + Therese ₱4,400 = ₱21,800
-- total; each owner's % = their capital ÷ ₱21,800 × 100.
--   Randall: 17,400 / 21,800 = 79.82%
--   Therese:  4,400 / 21,800 = 20.18%
-- These two numbers sum to exactly 100.00%, so no further rebalancing is
-- needed right now. If a new investor comes in, add them via POST /owners
-- (or the admin Settings > Earnings tab) with their own investment_percent,
-- and rebalance everyone's % back to a 100% total - the admin UI already
-- warns you if active owners' %s don't sum to 100.
--
-- NOTE: this seed file only affects a FRESH database (fields are only
-- inserted WHERE NOT EXISTS by name). Since Randall/Mother/Wife rows
-- already exist in the already-running local database, this file alone
-- will not fix that DB - see db/set-real-owners.sql for a one-time script
-- that updates the existing rows.
INSERT INTO owners (name, investment_percent, contact_info, runs_business)
SELECT * FROM (VALUES
    ('Randall', 79.82, NULL::text, true),   -- runs_business = true: collects the management_fee_percent
                                             -- (business_settings, default 20%) off the top of every booking,
                                             -- on top of his own investment_percent share below
    ('Therese', 20.18, NULL::text, false)
) AS v(name, investment_percent, contact_info, runs_business)
WHERE NOT EXISTS (SELECT 1 FROM owners WHERE owners.name = v.name);

-- ============================================================
-- Item types - your actual current stock.
-- unit_cost is left NULL where the original purchase price isn't known yet;
-- fill it in via PATCH /inventory/item-types/:id (useful for replacement-
-- cost figures in damage reports, not for the earnings split).
-- ============================================================
INSERT INTO item_types (name, base_rental_rate, unit_cost)
SELECT * FROM (VALUES
    ('6ft Table (Lifetime foldable)', 225, NULL::numeric),  -- placeholder rate - adjust to your market
    ('4ft Table (Lifetime foldable)', 165, NULL::numeric),  -- placeholder rate - adjust to your market
    ('Monoblock Chair', 12, NULL::numeric)                  -- placeholder rate - adjust to your market
) AS v(name, base_rental_rate, unit_cost)
WHERE NOT EXISTS (SELECT 1 FROM item_types WHERE item_types.name = v.name);

-- Your current physical stock, as one batch per item type. owner_id is
-- record-keeping only ("who personally paid for this batch") - it does NOT
-- drive the earnings split anymore (see services/earnings.js). Point each
-- owner_id at whoever actually bought that stock, or leave as Randall's if
-- unsure and correct later.
-- Guarded at the whole-block level (not per-row) since re-running this with
-- per-row NOT EXISTS could still double up inventory_units below. If you
-- need to add more stock later, use POST /inventory/batches instead of
-- re-running this file.
INSERT INTO inventory_batches (owner_id, item_type_id, quantity, cost_per_unit, purchase_date)
SELECT o.id, it.id, v.quantity, NULL, CURRENT_DATE
FROM (VALUES
    ('6ft Table (Lifetime foldable)', 4),
    ('4ft Table (Lifetime foldable)', 2),
    ('Monoblock Chair', 30)
) AS v(item_name, quantity)
JOIN item_types it ON it.name = v.item_name
JOIN owners o ON o.name = 'Randall'
WHERE NOT EXISTS (SELECT 1 FROM inventory_batches);

-- Individually trackable units, so damage/maintenance can be tracked per
-- physical chair/table rather than just as a batch count.
INSERT INTO inventory_units (batch_id, unit_code, status)
SELECT b.id, it.name || '-' || gs.n, 'available'
FROM inventory_batches b
JOIN item_types it ON it.id = b.item_type_id
JOIN LATERAL generate_series(1, b.quantity) AS gs(n) ON true
WHERE NOT EXISTS (SELECT 1 FROM inventory_units);

-- ============================================================
-- Table linens / wedding add-ons - layered onto a table booking, priced per
-- piece per rental. Placeholder rates - adjust via POST/PATCH /settings/addons.
-- ============================================================
INSERT INTO addons (name, rate, owner_id)
SELECT v.name, v.rate, o.id
FROM (VALUES
    ('Rectangular Elastic Tablecloth', 30),
    ('Table Skirting', 80),
    ('Elastic Table Cover (round/fitted)', 30)
) AS v(name, rate)
JOIN owners o ON o.name = 'Randall'
WHERE NOT EXISTS (SELECT 1 FROM addons WHERE addons.name = v.name);

-- ============================================================
-- Delivery zones - Poblacion, Polomolok, South Cotabato pricing.
-- Flat fee per tier (per_km_rate = 0), based on distance from your base:
--   0 - 2.8km  (covers Brgy. Poblacion & Brgy. Cannery)         -> ₱50
--   2.8 - 3.5km (outside Brgy. Poblacion & Brgy. Cannery)        -> ₱70
--   3.5 - 5km                                                    -> ₱100
-- Beyond 5km there is intentionally no zone - GET /settings/delivery-fee
-- and /settings/delivery-quote will correctly report "outside all
-- configured delivery zones" past 5km. Pickup remains free at any distance
-- (fulfillment_method = 'pickup' skips delivery_fee entirely).
-- Set BUSINESS_LAT/BUSINESS_LNG in your .env to Poblacion, Polomolok's
-- coordinates (approx. 6.2196, 125.0693) so /settings/delivery-quote can
-- geocode customer addresses against your actual base.
-- ============================================================
INSERT INTO delivery_zones (zone_name, base_fee, per_km_rate, max_km)
SELECT * FROM (VALUES
    ('Brgy. Poblacion / Brgy. Cannery (0-2.8km)', 50, 0, 2.8),
    ('Outside Poblacion/Cannery (2.8-3.5km)',     70, 0, 3.5),
    ('3.5-5km',                                   100, 0, 5)
) AS v(zone_name, base_fee, per_km_rate, max_km)
WHERE NOT EXISTS (SELECT 1 FROM delivery_zones WHERE delivery_zones.zone_name = v.zone_name);
