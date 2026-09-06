-- Migration: unit condition history, guest-count suggestion rules, and
-- package bundles (Phase 1 of the new-features roadmap)
--
-- Adds:
--   1. 'needs_cleaning' as a valid inventory_units.status value (enforced
--      in code, not a DB constraint — see routes/inventory.js) — a unit
--      returned dirty but not damaged no longer has to be force-fit into
--      'maintenance' or 'damaged'.
--   2. unit_status_history — an audit trail of every status change per
--      physical unit (who changed it, when, old → new, optional notes).
--      audit_log already records a generic entry per change; this table
--      is unit-specific so the admin UI can show "this chair's full
--      history" without filtering audit_log by target_id/table.
--   3. guest_count_rules — "for every event with N guests, suggest
--      ratio_per_guest × N units of this item type" — powers the
--      guest-count → package suggester on the customer booking form.
--   4. packages / package_items — named preset bundles (e.g. "Standard
--      50-pax Package") an admin defines once; the customer booking form
--      can apply one to auto-fill the itemized cart with its item types
--      and quantities. NOTE: this is a convenience shortcut for filling
--      out the cart, not a separate pricing/discount engine — the actual
--      booking total still runs through the existing itemized rate
--      calculation in routes/bookings.js, so package_price below is a
--      reference/marketing price only. If you want a package to be
--      cheaper than the sum of its parts, adjust the item_types' rates
--      or add a manual discount at booking time; this migration does not
--      change the earnings-split or subtotal logic.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/004_condition_history_packages_guestcount.sql

CREATE TABLE IF NOT EXISTS unit_status_history (
    id SERIAL PRIMARY KEY,
    unit_id INT REFERENCES inventory_units(id),
    old_status TEXT,
    new_status TEXT NOT NULL,
    changed_by INT REFERENCES users(id),
    changed_at TIMESTAMP DEFAULT now(),
    notes TEXT
);

CREATE TABLE IF NOT EXISTS guest_count_rules (
    id SERIAL PRIMARY KEY,
    item_type_id INT REFERENCES item_types(id) UNIQUE,
    ratio_per_guest NUMERIC NOT NULL -- e.g. 0.125 = 1 unit per 8 guests, 1.0 = 1 unit per guest
);

CREATE TABLE IF NOT EXISTS packages (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    package_price NUMERIC, -- reference/marketing price only, see note above
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMP DEFAULT now()
);

CREATE TABLE IF NOT EXISTS package_items (
    id SERIAL PRIMARY KEY,
    package_id INT REFERENCES packages(id),
    item_type_id INT REFERENCES item_types(id),
    quantity INT NOT NULL
);
