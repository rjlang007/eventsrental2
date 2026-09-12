-- Booking quote drafts for customer convenience and quicker repeat orders.
CREATE TABLE IF NOT EXISTS booking_drafts (
    id SERIAL PRIMARY KEY,
    customer_id INT NOT NULL REFERENCES customers(id),
    name TEXT NOT NULL DEFAULT 'Saved draft',
    draft_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMP NOT NULL DEFAULT now(),
    updated_at TIMESTAMP NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_booking_drafts_customer_id ON booking_drafts(customer_id);

CREATE INDEX IF NOT EXISTS idx_booking_drafts_updated_at ON booking_drafts(updated_at DESC);
