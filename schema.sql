-- ============================================================
-- Table & Chair Rental Business Management System
-- PostgreSQL Schema - from MASTER-PROMPT Section 7
-- ============================================================

-- People who own inventory and earn from it
CREATE TABLE owners (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,             -- e.g. 'You', 'Mother', 'Wife'
    business_cut_percent NUMERIC DEFAULT 20, -- % kept by shared business fund
    contact_info TEXT,
    receives_service_fees BOOLEAN DEFAULT false -- true only for the primary owner (Randall/'You'),
                                                 -- who collects the 20% service fee from Wife/Mother
);

-- Item types (catalog level)
-- base_rental_rate is nullable: a newly added item type (e.g. Tent before
-- its rate is finalized, per Section 10 Open Items) can exist in the catalog
-- before pricing is set, but should be excluded from booking until priced -
-- enforced in application code (routes/bookings.js), not the schema.
CREATE TABLE item_types (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,             -- e.g. '6ft Table', '4ft Table', 'Chair', 'Tent'
    base_rental_rate NUMERIC,
    unit_cost NUMERIC               -- avg purchase cost, for reference
);

-- A purchase batch (e.g. Mother buys 200 chairs on a date)
CREATE TABLE inventory_batches (
    id SERIAL PRIMARY KEY,
    owner_id INT REFERENCES owners(id),
    item_type_id INT REFERENCES item_types(id),
    quantity INT NOT NULL,
    cost_per_unit NUMERIC,
    purchase_date DATE
);

-- Individual trackable units (for status/condition tracking)
CREATE TABLE inventory_units (
    id SERIAL PRIMARY KEY,
    batch_id INT REFERENCES inventory_batches(id),
    unit_code TEXT UNIQUE,          -- e.g. 'CHAIR-0042'
    status TEXT DEFAULT 'available' -- available, rented, maintenance, damaged, retired
);

-- Customers
CREATE TABLE customers (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    contact_number TEXT,
    email TEXT,
    address TEXT,
    latitude NUMERIC,
    longitude NUMERIC,
    loyalty_count INT DEFAULT 0,
    risk_flag TEXT DEFAULT 'none',  -- none, watch, blocked
    internal_notes TEXT,            -- admin-only, never shown to customer
    deleted_at TIMESTAMP            -- RA 10173 (PH Data Privacy Act): soft-delete on a
                                     -- customer's data-deletion request; bookings/earnings
                                     -- tied to them are kept intact for financial/audit history
);

-- Staff and manpower (delivery crew) -- created before bookings/users reference it
CREATE TABLE staff (
    id SERIAL PRIMARY KEY,
    name TEXT,
    contact_number TEXT,
    rate_per_job NUMERIC
);

-- Unified login accounts for all 4 role types
CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    role TEXT NOT NULL,             -- admin, owner, delivery_staff, customer
    linked_owner_id INT REFERENCES owners(id),
    linked_staff_id INT REFERENCES staff(id),
    linked_customer_id INT REFERENCES customers(id),
    email TEXT UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT now(),
    deleted_at TIMESTAMP
);

-- Bookings
CREATE TABLE bookings (
    id SERIAL PRIMARY KEY,
    customer_id INT REFERENCES customers(id),
    event_date DATE NOT NULL,
    start_time TIME,
    end_time TIME,
    delivery_address TEXT,
    status TEXT DEFAULT 'inquiry',  -- inquiry, pending_review, confirmed, rejected, ongoing, completed, cancelled
    payment_status TEXT DEFAULT 'unpaid', -- unpaid, paid, refund_pending, refunded
    payment_method TEXT,            -- gcash, maya, bank_transfer
    proof_of_payment_url TEXT,
    reviewed_by INT REFERENCES owners(id),  -- who approved/rejected
    review_notes TEXT,              -- admin's reason, internal only
    id_held TEXT,                   -- e.g. 'Driver''s License' - type of ID physically held as collateral, no image stored
    id_held_by INT REFERENCES users(id), -- which staff/admin is holding it
    id_returned BOOLEAN DEFAULT FALSE,   -- true once ID returned to customer after inspection
    subtotal NUMERIC,
    delivery_fee NUMERIC,
    labor_fee NUMERIC,
    deposit_paid NUMERIC,
    damage_deposit NUMERIC,
    total_due NUMERIC,
    created_at TIMESTAMP DEFAULT now(),
    deleted_at TIMESTAMP
);

-- Line items per booking, linked to item types/quantities.
-- batch_id resolves "which inventory_batch → which owner" per Section 7's
-- earnings-split note; admin/system assigns the fulfilling batch at booking
-- time (e.g. FIFO across available batches of that item_type).
CREATE TABLE booking_items (
    id SERIAL PRIMARY KEY,
    booking_id INT REFERENCES bookings(id),
    item_type_id INT REFERENCES item_types(id),
    batch_id INT REFERENCES inventory_batches(id),
    quantity INT NOT NULL,
    rate_used NUMERIC NOT NULL,
    days_rented INT DEFAULT 1
);

-- Earnings split per owner per booking (auto-calculated, net of allocated delivery/labor cost)
CREATE TABLE earnings (
    id SERIAL PRIMARY KEY,
    booking_id INT REFERENCES bookings(id),
    owner_id INT REFERENCES owners(id),
    item_gross NUMERIC,              -- raw value of this owner's items in this booking
    allocated_operational_cost NUMERIC, -- this owner's proportional share of delivery_fee + labor_fee
    adjusted_gross NUMERIC,          -- item_gross - allocated_operational_cost
    business_cut NUMERIC,            -- % taken from adjusted_gross
    net_amount NUMERIC,              -- what this row's owner actually receives (post service fee, if any)
    payout_status TEXT DEFAULT 'pending', -- pending, paid
    entry_type TEXT DEFAULT 'item_earnings', -- 'item_earnings' or 'service_fee_income'
    source_owner_id INT REFERENCES owners(id), -- for service_fee_income rows: whose booking the fee came from
    service_fee_amount NUMERIC DEFAULT 0 -- the 20% deducted (item_earnings row) or credited (service_fee_income row)
);

-- Assign staff to bookings, with job-specific rate and live status
CREATE TABLE booking_staff (
    booking_id INT REFERENCES bookings(id),
    staff_id INT REFERENCES staff(id),
    pay_amount NUMERIC,             -- rate for THIS specific job, shown to the staff member
    job_type TEXT,                  -- delivery, pickup, setup, teardown
    job_status TEXT DEFAULT 'assigned', -- assigned, en_route, delivered, picked_up, completed
    proof_photo_url TEXT,
    PRIMARY KEY (booking_id, staff_id)
);

-- Real-time chat between customer and admin
CREATE TABLE chat_messages (
    id SERIAL PRIMARY KEY,
    customer_id INT REFERENCES customers(id),
    sender_role TEXT NOT NULL,      -- customer, admin
    message TEXT,
    sent_at TIMESTAMP DEFAULT now(),
    is_read BOOLEAN DEFAULT FALSE
);

-- Expense / bookkeeping tracking (repairs, fuel, staff pay, etc.)
CREATE TABLE expenses (
    id SERIAL PRIMARY KEY,
    category TEXT,                  -- repair, fuel, staff_pay, replacement, other
    description TEXT,
    amount NUMERIC,
    related_booking_id INT REFERENCES bookings(id),
    owner_id INT REFERENCES owners(id),
    expense_date DATE DEFAULT CURRENT_DATE
);

-- Notifications (booking updates, job assignments, reminders)
CREATE TABLE notifications (
    id SERIAL PRIMARY KEY,
    user_id INT REFERENCES users(id),
    type TEXT,                      -- booking_update, job_assigned, reminder, overdue, chat
    message TEXT,
    is_read BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT now()
);

-- Damage/inspection reports
CREATE TABLE damage_reports (
    id SERIAL PRIMARY KEY,
    booking_id INT REFERENCES bookings(id),
    inventory_unit_id INT REFERENCES inventory_units(id),
    description TEXT,
    charge_amount NUMERIC,
    photo_before_url TEXT,
    photo_after_url TEXT
);

-- Vouchers/loyalty
CREATE TABLE vouchers (
    id SERIAL PRIMARY KEY,
    customer_id INT REFERENCES customers(id),
    code TEXT UNIQUE,
    discount_percent NUMERIC,
    is_used BOOLEAN DEFAULT FALSE,
    expires_at DATE
);

-- Delivery zones and fees
CREATE TABLE delivery_zones (
    id SERIAL PRIMARY KEY,
    zone_name TEXT,                 -- e.g. 'Within 5km', 'Quezon City proper'
    base_fee NUMERIC,
    per_km_rate NUMERIC,
    max_km NUMERIC
);

-- Optional add-ons/bundles (linens, backdrops, sound system, etc.)
CREATE TABLE addons (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    rate NUMERIC,
    owner_id INT REFERENCES owners(id)  -- addons can be owned too, same split logic applies
);

CREATE TABLE booking_addons (
    booking_id INT REFERENCES bookings(id),
    addon_id INT REFERENCES addons(id),
    quantity INT DEFAULT 1,
    rate_used NUMERIC,
    PRIMARY KEY (booking_id, addon_id)
);

-- Reviews after completed bookings
CREATE TABLE reviews (
    id SERIAL PRIMARY KEY,
    booking_id INT REFERENCES bookings(id),
    customer_id INT REFERENCES customers(id),
    rating INT CHECK (rating BETWEEN 1 AND 5),
    comment TEXT,
    created_at TIMESTAMP DEFAULT now()
);

-- Referral tracking
CREATE TABLE referrals (
    id SERIAL PRIMARY KEY,
    referrer_customer_id INT REFERENCES customers(id),
    referred_customer_id INT REFERENCES customers(id),
    reward_voucher_id INT REFERENCES vouchers(id),
    created_at TIMESTAMP DEFAULT now()
);

-- Audit log - tracks who changed what, critical once multiple people have access
CREATE TABLE audit_log (
    id SERIAL PRIMARY KEY,
    user_id INT REFERENCES users(id),
    action TEXT,                    -- e.g. 'approved_booking', 'changed_price', 'marked_damaged'
    target_table TEXT,
    target_id INT,
    details TEXT,
    created_at TIMESTAMP DEFAULT now()
);

-- Login sessions (if not using a third-party auth provider)
CREATE TABLE sessions (
    id SERIAL PRIMARY KEY,
    user_id INT REFERENCES users(id),
    token TEXT UNIQUE,
    expires_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT now()
);

-- ============================================================
-- Business settings (Section 8 - T&Cs template numbers, admin-editable
-- single-row config so deposit %, damage deposit, late/cleaning fees,
-- and cancellation windows can be finalized without a code change).
-- ============================================================
CREATE TABLE business_settings (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),  -- enforces a single row
    deposit_percent NUMERIC DEFAULT 30,            -- Section 8.1: 30-50%
    damage_deposit_amount NUMERIC DEFAULT 300,      -- Section 8.1: ₱300-500 per set
    rental_window_hours NUMERIC DEFAULT 6,          -- Section 8.2
    late_fee_per_hour NUMERIC DEFAULT 100,          -- Section 8.2
    cleaning_fee_per_item NUMERIC DEFAULT 100,      -- Section 8.4: ₱100-150 per item
    full_refund_days_before INT DEFAULT 7,          -- Section 8.5
    partial_refund_days_before INT DEFAULT 3,       -- Section 8.5
    partial_refund_percent NUMERIC DEFAULT 50,      -- Section 8.5
    updated_at TIMESTAMP DEFAULT now()
);
INSERT INTO business_settings (id) VALUES (1);

-- Terms & Conditions acceptance (Section 8 - digital e-signature step).
-- The exact rendered text is snapshotted onto the booking at acceptance
-- time, so what the customer agreed to stays provable even if
-- business_settings numbers change later.
ALTER TABLE bookings ADD COLUMN terms_accepted_at TIMESTAMP;
ALTER TABLE bookings ADD COLUMN terms_snapshot TEXT;

-- ============================================================
-- Indexes (Section 6 - Non-Functional Requirements: Performance)
-- ============================================================
CREATE INDEX idx_bookings_event_date ON bookings(event_date);
CREATE INDEX idx_bookings_status ON bookings(status);
CREATE INDEX idx_bookings_customer ON bookings(customer_id);
CREATE INDEX idx_customers_risk_flag ON customers(risk_flag);
CREATE INDEX idx_inventory_units_status ON inventory_units(status);
CREATE INDEX idx_inventory_units_batch ON inventory_units(batch_id);
CREATE INDEX idx_inventory_batches_owner ON inventory_batches(owner_id);
CREATE INDEX idx_booking_items_booking ON booking_items(booking_id);
CREATE INDEX idx_earnings_owner ON earnings(owner_id);
CREATE INDEX idx_earnings_booking ON earnings(booking_id);
CREATE INDEX idx_users_email ON users(email);
CREATE INDEX idx_sessions_token ON sessions(token);
CREATE INDEX idx_chat_customer ON chat_messages(customer_id);
