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
