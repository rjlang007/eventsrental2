const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole, requireSelfOrAdmin, numericParamGuard } = require('../middleware/auth');

router.param('id', numericParamGuard('Owner id'));

// GET /owners - admin only (full list, including inactive so the admin can
// still see/reactivate a removed owner); Section L permissions matrix
router.get('/', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM owners ORDER BY is_active DESC, id');
  res.json(rows);
});

// GET /owners/:id - admin, or the owner themself
router.get('/:id', requireAuth, requireSelfOrAdmin('id'), async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM owners WHERE id = $1', [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'Owner not found' });
  res.json(rows[0]);
});

// POST /owners - admin only, e.g. adding a new co-owner
router.post('/', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, investment_percent, contact_info, runs_business } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });

  if (investment_percent != null && (isNaN(investment_percent) || investment_percent < 0 || investment_percent > 100)) {
    return res.status(400).json({ error: 'investment_percent must be a number between 0 and 100' });
  }

  const { rows } = await pool.query(
    `INSERT INTO owners (name, investment_percent, contact_info, runs_business, is_active)
     VALUES ($1, COALESCE($2, 0), $3, COALESCE($4, false), true) RETURNING *`,
    [name, investment_percent, contact_info || null, runs_business]
  );

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'added_owner', 'owners', $2, $3)`,
    [req.user.sub, rows[0].id, JSON.stringify({ name, investment_percent: investment_percent || 0 })]
  );

  // A brand-new owner starts with whatever investment_percent was given
  // (0 if omitted) - this immediately changes the shared-pool math for every
  // OTHER active owner too, since shares are computed against the live sum
  // each time a booking completes (services/earnings.js). Nothing else to
  // wire up: the split is responsive by construction.
  await warnIfNotBalanced(res, rows[0]);
  res.status(201).json(rows[0]);
});

// PATCH /owners/:id - admin only. Owner accounts (Mother/Wife) are
// monitor-only per Section L: they can view their own profile/earnings via
// the GET routes below, but can't edit anything themselves - including
// their own contact_info - so every change (including a phone/email
// update) goes through Randall/admin.
router.patch('/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, investment_percent, contact_info, runs_business, is_active } = req.body;

  if (investment_percent != null && (isNaN(investment_percent) || investment_percent < 0 || investment_percent > 100)) {
    return res.status(400).json({ error: 'investment_percent must be a number between 0 and 100' });
  }

  const { rows } = await pool.query(
    `UPDATE owners SET
       name = COALESCE($1, name),
       investment_percent = COALESCE($2, investment_percent),
       contact_info = COALESCE($3, contact_info),
       runs_business = COALESCE($4, runs_business),
       is_active = COALESCE($5, is_active)
     WHERE id = $6 RETURNING *`,
    [name, investment_percent, contact_info, runs_business, is_active, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Owner not found' });

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'updated_owner', 'owners', $2, $3)`,
    [req.user.sub, req.params.id, JSON.stringify(req.body)]
  );

  await warnIfNotBalanced(res, rows[0]);
  res.json(rows[0]);
});

// PATCH /owners/:id/status - admin only. Dedicated enable/disable endpoint
// for "removing" a shareholder without deleting their historical record
// (earnings/inventory-batch/addon rows still reference owners.id, so a hard
// DELETE would either fail on the foreign key or destroy audit history).
// Deactivating an owner here means: they stop appearing in future earnings
// splits (services/earnings.js only queries is_active owners) and stop
// counting toward the "investment % should sum to 100" check below - but
// every past earnings row they already have stays exactly as it was.
// Reactivating (is_active: true) brings them back into the next split.
router.patch('/:id/status', requireAuth, requireRole('admin'), async (req, res) => {
  const { is_active } = req.body;
  if (typeof is_active !== 'boolean') {
    return res.status(400).json({ error: 'is_active (boolean) is required' });
  }

  const { rows } = await pool.query(
    `UPDATE owners SET is_active = $1 WHERE id = $2 RETURNING *`,
    [is_active, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Owner not found' });

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, $2, 'owners', $3, $4)`,
    [req.user.sub, is_active ? 'reactivated_owner' : 'removed_owner', req.params.id, JSON.stringify({ is_active })]
  );

  await warnIfNotBalanced(res, rows[0]);
  res.json(rows[0]);
});

// Adds an `investment_percent_total` warning to the response if all ACTIVE
// owners' investment_percent don't sum to 100 - doesn't block the save (so
// you can update owners one at a time), just flags it so it doesn't
// silently distort every future booking's earnings split. Inactive
// (removed) owners are excluded from this check since they no longer
// receive a share.
async function warnIfNotBalanced(res, savedOwner) {
  const { rows } = await pool.query('SELECT COALESCE(SUM(investment_percent), 0) AS total FROM owners WHERE is_active = true');
  const total = Number(rows[0].total);
  if (Math.abs(total - 100) > 0.01) {
    res.set('X-Investment-Percent-Total', String(total));
  }
  return total;
}

// GET /owners/:id/earnings - per-transaction breakdown (Section A, K.4, M "My Earnings")
// Admin sees any owner's earnings; an Owner account only sees their own.
router.get('/:id/earnings', requireAuth, requireSelfOrAdmin('id'), async (req, res) => {
  // entry_type distinguishes "my investment share of a booking's shared
  // profit pool" (investment_share) from "personal late/cleaning fee income
  // that isn't split with co-owners" (personal_fee_income) - this matters
  // for DTI/tax transparency: every row must say what it is and how it was
  // calculated (see explanation).
  const { rows } = await pool.query(
    `SELECT
        e.id, e.booking_id, b.event_date, b.status AS booking_status,
        e.order_gross, e.operational_cost, e.adjusted_gross,
        e.management_fee_percent, e.management_fee_amount, e.distributable_amount,
        e.investment_percent_used, e.investment_share_amount, e.net_amount,
        e.payout_status, e.entry_type, e.explanation
     FROM earnings e
     JOIN bookings b ON b.id = e.booking_id
     WHERE e.owner_id = $1
     ORDER BY b.event_date DESC`,
    [req.params.id]
  );

  const totals = rows.reduce(
    (acc, r) => {
      const net = Number(r.net_amount || 0);
      acc.total_net += net;
      if (r.entry_type === 'personal_fee_income') {
        acc.total_personal_fee_income += net;
      } else {
        acc.total_investment_share += net;
      }
      if (r.payout_status === 'pending') acc.pending_payout += net;
      return acc;
    },
    { total_net: 0, total_investment_share: 0, total_personal_fee_income: 0, pending_payout: 0 }
  );

  res.json({ transactions: rows, totals });
});

// PATCH /owners/earnings/:earningsId/payout - admin marks a specific booking payout as paid
router.patch(
  '/earnings/:earningsId/payout',
  requireAuth,
  requireRole('admin'),
  async (req, res) => {
    const { rows } = await pool.query(
      `UPDATE earnings SET payout_status = 'paid' WHERE id = $1 RETURNING *`,
      [req.params.earningsId]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Earnings record not found' });

    await pool.query(
      `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
       VALUES ($1, 'marked_payout_paid', 'earnings', $2, NULL)`,
      [req.user.sub, req.params.earningsId]
    );

    res.json(rows[0]);
  }
);

module.exports = router;
