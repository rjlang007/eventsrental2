-- Adds tables that routes/settings.js (and services/pricing.js, services/capacity.js,
-- services/booking-document.js) depend on but that were missing from schema.sql.
-- Safe to re-run: every statement uses IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS guest_count_rules (
    id                  SERIAL PRIMARY KEY,
    item_type_id        INT NOT NULL UNIQUE REFERENCES item_types(id) ON DELETE CASCADE,
    ratio_per_guest     NUMERIC NOT NULL,
    minimum_quantity    INT NOT NULL DEFAULT 0,
    buffer_quantity     INT NOT NULL DEFAULT 0,
    space_sqm_per_unit  NUMERIC,
    notes               TEXT
);

CREATE TABLE IF NOT EXISTS packages (
    id              SERIAL PRIMARY KEY,
    name            TEXT NOT NULL,
    description     TEXT,
    package_price   NUMERIC,
    is_active       BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS package_items (
    id            SERIAL PRIMARY KEY,
    package_id    INT NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    item_type_id  INT NOT NULL REFERENCES item_types(id) ON DELETE CASCADE,
    quantity      INT NOT NULL
);

CREATE TABLE IF NOT EXISTS seasonal_pricing_rules (
    id                 SERIAL PRIMARY KEY,
    name               TEXT NOT NULL,
    start_date         DATE NOT NULL,
    end_date           DATE NOT NULL,
    surcharge_type     TEXT NOT NULL DEFAULT 'percent',
    surcharge_percent  NUMERIC NOT NULL DEFAULT 0,
    surcharge_amount   NUMERIC NOT NULL DEFAULT 0,
    is_active          BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT seasonal_pricing_rules_check CHECK (
        end_date >= start_date
        AND surcharge_type IN ('percent', 'flat')
        AND (
            (surcharge_type = 'percent' AND surcharge_percent > 0)
            OR (surcharge_type = 'flat' AND surcharge_amount > 0)
        )
    )
);

CREATE TABLE IF NOT EXISTS payment_qr_codes (
    id              SERIAL PRIMARY KEY,
    provider        TEXT NOT NULL,
    account_name    TEXT,
    account_number  TEXT,
    image_url       TEXT NOT NULL,
    display_order   INT NOT NULL DEFAULT 0,
    is_active       BOOLEAN NOT NULL DEFAULT true
);