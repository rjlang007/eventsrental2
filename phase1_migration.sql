-- Phase 1 migration — service fee model
-- Safe to run more than once (IF NOT EXISTS on every ADD COLUMN).
-- Run this in Supabase → SQL Editor, then run the verification query at the bottom.

ALTER TABLE owners ADD COLUMN IF NOT EXISTS receives_service_fees BOOLEAN DEFAULT false;
ALTER TABLE earnings ADD COLUMN IF NOT EXISTS entry_type TEXT DEFAULT 'item_earnings';
ALTER TABLE earnings ADD COLUMN IF NOT EXISTS source_owner_id INT REFERENCES owners(id);
ALTER TABLE earnings ADD COLUMN IF NOT EXISTS service_fee_amount NUMERIC DEFAULT 0;

-- Randall ("You") is the primary owner: he collects service fees, and takes
-- no business cut from himself.
UPDATE owners SET receives_service_fees = true, business_cut_percent = 0 WHERE name = 'You';

-- Verification — run this after the above and check the output before touching any code:
-- Expect: 'You' has receives_service_fees = t and business_cut_percent = 0;
-- 'Wife' and 'Mother' have receives_service_fees = f (or NULL, which the app treats as false).
SELECT id, name, business_cut_percent, receives_service_fees FROM owners ORDER BY id;
