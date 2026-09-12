-- Phase 1b migration — admin-editable service fee % + stored explanations
-- Run this AFTER phase1_migration.sql. Safe to re-run.

ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS service_fee_percent NUMERIC DEFAULT 20;
ALTER TABLE earnings ADD COLUMN IF NOT EXISTS explanation TEXT;

-- Verification:
-- Expect one row, service_fee_percent = 20 (or whatever Randall has already changed it to).
SELECT id, service_fee_percent FROM business_settings WHERE id = 1;
