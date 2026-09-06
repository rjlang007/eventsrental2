-- Migration: waitlist entries + maintenance/cleaning-due usage tracking
--
-- PART 1 — Waitlist ("notify me if this frees up")
-- A customer who wants more of an item_type than is currently available for
-- a given event_date can join a waitlist instead of just being turned away.
-- services/waitlist-notifier.js polls pending entries and, the moment
-- enough stock frees up for that item/date (a cancellation, a rejection, a
-- newly added batch, etc.), notifies the customer and marks the entry
-- 'notified' — it does NOT auto-book anything on their behalf, since price/
-- fulfillment details would still need to be confirmed through the normal
-- booking flow.
CREATE TABLE IF NOT EXISTS waitlist_entries (
    id SERIAL PRIMARY KEY,
    customer_id INT NOT NULL REFERENCES customers(id),
    item_type_id INT NOT NULL REFERENCES item_types(id),
    event_date DATE NOT NULL,
    quantity INT NOT NULL CHECK (quantity > 0),
    status TEXT DEFAULT 'pending', -- pending, notified, cancelled
    notified_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_waitlist_pending ON waitlist_entries (item_type_id, event_date) WHERE status = 'pending';

-- PART 2 — Maintenance/cleaning-due alerts after N uses
-- Physical units aren't individually assigned to a specific booking today
-- (booking_items.batch_id records which BATCH fulfilled a line, per
-- migration 001's comment) — so usage is tracked and thresholded at the
-- batch level: every time a booking completes, the batch(es) that
-- fulfilled it get uses_since_maintenance bumped by that line's quantity.
-- Once a batch crosses business_settings.maintenance_alert_threshold_uses,
-- an admin notification fires once (maintenance_alert_sent_at guards
-- against re-alerting every subsequent booking) — see the 'completed'
-- branch of PATCH /bookings/:id/status. An admin clears it via PATCH
-- /inventory/batches/:id/reset-maintenance after doing the actual
-- maintenance/cleaning pass, which zeroes the counter and clears the alert
-- so the cycle can repeat.
ALTER TABLE inventory_batches ADD COLUMN IF NOT EXISTS uses_since_maintenance INT NOT NULL DEFAULT 0;
ALTER TABLE inventory_batches ADD COLUMN IF NOT EXISTS maintenance_alert_sent_at TIMESTAMP;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS maintenance_alert_threshold_uses INT DEFAULT 50;
