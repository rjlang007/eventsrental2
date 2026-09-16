// Event Layout Designer - save/load endpoints for the customer-facing 2D
// floor-plan tool (public/layout-designer.html + layout-designer.js).
//
// Each saved design is one row: a JSONB blob holding the venue dimensions
// and every item the customer placed (tables, chairs, tents, etc.) plus
// their position/rotation/size. There's no server-side validation of the
// *shape* of layout_data beyond "it's an object" - this is a planning
// sketch, not something that drives inventory or pricing, so we stay
// permissive and let the client own the schema.
const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole, numericParamGuard } = require('../middleware/auth');

router.param('id', numericParamGuard('Layout id'));
router.param('bookingId', numericParamGuard('Booking id'));

// A delivery_staff account may only ever see a layout attached to a job
// it's actually assigned to (same principle as routes/bookings.js and
// routes/damage.js) - never any customer's floor plan by guessing an id.
async function isStaffAssignedToBooking(bookingId, staffId) {
  const { rows } = await pool.query(
    'SELECT 1 FROM booking_staff WHERE booking_id = $1 AND staff_id = $2',
    [bookingId, staffId]
  );
  return rows.length > 0;
}

const MAX_NAME_LENGTH = 120;
// Generous but bounded - a few hundred items with notes/labels is still
// well under this, while an accidental infinite-loop client bug can't
// balloon a single row without limit.
const MAX_LAYOUT_BYTES = 2 * 1024 * 1024; // 2MB

function validateLayoutPayload(body) {
  const { name, layout_data, booking_id } = body || {};
  if (layout_data !== undefined && (typeof layout_data !== 'object' || layout_data === null || Array.isArray(layout_data))) {
    return 'layout_data must be an object';
  }
  if (layout_data && Buffer.byteLength(JSON.stringify(layout_data)) > MAX_LAYOUT_BYTES) {
    return 'Layout is too large to save';
  }
  if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
    return 'name must be a non-empty string';
  }
  if (name && name.length > MAX_NAME_LENGTH) {
    return `name must be ${MAX_NAME_LENGTH} characters or fewer`;
  }
  if (booking_id !== undefined && booking_id !== null && !/^\d+$/.test(String(booking_id))) {
    return 'booking_id must be a positive integer';
  }
  return null;
}

// POST /layouts - create a new saved layout for the signed-in customer.
router.post('/', requireAuth, requireRole('customer'), async (req, res) => {
  const customer_id = req.user.linked_customer_id;
  if (!customer_id) return res.status(400).json({ error: 'No customer profile linked to this account' });

  const validationError = validateLayoutPayload(req.body);
  if (validationError) return res.status(400).json({ error: validationError });

  const { name = 'Untitled layout', layout_data = {}, booking_id = null } = req.body;

  if (booking_id) {
    const { rows } = await pool.query('SELECT customer_id FROM bookings WHERE id = $1', [booking_id]);
    if (!rows[0]) return res.status(404).json({ error: 'Booking not found' });
    if (rows[0].customer_id !== customer_id) {
      return res.status(403).json({ error: 'That booking does not belong to you' });
    }
  }

  const { rows } = await pool.query(
    `INSERT INTO event_layouts (customer_id, booking_id, name, layout_data)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [customer_id, booking_id, name.trim(), layout_data]
  );
  res.status(201).json(rows[0]);
});

// GET /layouts - customers see their own saved layouts (newest first);
// admins can list any customer's via ?customer_id=.
router.get('/', requireAuth, requireRole('customer', 'admin'), async (req, res) => {
  const params = [];
  let where = '';

  if (req.user.role === 'customer') {
    params.push(req.user.linked_customer_id);
    where = `WHERE el.customer_id = $${params.length}`;
  } else if (req.query.customer_id) {
    if (!/^\d+$/.test(req.query.customer_id)) {
      return res.status(400).json({ error: 'customer_id must be a positive integer' });
    }
    params.push(req.query.customer_id);
    where = `WHERE el.customer_id = $${params.length}`;
  }

  // Summary list only (id/name/dates/booking) - not the full layout_data
  // blob, so the "My Layouts" list loads fast even with many saved designs.
  const { rows } = await pool.query(
    `SELECT el.id, el.name, el.booking_id, el.created_at, el.updated_at,
            jsonb_array_length(COALESCE(el.layout_data->'items', '[]'::jsonb)) AS item_count
     FROM event_layouts el
     ${where}
     ORDER BY el.updated_at DESC`,
    params
  );
  res.json(rows);
});

// GET /layouts/booking/:bookingId - every layout the customer attached to
// a given booking. Lets staff pull up "what did the customer plan?" from
// the job itself instead of needing a layout id. Read-only by convention
// (the setup/delivery crew reference it, they don't edit a customer's plan).
router.get('/booking/:bookingId', requireAuth, requireRole('customer', 'admin', 'delivery_staff'), async (req, res) => {
  const bookingId = req.params.bookingId;
  const { rows: bookingRows } = await pool.query('SELECT customer_id FROM bookings WHERE id = $1', [bookingId]);
  if (!bookingRows[0]) return res.status(404).json({ error: 'Booking not found' });

  if (req.user.role === 'customer' && bookingRows[0].customer_id !== req.user.linked_customer_id) {
    return res.status(403).json({ error: 'That booking does not belong to you' });
  }
  if (req.user.role === 'delivery_staff' && !(await isStaffAssignedToBooking(bookingId, req.user.linked_staff_id))) {
    return res.status(403).json({ error: 'You are not assigned to this job' });
  }

  const { rows } = await pool.query(
    'SELECT * FROM event_layouts WHERE booking_id = $1 ORDER BY updated_at DESC',
    [bookingId]
  );
  res.json(rows);
});

// GET /layouts/:id - fetch one full layout (with its layout_data).
// delivery_staff gets read-only access, and only for a layout attached to
// a job they're actually assigned to - never any customer's by guessing.
router.get('/:id', requireAuth, requireRole('customer', 'admin', 'delivery_staff'), async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM event_layouts WHERE id = $1', [req.params.id]);
  const layout = rows[0];
  if (!layout) return res.status(404).json({ error: 'Layout not found' });
  if (req.user.role === 'customer' && layout.customer_id !== req.user.linked_customer_id) {
    return res.status(403).json({ error: 'Forbidden - not your layout' });
  }
  if (req.user.role === 'delivery_staff') {
    if (!layout.booking_id || !(await isStaffAssignedToBooking(layout.booking_id, req.user.linked_staff_id))) {
      return res.status(403).json({ error: 'Forbidden - not your job' });
    }
  }
  res.json(layout);
});

// PUT /layouts/:id - save changes (rename, edit the floor plan, attach/
// detach a booking). Customer must own it; admin can edit any (e.g. to
// tidy up on a customer's behalf over the phone).
router.put('/:id', requireAuth, requireRole('customer', 'admin'), async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM event_layouts WHERE id = $1', [req.params.id]);
  const layout = rows[0];
  if (!layout) return res.status(404).json({ error: 'Layout not found' });
  if (req.user.role === 'customer' && layout.customer_id !== req.user.linked_customer_id) {
    return res.status(403).json({ error: 'Forbidden - not your layout' });
  }

  const validationError = validateLayoutPayload(req.body);
  if (validationError) return res.status(400).json({ error: validationError });

  const name = req.body.name !== undefined ? req.body.name.trim() : layout.name;
  const layout_data = req.body.layout_data !== undefined ? req.body.layout_data : layout.layout_data;
  let booking_id = req.body.booking_id !== undefined ? req.body.booking_id : layout.booking_id;

  if (booking_id) {
    const { rows: bookingRows } = await pool.query('SELECT customer_id FROM bookings WHERE id = $1', [booking_id]);
    if (!bookingRows[0]) return res.status(404).json({ error: 'Booking not found' });
    if (bookingRows[0].customer_id !== layout.customer_id) {
      return res.status(403).json({ error: 'That booking does not belong to this customer' });
    }
  }

  const { rows: updated } = await pool.query(
    `UPDATE event_layouts SET name = $1, layout_data = $2, booking_id = $3, updated_at = now()
     WHERE id = $4 RETURNING *`,
    [name, layout_data, booking_id, req.params.id]
  );
  res.json(updated[0]);
});

// DELETE /layouts/:id
router.delete('/:id', requireAuth, requireRole('customer', 'admin'), async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM event_layouts WHERE id = $1', [req.params.id]);
  const layout = rows[0];
  if (!layout) return res.status(404).json({ error: 'Layout not found' });
  if (req.user.role === 'customer' && layout.customer_id !== req.user.linked_customer_id) {
    return res.status(403).json({ error: 'Forbidden - not your layout' });
  }
  await pool.query('DELETE FROM event_layouts WHERE id = $1', [req.params.id]);
  res.status(204).end();
});

module.exports = router;
