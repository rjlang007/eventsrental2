-- Event Layout Designer — lets a customer sketch their own 2D floor plan
-- (venue outline + tables, chairs, tents, etc.) for an event, entirely
-- self-service. Not tied to a specific item_type/inventory row on purpose:
-- this is a *planning* tool, not a booking form, so the shapes a customer
-- drags around don't need to map 1:1 to rentable stock (they might sketch
-- a "DJ Booth" or "Buffet Table" that isn't something we rent at all).
-- layout_data is a single JSONB blob (venue size, item list, canvas
-- settings) — same "one flexible document per row" pattern already used by
-- booking_drafts (db/migrations/036_booking_quote_drafts.sql).
CREATE TABLE IF NOT EXISTS event_layouts (
    id SERIAL PRIMARY KEY,
    customer_id INT NOT NULL REFERENCES customers(id),
    -- Optional link to a real booking, so a customer can attach their floor
    -- plan to an actual order (and staff can pull it up when prepping/
    -- delivering). NULL is fine — the designer also works as a free-form
    -- "just planning, haven't booked yet" tool.
    booking_id INT REFERENCES bookings(id) ON DELETE SET NULL,
    name TEXT NOT NULL DEFAULT 'Untitled layout',
    layout_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMP NOT NULL DEFAULT now(),
    updated_at TIMESTAMP NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_event_layouts_customer_id ON event_layouts(customer_id);
CREATE INDEX IF NOT EXISTS idx_event_layouts_booking_id ON event_layouts(booking_id);
