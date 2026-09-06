-- Migration 017: Email verification for customer self-registration.
--
-- Adds users.email_verified_at (NULL until confirmed) and a
-- email_verification_tokens table, mirroring the password_reset_tokens
-- pattern from migration 015: only a SHA-256 hash of the token is stored,
-- the raw token only ever lives in the emailed link, tokens are single-use
-- (used_at) and expire (24h, set in application code).
--
-- Verification is NOT a login gate — a newly registered customer can still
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
