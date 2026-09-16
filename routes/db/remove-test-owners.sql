-- One-time cleanup (not a schema migration - nothing here changes table
-- structure). Removes the leftover test/placeholder owner rows ('Mother',
-- 'Wife', 'You') that existed from earlier seeding/testing, now that
-- Randall and Therese are the real owners with real investment %s set.
--
-- Left untouched: Randall, Therese, and "Business" (id 4, 0% investment,
-- runs_business = false) - that one wasn't part of the removal request.
-- Since it's at 0% it doesn't affect the split either way; say the word
-- if you want that one gone too and I'll give you a follow-up script.
--
-- Wrapped in a transaction: if 'Mother', 'Wife', or 'You' turn out to be
-- referenced by real data elsewhere (an inventory_batches, earnings, or
-- addons row recorded against their owner_id - unlikely for test rows,
-- but the DB enforces it either way), the whole thing rolls back with a
-- clear foreign-key error instead of partially deleting. If that happens,
-- deactivate them instead (PATCH /owners/:id/status { is_active: false })
-- rather than force a delete, since that data is worth keeping intact.
--
-- Run once:
--   psql $env:DATABASE_URL -f db/remove-test-owners.sql

BEGIN;

-- A login account (users.linked_owner_id) pointing at one of these would
-- otherwise block the delete. Unlink rather than delete the user account
-- itself, so nobody's login silently disappears as a side effect.
UPDATE users SET linked_owner_id = NULL
WHERE linked_owner_id IN (SELECT id FROM owners WHERE name IN ('Mother', 'Wife', 'You'));

DELETE FROM owners WHERE name IN ('Mother', 'Wife', 'You');

COMMIT;

-- Sanity check - should show only the owners you actually want left,
-- and the total below should read exactly 100.00.
SELECT id, name, investment_percent, is_active, runs_business FROM owners ORDER BY id;
SELECT SUM(investment_percent) AS active_investment_percent_total FROM owners WHERE is_active = true;
