-- Migration: stage-specific photo proof at drop-off and pickup
--
-- booking_staff.proof_photo_url (migration ...) is a single column that
-- gets overwritten every time job_status changes - so a delivery job that
-- goes assigned -> en_route -> delivered -> picked_up -> completed loses
-- the drop-off photo the moment a pickup photo is taken. That makes it
-- useless as "proof" for a dispute about what condition/quantity of items
-- were actually left at the venue vs what came back.
--
-- This adds two independent, never-overwritten photo slots per job
-- assignment: one for the delivered/drop-off milestone, one for the
-- picked_up/return milestone. Multiple photos per stage are supported via
-- a JSON array column rather than a single URL, since a delivery person
-- may reasonably want more than one angle.

ALTER TABLE booking_staff ADD COLUMN IF NOT EXISTS dropoff_photo_urls JSONB DEFAULT '[]'::jsonb;
ALTER TABLE booking_staff ADD COLUMN IF NOT EXISTS dropoff_photo_at TIMESTAMP;
ALTER TABLE booking_staff ADD COLUMN IF NOT EXISTS pickup_photo_urls JSONB DEFAULT '[]'::jsonb;
ALTER TABLE booking_staff ADD COLUMN IF NOT EXISTS pickup_photo_at TIMESTAMP;

COMMENT ON COLUMN booking_staff.dropoff_photo_urls IS 'Array of photo URLs captured at the delivered/drop-off milestone. Never overwritten once set - see PATCH /staff/jobs/:bookingId/:staffId/photos.';
COMMENT ON COLUMN booking_staff.pickup_photo_urls IS 'Array of photo URLs captured at the picked_up/return milestone. Never overwritten once set.';
