-- Manual payment verification and refund history.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_verified_at TIMESTAMP;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_verified_by INT REFERENCES users(id);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_rejection_note TEXT;

CREATE TABLE IF NOT EXISTS refund_records (
    id SERIAL PRIMARY KEY,
    booking_id INT NOT NULL REFERENCES bookings(id),
    amount NUMERIC NOT NULL CHECK (amount > 0),
    method TEXT NOT NULL CHECK (method IN ('gcash', 'maya', 'bank_transfer', 'cash', 'other')),
    reference_number TEXT,
    notes TEXT,
    processed_by INT REFERENCES users(id),
    processed_at TIMESTAMP NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_refund_records_booking ON refund_records(booking_id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bookings_delivery_safety_status_check') THEN
    ALTER TABLE bookings ADD CONSTRAINT bookings_delivery_safety_status_check
      CHECK (delivery_safety_status IN ('pending', 'safe', 'unsafe', 'needs_review'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bookings_payment_status_check') THEN
    ALTER TABLE bookings ADD CONSTRAINT bookings_payment_status_check
      CHECK (payment_status IN ('unpaid', 'pending_verification', 'paid', 'refund_pending', 'refunded'));
  END IF;
END $$;