const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole, requireSelfOrAdmin, numericParamGuard } = require('../middleware/auth');

router.param('id', numericParamGuard('Owner id'));

// GET /owners - admin only (full list); Section L permissions matrix
router.get('/', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM owners ORDER BY id');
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
  const { name, business_cut_percent, contact_info } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });

  const { rows } = await pool.query(
    `INSERT INTO owners (name, business_cut_percent, contact_info)
     VALUES ($1, COALESCE($2, 20), $3) RETURNING *`,
    [name, business_cut_percent, contact_info || null]
  );
  res.status(201).json(rows[0]);
});

// PATCH /owners/:id - admin can change anything incl. business cut %; an Owner
// account can update their own contact_info only (Section K.4 "Manage own
// profile" / Section L). Mirrors the self-vs-admin field gating already used
// in routes/customers.js so a non-admin can never touch the business_cut_percent.
router.patch('/:id', requireAuth, requireSelfOrAdmin('id'), async (req, res) => {
  const isAdmin = req.user.role === 'admin';
  const { contact_info } = req.body;
  const { name, business_cut_percent } = isAdmin ? req.body : {};

  const { rows } = await pool.query(
    `UPDATE owners SET
       name = COALESCE($1, name),
       business_cut_percent = COALESCE($2, business_cut_percent),
       contact_info = COALESCE($3, contact_info)
     WHERE id = $4 RETURNING *`,
    [name, business_cut_percent, contact_info, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Owner not found' });

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'updated_owner', 'owners', $2, $3)`,
    [req.user.sub, req.params.id, JSON.stringify(req.body)]
  );

  res.json(rows[0]);
});

// GET /owners/:id/earnings - per-transaction breakdown (Section A, K.4, M "My Earnings")
// Admin sees any owner's earnings; an Owner account only sees their own.
router.get('/:id/earnings', requireAuth, requireSelfOrAdmin('id'), async (req, res) => {
  // entry_type distinguishes "my own item revenue" (item_earnings) from
  // "a service fee I collected from someone else's booking" (service_fee_income) -
  // the LEFT JOIN resolves source_owner_id to a readable name so the caller
  // doesn't have to look it up separately. This is required for DTI/tax
  // transparency: every row must say what it is and, if a fee, whose booking
  // it came from.
  const { rows } = await pool.query(
    `SELECT
        e.id, e.booking_id, b.event_date, b.status AS booking_status,
        e.item_gross, e.allocated_operational_cost, e.adjusted_gross,
        e.business_cut, e.service_fee_amount, e.net_amount, e.payout_status,
        e.entry_type, e.source_owner_id, so.name AS source_owner_name, e.explanation
     FROM earnings e
     JOIN bookings b ON b.id = e.booking_id
     LEFT JOIN owners so ON so.id = e.source_owner_id
     WHERE e.owner_id = $1
     ORDER BY b.event_date DESC`,
    [req.params.id]
  );

  const totals = rows.reduce(
    (acc, r) => {
      const net = Number(r.net_amount || 0);
      acc.total_net += net;
      if (r.entry_type === 'service_fee_income') {
        acc.total_service_fee_income += net;
      } else {
        acc.total_item_earnings += net;
      }
      if (r.payout_status === 'pending') acc.pending_payout += net;
      return acc;
    },
    { total_net: 0, total_item_earnings: 0, total_service_fee_income: 0, pending_payout: 0 }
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
