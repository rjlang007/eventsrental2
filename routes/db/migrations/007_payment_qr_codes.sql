-- Migration: static payment QR codes on quotations/receipts (Phase 2, item #7)
--
-- Context: no PayMongo/merchant API account exists yet, and the answer was
-- explicitly "no API integration — just embed a static personal/business
-- GCash or Maya QR code." Payment confirmation stays exactly as it already
-- works today (customer submits proof via PATCH /bookings/:id/payment,
-- which only ever moves a booking to pending_review — see routes/
-- bookings.js — admin reviews the proof and marks it manually). Nothing
-- about that confirmation flow changes here; this migration only adds a
-- place to store the QR image(s) admin wants displayed so customers know
-- where to send money in the first place.
--
-- Adds:
--   1. payment_qr_codes — one row per account admin wants to show (e.g. a
--      personal GCash account AND a separate Maya account). Deliberately a
--      table, not fixed business_settings columns, since "I use my own QR
--      codes in the accounts only" implies more than one may exist and
--      admin may want to add/retire one without a schema change.
--      image_url is a PUBLIC path (served via express.static from
--      public/uploads/payment-qr/, NOT the private uploads/ directory used
--      for payment proofs) — a customer viewing a pre-booking quotation
--      may not be logged in yet, so the QR image itself must be
--      unauthenticated to load, unlike proof-of-payment uploads.
--   2. business_settings.payment_instructions — optional free-text admin
--      note rendered alongside the QR(s) (e.g. "Send the exact deposit
--      amount, then upload your GCash reference number on your booking
--      page"). Kept separate from the fixed Section 8 T&Cs text so admin
--      can edit it independently without touching the legal terms.
--
-- Run this once against your existing database:
--   psql $env:DATABASE_URL -f db/migrations/007_payment_qr_codes.sql

CREATE TABLE IF NOT EXISTS payment_qr_codes (
    id SERIAL PRIMARY KEY,
    provider TEXT NOT NULL,           -- display label, e.g. 'GCash', 'Maya'
    account_name TEXT,                -- name on the account, shown under the QR so the
                                       -- customer can confirm they're paying the right person
    account_number TEXT,              -- phone/account number, shown under the QR as a
                                       -- fallback for manual bank/e-wallet transfer
    image_url TEXT NOT NULL,          -- public path, e.g. /uploads/payment-qr/xxxx.png
    display_order INT DEFAULT 0,      -- admin-controlled ordering when more than one is active
    is_active BOOLEAN DEFAULT true,   -- inactive = hidden from quotations/receipts without
                                       -- deleting the row (e.g. an account closed for a season)
    created_at TIMESTAMP DEFAULT now()
);

ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS payment_instructions TEXT;
