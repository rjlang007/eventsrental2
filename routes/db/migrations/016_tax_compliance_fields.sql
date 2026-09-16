-- Migration 016: business registration / tax fields on business_settings.
--
-- These are purely informational fields an admin fills in once they've
-- registered with DTI/BIR. Nothing in the app *requires* them to be set -
-- the business can keep operating with them blank - but once
-- receipts_are_bir_registered is true, services/receipt.js switches the
-- printed document from "Provisional Receipt" to "Official Receipt" and
-- prints the TIN / ATP details on it. Until then, the document is
-- correctly labeled as provisional so it doesn't overstate what it is.
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS registered_business_name TEXT;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS tin TEXT;                         -- BIR Taxpayer Identification Number, format 000-000-000-000
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS dti_registration_number TEXT;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS bir_cor_number TEXT;              -- Certificate of Registration (BIR Form 2303) number
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS receipt_authority_number TEXT;    -- Authority-to-Print (ATP) number, or CAS/POS accreditation number
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS receipts_are_bir_registered BOOLEAN DEFAULT false;
ALTER TABLE business_settings ADD COLUMN IF NOT EXISTS next_receipt_number INTEGER DEFAULT 1; -- sequential, gap-free numbering per BIR requirements
