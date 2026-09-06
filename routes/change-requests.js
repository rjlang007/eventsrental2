const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole, numericParamGuard } = require('../middleware/auth');
const { notifyUser, broadcast } = require('../services/notify');

router.param('id', numericParamGuard('Change request id'));

// A customer can ask to change a booking any time before it's finished
// (cancelling and rebooking from scratch shouldn't be the only option) —
// but not once it's already in a terminal state.
const NOT_YET_TERMINAL = ['inquiry', 'pending_review', 'confirmed', 'ongoing'];

// POST /change-requests — customer asks to modify their own booking
router.post('/', requireAuth, requireRole('customer'), async (req, res) => {
  const { booking_id, requested_changes } = req.body;
  if (!booking_id || !requested_changes || !requested_changes.trim()) {
    return res.status(400).json({ error: 'booking_id and requested_changes are required' });
  }

  const { rows: bookingRows } = await pool.query(
    'SELECT * FROM bookings WHERE id = $1 AND customer_id = $2',
    [booking_id, req.user.linked_customer_id]
  );
  const booking = bookingRows[0];
  if (!booking) {
    return res.status(403).json({ error: 'You can only request changes on your own bookings' });
  }
  if (!NOT_YET_TERMINAL.includes(booking.status)) {
    return res.status(400).json({ error: `Cannot request a change on a booking that is already ${booking.status}` });
  }

  const { rows } = await pool.query(
    `INSERT INTO change_requests (booking_id, customer_id, requested_changes)
     VALUES ($1, $2, $3) RETURNING *`,
    [booking_id, req.user.linked_customer_id, requested_changes.trim()]
  );

  const io = req.app.get('io');
  broadcast(io, 'admin_room', 'new_change_request', { change_request_id: rows[0].id, booking_id });

  res.status(201).json(rows[0]);
});

// GET /change-requests — admin queue. Optional ?status=pending|approved|rejected
router.get('/', requireAuth, requireRole('admin', 'owner'), async (req, res) => {
  const { status } = req.query;
  const params = [];
  let where = '';
  if (status) { params.push(status); where = 'WHERE cr.status = $1'; }
  const { rows } = await pool.query(
    `SELECT cr.*, b.event_date, b.status AS booking_status, c.name AS customer_name, c.contact_number
     FROM change_requests cr
     JOIN bookings b ON b.id = cr.booking_id
     JOIN customers c ON c.id = cr.customer_id
     ${where}
     ORDER BY cr.status = 'pending' DESC, cr.created_at DESC`,
    params
  );
  res.json(rows);
});

// GET /change-requests/:id — single record, own or admin
router.get('/:id', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT cr.*, b.event_date, b.status AS booking_status, c.name AS customer_name
     FROM change_requests cr
     JOIN bookings b ON b.id = cr.booking_id
     JOIN customers c ON c.id = cr.customer_id
     WHERE cr.id = $1`,
    [req.params.id]
  );
  const cr = rows[0];
  if (!cr) return res.status(404).json({ error: 'Change request not found' });
  if (req.user.role === 'customer' && cr.customer_id !== req.user.linked_customer_id) {
    return res.status(403).json({ error: 'Forbidden — not your request' });
  }
  res.json(cr);
});

// PATCH /change-requests/:id — admin approves or rejects. Free-text queue:
// applying the actual change (new date, new items, etc.) is still a manual
// admin edit elsewhere — this just records the decision and notifies the
// customer, same as booking review notes do for the booking itself.
router.patch('/:id', requireAuth, requireRole('admin', 'owner'), async (req, res) => {
  const { decision, admin_notes } = req.body;
  if (!['approve', 'reject'].includes(decision)) {
    return res.status(400).json({ error: "decision must be 'approve' or 'reject'" });
  }
  const status = decision === 'approve' ? 'approved' : 'rejected';

  const { rows } = await pool.query(
    `UPDATE change_requests
     SET status = $1, admin_notes = $2, resolved_by = $3, resolved_at = now()
     WHERE id = $4 AND status = 'pending' RETURNING *`,
    [status, admin_notes || null, req.user.sub, req.params.id]
  );
  if (!rows[0]) {
    return res.status(409).json({ error: 'Change request not found or already resolved' });
  }
  const cr = rows[0];

  const { rows: userRows } = await pool.query(
    'SELECT id FROM users WHERE linked_customer_id = $1', [cr.customer_id]
  );
  const io = req.app.get('io');
  if (userRows[0]) {
    await notifyUser(
      pool, io, userRows[0].id, 'change_request_update',
      `Your requested change to booking #${cr.booking_id} was ${status}.${admin_notes ? ` Note: ${admin_notes}` : ''}`
    ).catch(() => {});
  }
  broadcast(io, 'admin_room', 'change_request_updated', { change_request_id: cr.id, status });

  res.json(cr);
});

module.exports = router;
