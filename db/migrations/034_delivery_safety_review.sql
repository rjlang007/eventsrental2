-- Delivery safety review: an admin must explicitly assess a pinned delivery
-- location before a delivery booking can be approved.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS delivery_safety_status TEXT DEFAULT 'pending';
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS delivery_safety_notes TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS delivery_safety_reviewed_at TIMESTAMP;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS delivery_safety_reviewed_by INT REFERENCES users(id);

CREATE INDEX IF NOT EXISTS idx_bookings_delivery_safety
  ON bookings (delivery_safety_status)
  WHERE fulfillment_method = 'delivery' AND status = 'pending_review';