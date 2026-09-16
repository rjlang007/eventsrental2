-- ============================================================
-- Table & Chair Rental Business Management System
-- PostgreSQL Schema - from MASTER-PROMPT Section 7
-- ============================================================

-- People who own the business and share in its profit
-- Split model (Algorithm 5D v2 - investment-based):
--   1. Every completed booking's revenue, minus that booking's operational
--      costs (delivery/labor/fuel/etc.), is one shared pool - NOT divided up
--      by whose stock (batch) happened to fulfill the order.
--   2. The owner flagged runs_business (Randall) takes a flat management
--      fee off the top of that pool (business_settings.management_fee_percent,
--      default 20%) for running day-to-day operations.
--   3. What's left is split among ALL owners - including Randall - by
--      investment_percent, i.e. in proportion to how much capital each
--      person put into the business.
-- investment_percent values across all owners should sum to 100; this is
-- enforced in application code (routes/owners.js), not the schema, since a
-- brief mid-edit imbalance (updating one owner before the other) shouldn't
-- be blocked by the DB.
CREATE TABLE owners (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,             -- e.g. 'Randall', 'Mother', 'Wife'
    investment_percent NUMERIC DEFAULT 0, -- this owner's share of the profit pool, by capital invested
    contact_info TEXT,
    runs_business BOOLEAN DEFAULT false, -- true only for Randall, who collects the
                                          -- management_fee_percent off the top for running operations
    is_active BOOLEAN DEFAULT true  -- false = "removed" as a shareholder/investor. Kept as a soft
                                     -- flag (not a delete) since past earnings rows still reference
                                     -- this owner. services/earnings.js only splits FUTURE completed
                                     -- bookings among is_active owners, so adding or removing an
                                     -- owner here automatically reshapes every booking's split from
                                     -- that point on - no other code change needed.
);

-- Item types (catalog level)
-- base_rental_rate is nullable: a newly added item type (e.g. Tent before
-- its rate is finalized, per Section 10 Open Items) can exist in the catalog
-- before pricing is set, but should be excluded from booking until priced -
-- enforced in application code (routes/bookings.js), not the schema.
CREATE TABLE item_types (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,             -- e.g. '6ft Table', '4ft Table', 'Chair', 'Tent'
    base_rental_rate NUMERIC,
    unit_cost NUMERIC,              -- avg purchase cost, for reference
    image_url TEXT                  -- product photo for the customer kiosk-style catalog (cover/fallback)
);

-- Extra catalog photos per item type, shown as a carousel alongside the
-- single item_types.image_url cover photo. See migration 014.
CREATE TABLE IF NOT EXISTS item_type_photos (
    id            SERIAL PRIMARY KEY,
    item_type_id  INT REFERENCES item_types(id) ON DELETE CASCADE,
    image_url     TEXT NOT NULL,
    sort_order    INT NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A purchase batch (e.g. Mother buys 30 chairs on a date).
-- owner_id here is a RECORD-KEEPING field only - "who personally paid for
-- this batch of stock" - kept for reference/insurance purposes. It no
-- longer determines who gets credited when that stock is rented out; every
-- booking's profit is split by owners.investment_percent instead (see
-- earnings table below and services/earnings.js).
CREATE TABLE inventory_batches (
    id SERIAL PRIMARY KEY,
    owner_id INT REFERENCES owners(id),
    item_type_id INT REFERENCES item_types(id),
    quantity INT NOT NULL,
    cost_per_unit NUMERIC,
    purchase_date DATE
);

-- Individual trackable units (for status/condition tracking)
CREATE TABLE inventory_units (
    id SERIAL PRIMARY KEY,
    batch_id INT REFERENCES inventory_batches(id),
    unit_code TEXT UNIQUE,          -- e.g. 'CHAIR-0042'
    status TEXT DEFAULT 'available' -- available, rented, maintenance, damaged, retired
);

-- Customers
CREATE TABLE customers (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    username TEXT,                  -- optional, self-chosen display name shown
                                     -- alongside the account's email in the UI
                                     -- (see db/migrations/018_customer_username.sql);
                                     -- distinct from `name`, which is the real name
                                     -- used on booking documents/receipts
    contact_number TEXT,
    email TEXT,
    address TEXT,
    latitude NUMERIC,
    longitude NUMERIC,
    loyalty_count INT DEFAULT 0,
    risk_flag TEXT DEFAULT 'none',  -- none, watch, blocked
    internal_notes TEXT,            -- admin-only, never shown to customer
    deleted_at TIMESTAMP            -- RA 10173 (PH Data Privacy Act): soft-delete on a
                                     -- customer's data-deletion request; bookings/earnings
                                     -- tied to them are kept intact for financial/audit history
);

-- Staff and manpower (delivery crew) -- created before bookings/users reference it
CREATE TABLE staff (
    id SERIAL PRIMARY KEY,
    name TEXT,
    contact_number TEXT,
    rate_per_job NUMERIC
);

-- Unified login accounts for all 4 role types
CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    role TEXT NOT NULL,             -- admin, owner, delivery_staff, customer
    linked_owner_id INT REFERENCES owners(id),
    linked_staff_id INT REFERENCES staff(id),
    linked_customer_id INT REFERENCES customers(id),
    email TEXT UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT now(),
    deleted_at TIMESTAMP,
    email_verified_at TIMESTAMP,    -- set once a customer confirms their email
                                     -- (see db/migrations/017_email_verification.sql);
                                     -- NULL for staff/owner/admin accounts, which
                                     -- are created directly by an admin, not self-registered
    profile_picture_url TEXT        -- self-uploaded avatar, any of the 4 role types
                                     -- (see db/migrations/034_profile_pictures.sql);
                                     -- served from /uploads/profile-pictures/, NULL
                                     -- until the account holder uploads one
);

-- Email verification for self-registered (customer) accounts. Mirrors
-- password_reset_tokens below: only a hash of the token is stored, tokens
-- are single-use (used_at) and expire (24h, enforced in application code).
CREATE TABLE IF NOT EXISTS email_verification_tokens (
    id SERIAL PRIMARY KEY,
    user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    expires_at TIMESTAMP NOT NULL,
    used_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_verification_tokens_hash ON email_verification_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_email_verification_tokens_user ON email_verification_tokens(user_id);

-- Bookings
CREATE TABLE bookings (
    id SERIAL PRIMARY KEY,
    customer_id INT REFERENCES customers(id),
    event_date DATE NOT NULL,
    start_time TIME,
    end_time TIME,
    delivery_address TEXT,
    status TEXT DEFAULT 'inquiry',  -- inquiry, pending_review, confirmed, rejected, ongoing, completed, cancelled
    payment_status TEXT DEFAULT 'unpaid', -- unpaid, pending_verification, paid, refund_pending, refunded
    payment_method TEXT,            -- gcash, maya, bank_transfer
    proof_of_payment_url TEXT,
    payment_verified_at TIMESTAMP,
    payment_verified_by INT REFERENCES users(id),
    payment_rejection_note TEXT,
    reviewed_by INT REFERENCES owners(id),  -- who approved/rejected
    review_notes TEXT,              -- admin's reason, internal only
    rejection_note TEXT,            -- admin's reason for PATCH /:id/reject, shown to the customer verbatim
                                     -- (wrapped in warmer copy client-side) - see db/migrations/024_rejection_note.sql
    id_held TEXT,                   -- e.g. 'Driver''s License' - type of ID physically held as collateral, no image stored
    id_held_by INT REFERENCES users(id), -- which staff/admin is holding it
    id_returned BOOLEAN DEFAULT FALSE,   -- true once ID returned to customer after inspection
    fulfillment_method TEXT DEFAULT 'pickup', -- 'delivery' or 'pickup' - pickup is free;
                                               -- the 50% deposit rule only applies to 'delivery'
    delivery_lat NUMERIC,            -- geocoded from delivery_address at booking creation
    delivery_lng NUMERIC,            -- (Nominatim). NULL if geocoding failed/wasn't attempted -
                                      -- the delivery staff map just skips pins it can't place and
                                      -- falls back to the address text; never blocks the booking.
    delivery_safety_status TEXT DEFAULT 'pending', -- pending, safe, unsafe, needs_review
    delivery_safety_notes TEXT,
    delivery_safety_reviewed_at TIMESTAMP,
    delivery_safety_reviewed_by INT REFERENCES users(id),
    subtotal NUMERIC,
    delivery_fee NUMERIC,
    labor_fee NUMERIC,
    deposit_paid NUMERIC,
    damage_deposit NUMERIC,
    late_fee_amount NUMERIC DEFAULT 0,    -- charged on late return; kept 100% by Randall as
                                           -- personal income, NOT part of the investment split
    cleaning_fee_amount NUMERIC DEFAULT 0, -- charged for dirty/stained returns; same as above -
                                            -- Randall's personal income, offsets his own cleaning costs
    total_due NUMERIC,
    created_at TIMESTAMP DEFAULT now(),
    deleted_at TIMESTAMP
);

-- Line items per booking, linked to item types/quantities.
-- batch_id records WHICH physical stock fulfilled this line (for
-- availability/stock-tracking purposes only) - admin/system assigns it at
-- booking time (e.g. FIFO across available batches of that item_type). It
-- no longer feeds the earnings split; see the comment on the earnings
-- table and services/earnings.js for how payouts are actually calculated.
CREATE TABLE booking_items (
    id SERIAL PRIMARY KEY,
    booking_id INT REFERENCES bookings(id),
    item_type_id INT REFERENCES item_types(id),
    batch_id INT REFERENCES inventory_batches(id),
    quantity INT NOT NULL,
    rate_used NUMERIC NOT NULL,
    days_rented INT DEFAULT 1
);

-- Earnings split per owner per booking (auto-calculated by Algorithm 5D v2 -
-- see the comment above the owners table). One booking produces:
--   - one 'investment_share' row per owner (including Randall). For Randall
--     (runs_business = true), this single row carries BOTH his management
--     fee (management_fee_amount) and his own investment share
--     (investment_share_amount) - net_amount is the sum of the two, so his
--     full payout is still just one row, fully broken down.
--   - one 'personal_fee_income' row for Randall only, if the booking had a
--     late_fee_amount or cleaning_fee_amount - these are Randall's personal
--     income (his own time/cost to deal with), never split with co-owners
CREATE TABLE earnings (
    id SERIAL PRIMARY KEY,
    booking_id INT REFERENCES bookings(id),
    owner_id INT REFERENCES owners(id),
    order_gross NUMERIC,              -- the booking's item subtotal (same across every owner's row for this booking)
    operational_cost NUMERIC,         -- delivery_fee + labor_fee + any logged fuel/maintenance/travel expenses for this booking
    adjusted_gross NUMERIC,           -- order_gross - operational_cost = the shared profit pool
    management_fee_percent NUMERIC,   -- the % rate in effect when this row was written (frozen, for audit)
    management_fee_amount NUMERIC DEFAULT 0, -- Randall's off-the-top cut of adjusted_gross; 0 for co-owner rows
    distributable_amount NUMERIC,     -- adjusted_gross - management_fee_amount = what's left to split by investment %
    investment_percent_used NUMERIC,  -- this owner's investment_percent at the time this row was written (frozen, for audit)
    investment_share_amount NUMERIC,  -- distributable_amount * investment_percent_used / 100
    net_amount NUMERIC,               -- what this row's owner actually receives = management_fee_amount + investment_share_amount
    payout_status TEXT DEFAULT 'pending', -- pending, paid
    entry_type TEXT DEFAULT 'investment_share', -- 'investment_share' or 'personal_fee_income'
    explanation TEXT -- plain-English breakdown of how net_amount was calculated, snapshotted at earnings-split time
);

-- Assign staff to bookings, with job-specific rate and live status
CREATE TABLE booking_staff (
    booking_id INT REFERENCES bookings(id),
    staff_id INT REFERENCES staff(id),
    pay_amount NUMERIC,             -- rate for THIS specific job, shown to the staff member
    job_type TEXT,                  -- delivery, pickup, setup, teardown
    job_status TEXT DEFAULT 'assigned', -- assigned, en_route, delivered, picked_up, completed
    proof_photo_url TEXT,
    dropoff_photo_urls JSONB DEFAULT '[]'::jsonb, -- stage-specific proof photos, never overwritten (migration 030)
    dropoff_photo_at TIMESTAMP,
    pickup_photo_urls JSONB DEFAULT '[]'::jsonb,
    pickup_photo_at TIMESTAMP,
    PRIMARY KEY (booking_id, staff_id)
);

-- Real-time chat between customer and admin
CREATE TABLE chat_messages (
    id SERIAL PRIMARY KEY,
    customer_id INT REFERENCES customers(id),
    sender_role TEXT NOT NULL,      -- customer, admin
    sender_user_id INT REFERENCES users(id), -- exactly which login sent this message
                                     -- (see db/migrations/034_profile_pictures.sql);
                                     -- lets the chat UI show that person's own
                                     -- profile picture instead of a generic role icon
    message TEXT,
    sent_at TIMESTAMP DEFAULT now(),
    is_read BOOLEAN DEFAULT FALSE
);

-- Expense / bookkeeping tracking (repairs, fuel, staff pay, etc.)
CREATE TABLE expenses (
    id SERIAL PRIMARY KEY,
    category TEXT,                  -- repair, fuel, staff_pay, replacement, other
    description TEXT,
    amount NUMERIC,
    related_booking_id INT REFERENCES bookings(id),
    owner_id INT REFERENCES owners(id),
    expense_date DATE DEFAULT CURRENT_DATE
);

-- Notifications (booking updates, job assignments, reminders)
CREATE TABLE notifications (
    id SERIAL PRIMARY KEY,
    user_id INT REFERENCES users(id),
    type TEXT,                      -- booking_update, job_assigned, reminder, overdue, chat
    message TEXT,
    is_read BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT now()
);

-- Damage/inspection reports
CREATE TABLE damage_reports (
    id SERIAL PRIMARY KEY,
    booking_id INT REFERENCES bookings(id),
    inventory_unit_id INT REFERENCES inventory_units(id),
    description TEXT,
    charge_amount NUMERIC,
    photo_before_url TEXT,
    photo_after_url TEXT,
    waived BOOLEAN DEFAULT FALSE,        -- admin can log a charge but waive it as a courtesy -
                                          -- the record/amount stays for history, just not billed
    waived_by INT REFERENCES users(id),
    waived_at TIMESTAMP
);

-- Vouchers/loyalty
CREATE TABLE vouchers (
    id SERIAL PRIMARY KEY,
    customer_id INT REFERENCES customers(id),
    code TEXT UNIQUE,
    discount_percent NUMERIC,
    is_used BOOLEAN DEFAULT FALSE,
    expires_at DATE
);

-- Delivery zones and fees
CREATE TABLE delivery_zones (
    id SERIAL PRIMARY KEY,
    zone_name TEXT,                 -- e.g. 'Within 5km', 'Quezon City proper'
    base_fee NUMERIC,
    per_km_rate NUMERIC,
    max_km NUMERIC
);

-- Optional add-ons/bundles (linens, backdrops, sound system, etc.)
CREATE TABLE addons (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    rate NUMERIC,
    owner_id INT REFERENCES owners(id), -- addons can be owned too, same split logic applies
    is_active BOOLEAN DEFAULT true      -- admin can hide/disable without deleting (see migration 020)
);

CREATE TABLE booking_addons (
    booking_id INT REFERENCES bookings(id),
    addon_id INT REFERENCES addons(id),
    quantity INT DEFAULT 1,
    rate_used NUMERIC,
    PRIMARY KEY (booking_id, addon_id)
);

-- Reviews after completed bookings
CREATE TABLE reviews (
    id SERIAL PRIMARY KEY,
    booking_id INT REFERENCES bookings(id),
    customer_id INT REFERENCES customers(id),
    rating INT CHECK (rating BETWEEN 1 AND 5),
    comment TEXT,
    is_published BOOLEAN DEFAULT TRUE,   -- admin moderation: unpublish hides it from the public
                                          -- landing-page feed (GET /loyalty/reviews) without deleting it
    admin_response TEXT,                 -- optional public reply from the business, shown under the review
    moderated_by INT REFERENCES users(id),
    moderated_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT now()
);

-- Post-booking change requests - a customer asking to modify a booking
-- that's already submitted (move the date, add/remove items, change the
-- address, etc.) without just cancelling and rebooking from scratch.
-- Deliberately free-text rather than a structured diff: admin reviews the
-- request and manually applies whatever change is agreed, same as they
-- already do over chat/SMS today - this just gives it a queue and a record.
CREATE TABLE change_requests (
    id SERIAL PRIMARY KEY,
    booking_id INT REFERENCES bookings(id),
    customer_id INT REFERENCES customers(id),
    requested_changes TEXT NOT NULL,
    status TEXT DEFAULT 'pending',       -- pending, approved, rejected
    admin_notes TEXT,
    resolved_by INT REFERENCES users(id),
    resolved_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT now()
);

-- Referral tracking
CREATE TABLE referrals (
    id SERIAL PRIMARY KEY,
    referrer_customer_id INT REFERENCES customers(id),
    referred_customer_id INT REFERENCES customers(id),
    reward_voucher_id INT REFERENCES vouchers(id),
    created_at TIMESTAMP DEFAULT now()
);

-- Audit log - tracks who changed what, critical once multiple people have access
CREATE TABLE audit_log (
    id SERIAL PRIMARY KEY,
    user_id INT REFERENCES users(id),
    action TEXT,                    -- e.g. 'approved_booking', 'changed_price', 'marked_damaged'
    target_table TEXT,
    target_id INT,
    details TEXT,
    created_at TIMESTAMP DEFAULT now()
);

-- Login sessions (if not using a third-party auth provider)
CREATE TABLE sessions (
    id SERIAL PRIMARY KEY,
    user_id INT REFERENCES users(id),
    token TEXT UNIQUE,
    expires_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT now()
);

-- ============================================================
-- Business settings (Section 8 - T&Cs template numbers, admin-editable
-- single-row config so deposit %, damage deposit, late/cleaning fees,
-- and cancellation windows can be finalized without a code change).
-- ============================================================
CREATE TABLE business_settings (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),  -- enforces a single row
    deposit_percent NUMERIC DEFAULT 50,            -- 50% deposit, DELIVERY BOOKINGS ONLY (see
                                                    -- fulfillment_method) and only once Randall
                                                    -- accepts the order - enforced in routes/bookings.js
    damage_deposit_amount NUMERIC DEFAULT 0,        -- no damage deposit is collected - kept at 0 by design
    rental_window_hours NUMERIC DEFAULT 6,          -- standard rental window before late fee kicks in
    late_fee_per_hour NUMERIC DEFAULT 100,          -- Randall's personal income, not split (see earnings table)
    cleaning_fee_per_item NUMERIC DEFAULT 100,      -- Randall's personal income, not split (see earnings table)
    full_refund_days_before INT DEFAULT 1,          -- cancel/reschedule 1+ day before usage/delivery: full refund
    partial_refund_days_before INT DEFAULT 1,       -- kept equal to full_refund_days_before: it's a single
                                                     -- cutoff (1 day out), not a tiered full/partial window
    partial_refund_percent NUMERIC DEFAULT 0,       -- unused while the cutoff is single-tier; inside the
                                                     -- 1-day window there is no refund
    management_fee_percent NUMERIC DEFAULT 20,      -- % Randall takes off the top of each booking's adjusted
                                                     -- gross for running the business, before the investment split
    business_lat NUMERIC,                           -- shop/warehouse pin, set from admin Settings > Shop
    business_lng NUMERIC,                           -- Location map (falls back to BUSINESS_LAT/BUSINESS_LNG
                                                     -- in .env if these are still NULL)
    business_address TEXT,                          -- human-readable label for the pin, admin-entered
    max_delivery_radius_km NUMERIC DEFAULT 20,       -- delivery perimeter around the pin; quotes for
                                                     -- addresses/pins beyond this are flagged, not blocked
    -- Tax/permit registration info (all optional, admin-entered once
    -- registered with DTI/BIR - see db/migrations/016_tax_compliance_fields.sql
    -- for the full explanation). Nothing in the app requires these to be
    -- set; they only affect how printed receipts are labeled.
    registered_business_name TEXT,
    tin TEXT,
    dti_registration_number TEXT,
    bir_cor_number TEXT,
    receipt_authority_number TEXT,
    receipts_are_bir_registered BOOLEAN DEFAULT false,
    next_receipt_number INTEGER DEFAULT 1,
    updated_at TIMESTAMP DEFAULT now()
);
INSERT INTO business_settings (id) VALUES (1);

-- Terms & Conditions acceptance (Section 8 - digital e-signature step).
-- The exact rendered text is snapshotted onto the booking at acceptance
-- time, so what the customer agreed to stays provable even if
-- business_settings numbers change later.
ALTER TABLE bookings ADD COLUMN terms_accepted_at TIMESTAMP;
ALTER TABLE bookings ADD COLUMN terms_snapshot TEXT;

-- ============================================================
-- Indexes (Section 6 - Non-Functional Requirements: Performance)
-- ============================================================
CREATE INDEX idx_bookings_event_date ON bookings(event_date);
CREATE INDEX idx_bookings_status ON bookings(status);
CREATE INDEX idx_bookings_customer ON bookings(customer_id);
CREATE INDEX idx_customers_risk_flag ON customers(risk_flag);
CREATE UNIQUE INDEX idx_customers_username_lower ON customers (LOWER(username)) WHERE username IS NOT NULL;
CREATE INDEX idx_inventory_units_status ON inventory_units(status);
CREATE INDEX idx_inventory_units_batch ON inventory_units(batch_id);
CREATE INDEX idx_inventory_batches_owner ON inventory_batches(owner_id);
CREATE INDEX idx_booking_items_booking ON booking_items(booking_id);
CREATE INDEX idx_earnings_owner ON earnings(owner_id);
CREATE INDEX idx_earnings_booking ON earnings(booking_id);
CREATE INDEX idx_users_email ON users(email);
CREATE INDEX idx_sessions_token ON sessions(token);
CREATE INDEX idx_chat_customer ON chat_messages(customer_id);

-- =====================================================================
-- The section below was appended automatically to keep schema.sql in
-- sync with db/migrations/*.sql. Previously, a fresh `npm run db:setup`
-- (schema.sql + seed.sql only) produced a database MISSING everything
-- added by migrations 001-018 - including whole tables referenced by
-- live code (guest_count_rules, packages, seasonal_pricing_rules,
-- payment_qr_codes, unit_status_history) and columns the booking-
-- creation INSERT depends on (bookings.seasonal_surcharge_*), which is
-- what caused "POST /bookings" to fail with a 500 on a freshly-set-up
-- database. Every statement below is copied verbatim from its migration
-- file and is idempotent (IF NOT EXISTS / safe to re-run), so this is
-- safe to apply even against a database that already has some or all of
-- these migrations applied by hand.
--
-- Going forward: keep adding new migrations to db/migrations/ as before
-- for existing/deployed databases, but ALSO append the same statements
-- here so `npm run db:setup` keeps producing a fully-current schema for
-- new installs.
-- =====================================================================

-- ---- from db/migrations/001_check_item_availability.sql ----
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
    -- excluded here on the assumption it's a temporary/current-only state -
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
-- ---- from db/migrations/002_turnaround_buffer.sql ----
-- Migration 002: turnaround buffer for same-day item reuse.
-- Adds a configurable buffer (minutes) applied after a booking's end_time
-- before that item is considered available again - covers pickup/return
-- travel time and cleaning, per business_settings' existing single-row pattern.
--
-- Run once:
--   psql -U postgres -d rental_system -f db/migrations/002_turnaround_buffer.sql

ALTER TABLE business_settings
    ADD COLUMN IF NOT EXISTS turnaround_buffer_minutes INT DEFAULT 60;

COMMENT ON COLUMN business_settings.turnaround_buffer_minutes IS
  'Minutes added after a booking''s end_time before the item is considered available again - covers driver travel back and cleaning. Applies to same-day turnover checks in services/availability.js.';
-- ---- from db/migrations/003_locations_and_owner_status.sql ----
-- Migration: shop location (map pin), delivery radius, and owner active status
--
-- Adds:
--   1. owners.is_active - lets you "remove" a co-owner from FUTURE earnings
--      splits without deleting their row (their past earnings/audit history
--      stays intact, since earnings.owner_id references owners(id)).
--      services/earnings.js only pulls owners WHERE is_active = true when it
--      runs the split on a newly-completed booking - so adding or
--      deactivating an owner takes effect automatically on the very next
--      booking that completes, no code change needed.
--   2. business_settings.business_lat / business_lng / business_address -
--      the shop/warehouse's pinned location, settable from the admin map UI
--      instead of only via BUSINESS_LAT/BUSINESS_LNG in .env. The .env
--      values are still used as a one-time fallback until you save a pin.
--   3. business_settings.max_delivery_radius_km - the delivery perimeter
--      around that pin. Customers whose pinned location falls outside this
--      radius still get a quotation, but it's flagged as outside the normal
--      service area instead of a silent guess.
--
-- Run this once against your existing database:
--   psql "$DATABASE_URL" -f db/migrations/003_locations_and_owner_status.sql

ALTER TABLE owners ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true;

ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS business_lat NUMERIC;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS business_lng NUMERIC;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS business_address TEXT;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS max_delivery_radius_km NUMERIC DEFAULT 20;

-- Backfill business_lat/lng from a pre-existing .env pin if one was already
-- configured, so upgrading doesn't blank out a location you already set.
-- This UPDATE is a no-op if you never had BUSINESS_LAT/BUSINESS_LNG set -
-- edit the two values below to match your .env before running, or just skip
-- this block and set the pin from the admin Settings > Shop Location map
-- instead, which is easier anyway.
-- UPDATE business_settings SET business_lat = <your BUSINESS_LAT>, business_lng = <your BUSINESS_LNG> WHERE id = 1;

-- ---- from db/migrations/004_condition_history_packages_guestcount.sql ----
-- Migration: unit condition history, guest-count suggestion rules, and
-- package bundles (Phase 1 of the new-features roadmap)
--
-- Adds:
--   1. 'needs_cleaning' as a valid inventory_units.status value (enforced
--      in code, not a DB constraint - see routes/inventory.js) - a unit
--      returned dirty but not damaged no longer has to be force-fit into
--      'maintenance' or 'damaged'.
--   2. unit_status_history - an audit trail of every status change per
--      physical unit (who changed it, when, old → new, optional notes).
--      audit_log already records a generic entry per change; this table
--      is unit-specific so the admin UI can show "this chair's full
--      history" without filtering audit_log by target_id/table.
--   3. guest_count_rules - "for every event with N guests, suggest
--      ratio_per_guest × N units of this item type" - powers the
--      guest-count → package suggester on the customer booking form.
--   4. packages / package_items - named preset bundles (e.g. "Standard
--      50-pax Package") an admin defines once; the customer booking form
--      can apply one to auto-fill the itemized cart with its item types
--      and quantities. NOTE: this is a convenience shortcut for filling
--      out the cart, not a separate pricing/discount engine - the actual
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

-- ---- from db/migrations/005_seasonal_pricing.sql ----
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

-- ---- from db/migrations/006_damage_window_autoclose.sql ----
-- Migration: deposit/payment auto-close after the damage-report window
-- (Phase 2, item #6)
--
-- Context: this business doesn't actually collect a damage/security
-- deposit (business_settings.damage_deposit_amount is kept at 0 by
-- design - see migration/schema comments), so there is no deposit to
-- "auto-refund." What this migration adds instead: once a booking is
-- marked 'completed', if no damage report gets filed against it within a
-- configurable window (default 48 hours), the system automatically marks
-- that booking's damage-report window as closed - a clear, hands-off
-- signal to admin that the booking is fully settled and no damage claim
-- is coming, instead of that judgment call staying open-ended/manual
-- forever.
--
-- Adds:
--   1. bookings.completed_at - timestamp set the moment a booking's
--      status transitions to 'completed' (routes/bookings.js). Did not
--      exist before; needed to measure "X hours since return." NULL for
--      any booking completed before this migration ran - those are
--      intentionally left alone by the auto-close job rather than
--      guessed at.
--   2. bookings.damage_window_closed_at - set once by the auto-close
--      job (services/damage-window.js) or by an admin's manual
--      "close now" override. NULL means still open/pending.
--   3. business_settings.damage_report_window_hours - admin-configurable
--      "X hours" cutoff, alongside the other deposit/refund numbers in
--      Settings > Terms & Deposits. Default 48h.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/006_damage_window_autoclose.sql

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS completed_at TIMESTAMP;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS damage_window_closed_at TIMESTAMP;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS damage_report_window_hours NUMERIC DEFAULT 48;

-- ---- from db/migrations/007_payment_qr_codes.sql ----
-- Migration: static payment QR codes on quotations/receipts (Phase 2, item #7)
--
-- Context: no PayMongo/merchant API account exists yet, and the answer was
-- explicitly "no API integration - just embed a static personal/business
-- GCash or Maya QR code." Payment confirmation stays exactly as it already
-- works today (customer submits proof via PATCH /bookings/:id/payment,
-- which only ever moves a booking to pending_review - see routes/
-- bookings.js - admin reviews the proof and marks it manually). Nothing
-- about that confirmation flow changes here; this migration only adds a
-- place to store the QR image(s) admin wants displayed so customers know
-- where to send money in the first place.
--
-- Adds:
--   1. payment_qr_codes - one row per account admin wants to show (e.g. a
--      personal GCash account AND a separate Maya account). Deliberately a
--      table, not fixed business_settings columns, since "I use my own QR
--      codes in the accounts only" implies more than one may exist and
--      admin may want to add/retire one without a schema change.
--      image_url is a PUBLIC path (served via express.static from
--      public/uploads/payment-qr/, NOT the private uploads/ directory used
--      for payment proofs) - a customer viewing a pre-booking quotation
--      may not be logged in yet, so the QR image itself must be
--      unauthenticated to load, unlike proof-of-payment uploads.
--   2. business_settings.payment_instructions - optional free-text admin
--      note rendered alongside the QR(s) (e.g. "Send the exact deposit
--      amount, then upload your GCash reference number on your booking
--      page"). Kept separate from the fixed Section 8 T&Cs text so admin
--      can edit it independently without touching the legal terms.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/007_payment_qr_codes.sql

CREATE TABLE IF NOT EXISTS payment_qr_codes (
    id SERIAL PRIMARY KEY,
    provider TEXT NOT NULL,           -- display label, e.g. 'GCash', 'Maya'
    account_name TEXT,                -- name on the account, shown under the QR so the
                                       -- customer can confirm they're paying the right person
    account_number TEXT,              -- phone/account number, shown under the QR as a
                                       -- fallback for manual bank/e-wallet transfer
    image_url TEXT NOT NULL,          -- public path, e.g. /uploads/payment-qr/xxxx.png
    display_order INT DEFAULT 0,      -- admin-controlled ordering when more than one is active
    is_active BOOLEAN DEFAULT true,   -- inactive = hidden from quotations/receipts without
                                       -- deleting the row (e.g. an account closed for a season)
    created_at TIMESTAMP DEFAULT now()
);

ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS payment_instructions TEXT;

-- ---- from db/migrations/008_item_type_active.sql ----
-- Migration: enable/disable toggle for item types (catalog categories,
-- e.g. "Monoblock Chair", "6ft Table") without deleting them.
--
-- Context: item_types has no unique constraint on name, which already let
-- duplicate rows accumulate from repeated seed runs. Rather than deleting
-- a category whenever it's temporarily out of stock/unavailable (which
-- would orphan any inventory_batches/booking_items still pointing at it),
-- admin can just flip is_active off. Disabled types:
--   - disappear from the public/customer catalog (GET /inventory/item-types)
--   - are rejected if a booking is created for them (routes/bookings.js)
--   - are excluded from live quotes (services/quotation.js)
-- but stay fully visible to admin (GET /inventory/item-types/all) so they
-- can be re-enabled anytime, and all past bookings/receipts referencing
-- them are completely unaffected either way (rate_used is already frozen
-- per-booking regardless of the type's current active state).
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/008_item_type_active.sql

ALTER TABLE item_types ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true;
-- ---- from db/migrations/009_guestcount_seasonal_upgrade.sql ----
-- Migration: upgrades to guest-count suggestion rules and seasonal/peak
-- pricing surcharges (Phase 3 refinements).
--
-- Guest-count suggestion rules gain:
--   1. minimum_quantity - a floor so a suggestion never drops below a
--      sensible baseline even for tiny guest counts (e.g. always suggest
--      at least 1 tent regardless of ratio math).
--   2. buffer_quantity - a flat number of extra units always added on top
--      of the ratio math (e.g. "+2 spare chairs"), for damage/breakage
--      margin. Applied AFTER the ceil() rounding, so it's always a clean
--      add-on, not folded into the rounding.
--   3. notes - free-text admin context (e.g. "matches our 8-seat rounds").
--
-- Seasonal / peak pricing rules gain:
--   4. surcharge_type - 'percent' (existing behavior, % of item subtotal)
--      or 'flat' (a fixed peso amount regardless of subtotal size, useful
--      for e.g. a flat "holiday rush fee").
--   5. surcharge_amount - the flat-peso value, used when surcharge_type =
--      'flat'. surcharge_percent is used when surcharge_type = 'percent'.
--   6. When more than one active rule matches a date, the rule whose
--      COMPUTED surcharge is largest for that booking's subtotal wins
--      (not just the highest percent) - enforced in code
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

-- ---- from db/migrations/010_guestcount_capacity_and_space.sql ----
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

-- ---- from db/migrations/011_change_requests_and_review_moderation.sql ----
-- Migration: post-booking change requests, review moderation, and damage
-- charge waivers.
--
-- Context: three admin-facing gaps closed together -
--   1. damage_reports.waived - admin can log a damage report/charge but
--      waive it as a goodwill gesture. The description/amount stays on
--      record for history; `waived` (+ who/when) just marks it uncollected.
--   2. reviews.is_published / admin_response - lets admin unpublish a
--      review from the public landing-page feed (GET /loyalty/reviews)
--      without deleting it, and optionally post a public reply.
--   3. change_requests - a new queue for customers asking to modify an
--      already-submitted booking (move date, add/remove items, change
--      address, etc.). Deliberately free-text: admin reviews the request
--      and manually applies whatever's agreed, same as before - this just
--      gives it a queue, a status, and a record instead of living only in
--      chat/SMS.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/011_change_requests_and_review_moderation.sql

ALTER TABLE damage_reports ADD COLUMN IF NOT EXISTS waived BOOLEAN DEFAULT FALSE;
ALTER TABLE damage_reports ADD COLUMN IF NOT EXISTS waived_by INT REFERENCES users(id);
ALTER TABLE damage_reports ADD COLUMN IF NOT EXISTS waived_at TIMESTAMP;

ALTER TABLE reviews ADD COLUMN IF NOT EXISTS is_published BOOLEAN DEFAULT TRUE;
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS admin_response TEXT;
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS moderated_by INT REFERENCES users(id);
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS moderated_at TIMESTAMP;

CREATE TABLE IF NOT EXISTS change_requests (
    id SERIAL PRIMARY KEY,
    booking_id INT REFERENCES bookings(id),
    customer_id INT REFERENCES customers(id),
    requested_changes TEXT NOT NULL,
    status TEXT DEFAULT 'pending',
    admin_notes TEXT,
    resolved_by INT REFERENCES users(id),
    resolved_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT now()
);

-- ---- from db/migrations/012_item_type_photos.sql ----
-- Migration: product photos for the customer-facing catalog
--
-- Adds item_types.image_url so each rentable item (6ft table, 4ft table,
-- monoblock chair, etc.) can show a real photo in the customer kiosk-style
-- catalog, instead of a generic icon. Nullable - items without a photo
-- fall back to the existing icon automatically, nothing breaks.
--
-- Run this once against your existing database:
--   psql "$DATABASE_URL" -f db/migrations/012_item_type_photos.sql

ALTER TABLE item_types ADD COLUMN IF NOT EXISTS image_url TEXT;

-- ---- from db/migrations/013_set_default_catalog_photos.sql ----
-- One-time: link the photos you picked to your existing item types.
-- The image files themselves already live under public/uploads/item-photos/
-- in this project folder (same place the admin upload button saves to).
--
-- Run this once against your database:
--   psql "$DATABASE_URL" -f db/migrations/013_set_default_catalog_photos.sql
--
-- Safe to re-run any time - it only touches rows matching these names, and
-- you can always overwrite a photo later from Admin Console → Inventory →
-- Item Types → Upload photo, no SQL needed after this first time.

UPDATE item_types
SET image_url = '/uploads/item-photos/table-6ft-lifetime.jpg'
WHERE name ILIKE '%6ft%table%';

UPDATE item_types
SET image_url = '/uploads/item-photos/table-4ft-lifetime.jpg'
WHERE name ILIKE '%4ft%table%';

UPDATE item_types
SET image_url = '/uploads/item-photos/monoblock-chair-classic101.webp'
WHERE name ILIKE '%monoblock%chair%' OR name ILIKE '%chair%';

-- ---- from db/migrations/014_item_type_gallery_photos.sql ----
-- Migration: multi-photo carousel for the customer-facing catalog
--
-- item_types.image_url (added in 012) only ever held ONE photo per item.
-- This adds a proper gallery table so each item type can show several
-- photos (a mix of clean product shots and real photos of your own
-- stock) as a swipeable carousel in the catalog, without touching or
-- removing the existing single-photo column - it's still used as the
-- fallback/cover photo for anything that has no gallery rows yet.
--
-- Run this once against your existing database:
--   psql "$DATABASE_URL" -f db/migrations/014_item_type_gallery_photos.sql

CREATE TABLE IF NOT EXISTS item_type_photos (
    id            SERIAL PRIMARY KEY,
    item_type_id  INT REFERENCES item_types(id) ON DELETE CASCADE,
    image_url     TEXT NOT NULL,
    sort_order    INT NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_item_type_photos_item_type_id
    ON item_type_photos(item_type_id);

-- One-time: link the extra photos you picked (in addition to each item's
-- existing cover photo from migration 013). The files themselves already
-- live under public/uploads/item-photos/ in this project folder.
--
-- Safe to re-run any time - it skips an item type if it already has
-- gallery rows, so re-running won't create duplicates. To change photos
-- later, just delete rows from item_type_photos (or add an admin UI for
-- it) - no need to touch this file again.

INSERT INTO item_type_photos (item_type_id, image_url, sort_order)
SELECT it.id, v.image_url, v.sort_order
FROM item_types it
JOIN (VALUES
    ('%6ft%table%', '/uploads/item-photos/table-6ft-folded-profile.jpg', 1),
    ('%6ft%table%', '/uploads/item-photos/table-6ft-open-and-folded.jpg', 2),
    ('%6ft%table%', '/uploads/item-photos/table-6ft-actual-stock.jpg', 3),
    ('%4ft%table%', '/uploads/item-photos/table-4ft-straight-on.jpg', 1),
    ('%monoblock%chair%', '/uploads/item-photos/chair-classic101-back.jpg', 1),
    ('%monoblock%chair%', '/uploads/item-photos/chair-actual-stock.jpg', 2)
) AS v(name_pattern, image_url, sort_order)
  ON it.name ILIKE v.name_pattern
WHERE NOT EXISTS (
    SELECT 1 FROM item_type_photos existing WHERE existing.item_type_id = it.id
);

-- ---- from db/migrations/015_password_reset_tokens.sql ----
-- Migration: "Forgot password" self-service reset flow.
--
-- Context: previously the only way to change a password was the logged-in
-- PATCH /auth/password (needs the OLD password) or an admin manually
-- issuing a new one via PATCH /auth/users/:id - no path existed for an
-- Owner/Delivery/Admin account that's actually locked out.
--
-- password_reset_tokens holds one row per requested reset. We store a
-- SHA-256 hash of the token (not the raw token) - the raw token only ever
-- lives in the emailed link, so hashing it here means a DB dump alone
-- can't be used to reset anyone's password. expires_at gives a short
-- (30 min, set in application code) window; used_at is set the moment a
-- token is redeemed so it can never be replayed even if intercepted.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/015_password_reset_tokens.sql

CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id SERIAL PRIMARY KEY,
    user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    expires_at TIMESTAMP NOT NULL,
    used_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT now()
);

-- Every lookup is by token_hash (the incoming request only carries the raw
-- token, which we hash before querying); this index makes that a
-- point-lookup instead of a sequential scan as the table grows.
CREATE UNIQUE INDEX IF NOT EXISTS idx_password_reset_tokens_hash ON password_reset_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user ON password_reset_tokens(user_id);

-- ---- from db/migrations/016_tax_compliance_fields.sql ----
-- Migration 016: business registration / tax fields on business_settings.
--
-- These are purely informational fields an admin fills in once they've
-- registered with DTI/BIR. Nothing in the app *requires* them to be set -
-- the business can keep operating with them blank - but once
-- receipts_are_bir_registered is true, services/receipt.js switches the
-- printed document from "Provisional Receipt" to "Official Receipt" and
-- prints the TIN / ATP details on it. Until then, the document is
-- correctly labeled as provisional so it doesn't overstate what it is.
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS registered_business_name TEXT;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS tin TEXT;                         -- BIR Taxpayer Identification Number, format 000-000-000-000
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS dti_registration_number TEXT;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS bir_cor_number TEXT;              -- Certificate of Registration (BIR Form 2303) number
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS receipt_authority_number TEXT;    -- Authority-to-Print (ATP) number, or CAS/POS accreditation number
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS receipts_are_bir_registered BOOLEAN DEFAULT false;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS next_receipt_number INTEGER DEFAULT 1; -- sequential, gap-free numbering per BIR requirements

-- ---- from db/migrations/017_email_verification.sql ----
-- Migration 017: Email verification for customer self-registration.
--
-- Adds users.email_verified_at (NULL until confirmed) and a
-- email_verification_tokens table, mirroring the password_reset_tokens
-- pattern from migration 015: only a SHA-256 hash of the token is stored,
-- the raw token only ever lives in the emailed link, tokens are single-use
-- (used_at) and expire (24h, set in application code).
--
-- Verification is NOT a login gate - a newly registered customer can still
-- log in and browse immediately. It IS checked before a booking can be
-- created (see routes/bookings.js), since that's the point real contact
-- info actually matters (booking confirmations, delivery coordination).
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/017_email_verification.sql

ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMP;

CREATE TABLE IF NOT EXISTS email_verification_tokens (
    id SERIAL PRIMARY KEY,
    user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    expires_at TIMESTAMP NOT NULL,
    used_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_email_verification_tokens_hash ON email_verification_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_email_verification_tokens_user ON email_verification_tokens(user_id);

-- ---- from db/migrations/018_customer_username.sql ----
-- Migration 018: Customer-settable username / display name.
--
-- Adds customers.username: an optional, self-chosen display name shown
-- alongside (never instead of) the account's email - e.g. "Signed in as
-- Randall (rj81james@gmail.com)" instead of just the raw email address.
--
-- Distinct from customers.name (their real/legal name given at signup,
-- used on booking documents/receipts): username is purely cosmetic, for
-- how they're addressed in the UI, and can be blank - the frontend falls
-- back to `name`, then to the email, if no username is set.
--
-- Unique (case-insensitive) so two customers can't pick the same handle;
-- NULL is allowed and multiple NULLs don't collide with a unique index.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/018_customer_username.sql

ALTER TABLE customers ADD COLUMN IF NOT EXISTS username TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_username_lower
    ON customers (LOWER(username))
    WHERE username IS NOT NULL;


-- ---- from db/migrations/019_payment_requires_confirmed_booking.sql ----
-- Migration 019: hardens the booking-approval gate at the database level:
-- a booking's payment_status may only be 'paid' once its status has
-- actually reached 'confirmed' (or later: 'ongoing', 'completed'). Backstop
-- to the application-level checks in routes/payments.js (POST /proof) and
-- routes/bookings.js (PATCH /:id/payment) - see PAYMENT_ELIGIBLE_STATUSES
-- in utils/bookingStatus.js.
ALTER TABLE bookings
  ADD CONSTRAINT chk_paid_requires_confirmed_or_later
  CHECK (payment_status <> 'paid' OR status IN ('confirmed', 'ongoing', 'completed'))
  NOT VALID;

-- ---- from db/migrations/020_addon_active.sql ----
-- Migration 020: enable/disable toggle for add-ons without deleting them.
ALTER TABLE addons ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true;

-- ---- from db/migrations/021_booking_contact_number.sql ----
-- Migration 021: per-booking contact number snapshot - who to call to
-- confirm this order, independent of customers.contact_number.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS contact_number TEXT;

UPDATE bookings b
SET contact_number = c.contact_number
FROM customers c
WHERE b.customer_id = c.id
  AND b.contact_number IS NULL
  AND c.contact_number IS NOT NULL;

-- ---- from db/migrations/022_call_confirmation.sql ----
-- Migration 022: call-confirmation checkpoint on bookings - did admin
-- actually call the customer before approving. PATCH
-- /bookings/:id/call-confirmation sets these; PATCH /bookings/:id/review
-- now hard-requires call_confirmed_at before an 'approve' decision (see
-- migration 023 below and routes/bookings.js).
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS call_confirmed_at TIMESTAMP;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS call_notes TEXT;

-- ---- from db/migrations/023_confirm_payment_details.sql ----
-- Migration 023: payment details captured at booking confirmation (the
-- "confirm with payment details" step on PATCH /bookings/:id/review).
-- payment_qr_code_id is a reference for traceability; the payment_qr_*
-- columns are a SNAPSHOT of that payment_qr_codes row taken at confirm
-- time, so the customer-facing payment summary (public/app.js) always
-- shows exactly what they were quoted even if admin later edits/retires
-- that QR code in Settings - the FK is ON DELETE SET NULL rather than
-- blocking deletion for the same reason.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_qr_code_id INT REFERENCES payment_qr_codes(id) ON DELETE SET NULL;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_qr_provider TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_qr_account_name TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_qr_account_number TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_qr_image_url TEXT;

-- ---- from db/migrations/027_cancellation_noshow_review_winback.sql ----
-- Migration 027: cancellation/no-show auto-fees + post-event review nudge tracking.
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS late_cancellation_fee_percent NUMERIC DEFAULT 100;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS no_show_fee_percent NUMERIC DEFAULT 100;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancellation_fee_amount NUMERIC DEFAULT 0;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS review_requested_at TIMESTAMP;

-- ---- from db/migrations/028_blackout_dates.sql ----
-- Migration 028: blackout dates (maintenance/holidays/owner unavailability)
-- - a business-wide "we're closed" date range, independent of per-item
-- stock availability. See routes/settings.js, services/pricing.js
-- getBlackoutConflict(), and routes/bookings.js for enforcement.
CREATE TABLE IF NOT EXISTS blackout_dates (
    id SERIAL PRIMARY KEY,
    reason TEXT NOT NULL,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    is_active BOOLEAN DEFAULT true,
    created_by INT REFERENCES owners(id),
    created_at TIMESTAMP DEFAULT now(),
    CHECK (end_date >= start_date)
);
CREATE INDEX IF NOT EXISTS idx_blackout_dates_range ON blackout_dates (start_date, end_date) WHERE is_active = true;

-- ---- from db/migrations/029_waitlist_and_maintenance_alerts.sql ----
-- Migration 029: waitlist entries ("notify me if this frees up") +
-- maintenance/cleaning-due usage tracking per inventory batch. See
-- services/waitlist-notifier.js, routes/waitlist.js, and the 'completed'
-- branch of PATCH /bookings/:id/status.
CREATE TABLE IF NOT EXISTS waitlist_entries (
    id SERIAL PRIMARY KEY,
    customer_id INT NOT NULL REFERENCES customers(id),
    item_type_id INT NOT NULL REFERENCES item_types(id),
    event_date DATE NOT NULL,
    quantity INT NOT NULL CHECK (quantity > 0),
    status TEXT DEFAULT 'pending',
    notified_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_waitlist_pending ON waitlist_entries (item_type_id, event_date) WHERE status = 'pending';
ALTER TABLE inventory_batches ADD COLUMN IF NOT EXISTS uses_since_maintenance INT NOT NULL DEFAULT 0;
ALTER TABLE inventory_batches ADD COLUMN IF NOT EXISTS maintenance_alert_sent_at TIMESTAMP;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS maintenance_alert_threshold_uses INT DEFAULT 50;

-- ---- from db/migrations/032_delivery_route_sequence.sql ----
-- Migration 032: per-job stop order for delivery route planning. See
-- services/routeOptimizer.js and the /staff/route* endpoints in
-- routes/staff.js. NULL = no route planned yet, falls back to
-- start_time ordering in the delivery staff app.
ALTER TABLE booking_staff ADD COLUMN IF NOT EXISTS route_sequence INT;

-- ---- from db/migrations/031_qr_unit_count_scans.sql ----
-- Migration 031: QR-tag based unit count-out/count-in. See
-- routes/staff.js scan endpoints and services/qrTags.js for label
-- generation. inventory_units.unit_code (original schema) is what the
-- printed QR label encodes.
CREATE TABLE IF NOT EXISTS unit_scan_events (
    id SERIAL PRIMARY KEY,
    booking_id INT NOT NULL REFERENCES bookings(id),
    inventory_unit_id INT NOT NULL REFERENCES inventory_units(id),
    direction TEXT NOT NULL CHECK (direction IN ('out', 'in')),
    scanned_by_staff_id INT REFERENCES staff(id),
    scanned_at TIMESTAMP NOT NULL DEFAULT now(),
    UNIQUE (booking_id, inventory_unit_id, direction)
);
CREATE INDEX IF NOT EXISTS idx_unit_scan_events_booking ON unit_scan_events(booking_id);

CREATE OR REPLACE VIEW booking_scan_summary AS
SELECT
    bi.booking_id,
    bi.item_type_id,
    it.name AS item_type_name,
    SUM(bi.quantity) AS expected_quantity,
    COUNT(DISTINCT CASE WHEN use_out.direction = 'out' THEN use_out.inventory_unit_id END) AS scanned_out_count,
    COUNT(DISTINCT CASE WHEN use_in.direction = 'in' THEN use_in.inventory_unit_id END) AS scanned_in_count
FROM booking_items bi
JOIN item_types it ON it.id = bi.item_type_id
LEFT JOIN inventory_units iu_all ON iu_all.batch_id = bi.batch_id
LEFT JOIN unit_scan_events use_out
    ON use_out.booking_id = bi.booking_id AND use_out.direction = 'out'
    AND use_out.inventory_unit_id IN (SELECT id FROM inventory_units WHERE batch_id = bi.batch_id)
LEFT JOIN unit_scan_events use_in
    ON use_in.booking_id = bi.booking_id AND use_in.direction = 'in'
    AND use_in.inventory_unit_id IN (SELECT id FROM inventory_units WHERE batch_id = bi.batch_id)
GROUP BY bi.booking_id, bi.item_type_id, it.name;

-- ---- from db/migrations/033_open_ended_holds_for_ongoing_bookings.sql ----
-- Migration 033: 'ongoing' (not-yet-'completed') bookings now hold their
-- items for every date from today onward, not just their originally
-- scheduled window - so availability stays accurate for late/overdue
-- returns until an admin actually marks the booking 'completed' (the
-- action that flips inventory_units back to 'available'). See migration
-- file for full rationale. Mirrored in the equivalent JS query in
-- GET /inventory/availability (routes/inventory.js).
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

    SELECT COUNT(*) INTO total_usable
    FROM inventory_units iu
    JOIN inventory_batches ib ON iu.batch_id = ib.id
    WHERE ib.item_type_id = p_item_type_id
      AND iu.status NOT IN ('damaged', 'retired');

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
