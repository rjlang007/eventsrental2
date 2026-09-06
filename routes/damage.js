const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole, numericParamGuard } = require('../middleware/auth');
const { notifyDamageCharge } = require('../services/notification-triggers');

router.param('id', numericParamGuard('Damage report id'));

// A delivery_staff account should only be able to log damage against a
// job it's actually assigned to — same principle enforced in
// routes/bookings.js and routes/staff.js. Admins pass through untouched.
async function isStaffAssignedToBooking(bookingId, staffId) {
  const { rows } = await pool.query(
    'SELECT 1 FROM booking_staff WHERE booking_id = $1 AND staff_id = $2',
    [bookingId, staffId]
  );
  return rows.length > 0;
}

// GET /damage-reports?booking_id= — admin/owner view
router.get('/', requireAuth, requireRole('admin', 'owner'), async (req, res) => {
  const { booking_id } = req.query;
  const params = [];
  let where = '';
  if (booking_id) { params.push(booking_id); where = 'WHERE booking_id = $1'; }
  const { rows } = await pool.query(`SELECT * FROM damage_reports ${where} ORDER BY id DESC`, params);
  res.json(rows);
});

// POST /damage-reports — admin/delivery staff logs damage found during return inspection
router.post('/', requireAuth, requireRole('admin', 'delivery_staff'), async (req, res) => {
  const { booking_id, inventory_unit_id, description, charge_amount, photo_before_url, photo_after_url, waived } = req.body;
  if (!booking_id) return res.status(400).json({ error: 'booking_id is required' });

  if (req.user.role === 'delivery_staff' && !(await isStaffAssignedToBooking(booking_id, req.user.linked_staff_id))) {
    return res.status(403).json({ error: 'Forbidden — not your job' });
  }

  // Waiving a charge is an admin-only decision everywhere else (see PATCH
  // /:id/waive below) — a delivery_staff account logging the report
  // shouldn't be able to grant itself a waiver in the same request by
  // just passing waived:true. Silently ignore the field from anyone but
  // an admin rather than trusting it from the request body.
  const isWaived = req.user.role === 'admin' && !!waived;

  // Phase 2 item #6: once the damage-report window is closed (auto or
  // manual), the booking is considered settled — block a late report from
  // silently reopening something the system/admin already marked done.
  const { rows: bookingRows } = await pool.query('SELECT damage_window_closed_at FROM bookings WHERE id = $1', [booking_id]);
  if (bookingRows[0]?.damage_window_closed_at) {
    return res.status(400).json({ error: 'This booking\'s damage-report window is already closed — cannot file a new report against it' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `INSERT INTO damage_reports (booking_id, inventory_unit_id, description, charge_amount, photo_before_url, photo_after_url, waived, waived_by, waived_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [booking_id, inventory_unit_id || null, description || null, charge_amount || null, photo_before_url || null, photo_after_url || null,
       isWaived, isWaived ? req.user.sub : null, isWaived ? new Date() : null]
    );

    if (inventory_unit_id) {
      await client.query(`UPDATE inventory_units SET status = 'damaged' WHERE id = $1`, [inventory_unit_id]);
      await client.query(
        `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
         VALUES ($1, 'marked_damaged', 'inventory_units', $2, $3)`,
        [req.user.sub, inventory_unit_id, description || null]
      );
    }

    await client.query('COMMIT');

    // Let the customer know before this surfaces as a surprise on their
    // next invoice. Best-effort — never blocks the response. Skipped when
    // the charge is waived, since nothing is actually being billed.
    if (charge_amount && !isWaived) {
      notifyDamageCharge(booking_id, description || 'Damage assessed', charge_amount).catch((err) =>
        console.error('[notifyDamageCharge failed]', err.message)
      );
    }

    res.status(201).json(rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Could not log damage report' });
  } finally {
    client.release();
  }
});

// PATCH /damage-reports/:id/waive — admin waives (or un-waives) an
// already-logged charge as a courtesy. The description/amount stay on
// record either way; this only changes whether it's actually collected.
router.patch('/:id/waive', requireAuth, requireRole('admin'), async (req, res) => {
  const { waived = true } = req.body;
  const { rows } = await pool.query(
    `UPDATE damage_reports
     SET waived = $1, waived_by = $2, waived_at = $3
     WHERE id = $4 RETURNING *`,
    [!!waived, waived ? req.user.sub : null, waived ? new Date() : null, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Damage report not found' });
  res.json(rows[0]);
});

module.exports = router;
