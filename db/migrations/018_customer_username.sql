-- Migration 018: Customer-settable username / display name.
--
-- Adds customers.username: an optional, self-chosen display name shown
-- alongside (never instead of) the account's email — e.g. "Signed in as
-- Randall (rj81james@gmail.com)" instead of just the raw email address.
--
-- Distinct from customers.name (their real/legal name given at signup,
-- used on booking documents/receipts): username is purely cosmetic, for
-- how they're addressed in the UI, and can be blank — the frontend falls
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
