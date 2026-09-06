-- Migration: "Forgot password" self-service reset flow.
--
-- Context: previously the only way to change a password was the logged-in
-- PATCH /auth/password (needs the OLD password) or an admin manually
-- issuing a new one via PATCH /auth/users/:id — no path existed for an
-- Owner/Delivery/Admin account that's actually locked out.
--
-- password_reset_tokens holds one row per requested reset. We store a
-- SHA-256 hash of the token (not the raw token) — the raw token only ever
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
