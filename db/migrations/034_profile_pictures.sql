-- Migration 034: Profile pictures for all account types + chat sender tracking.
--
-- Adds users.profile_picture_url: an optional, self-uploaded avatar. Lives on
-- `users` (not `customers`/`owners`/`staff`) because it's a *login* concept -
-- every one of the 4 role types (admin, owner, delivery_staff, customer) has
-- exactly one `users` row, so one column here covers all of them.
--
-- Also adds chat_messages.sender_user_id: chat_messages previously only
-- recorded *which role* sent a message ('admin' or 'customer'), not which
-- specific login. To show the right person's profile picture next to their
-- own chat bubbles (as opposed to a generic "admin" icon), we need to know
-- exactly who sent it. Existing rows are left NULL - the chat UI falls back
-- to a role-based placeholder avatar for any message sent before this
-- migration ran.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/034_profile_pictures.sql

ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_picture_url TEXT;

ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS sender_user_id INT REFERENCES users(id);
