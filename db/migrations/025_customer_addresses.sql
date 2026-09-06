-- Migration 025: customer address book (Shopee/Lazada-style saved addresses).
--
-- Context: customers previously had exactly one address on file
-- (customers.address / latitude / longitude), typed as plain text and
-- geocoded server-side. This adds a proper address book — a customer can
-- save multiple named addresses (Home, Office, Mother's house, ...), each
-- with an exact map pin (dropped/dragged, never geocoded), a plain street
-- line, and an optional free-text description (landmark, gate color,
-- floor/unit — whatever helps the delivery crew find the door). At
-- checkout, a customer picks one of these instead of retyping an address
-- every time, mirroring the "select from saved address" pattern of
-- Shopee/Lazada checkout.
--
-- customers.address/latitude/longitude are left untouched — still used as
-- an ungeocoded fallback in older flows — this table is purely additive.
--
-- Run this once against your existing database:
--   psql "$DATABASE_URL" -f db/migrations/025_customer_addresses.sql

CREATE TABLE IF NOT EXISTS customer_addresses (
    id SERIAL PRIMARY KEY,
    customer_id INT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    label TEXT NOT NULL DEFAULT 'Home',   -- short name the customer picks, e.g. "Home", "Office"
    recipient_name TEXT,                  -- optional — who to hand the delivery to, if different
    contact_number TEXT,                  -- optional — a number specific to this address/recipient
    street_address TEXT NOT NULL,         -- house/unit no., street, barangay — plain text, staff-readable
    landmark_notes TEXT,                  -- optional description: landmark, gate color, floor, etc.
    latitude NUMERIC NOT NULL,            -- always set from a dropped/dragged map pin — never geocoded,
    longitude NUMERIC NOT NULL,           -- so this is exact, not an approximation
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT now(),
    updated_at TIMESTAMP DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_customer_addresses_customer ON customer_addresses(customer_id);

-- At most one default per customer — enforced in the DB, not just in app code.
CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_addresses_one_default
    ON customer_addresses(customer_id) WHERE is_default = TRUE;
