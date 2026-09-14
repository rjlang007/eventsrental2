const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole, requireSelfOrAdmin, numericParamGuard } = require('../middleware/auth');
const { broadcast, notifyCustomer } = require('../services/notify');

router.param('id', numericParamGuard('Staff id'));
router.param('bookingId', numericParamGuard('Booking id'));
router.param('staffId', numericParamGuard('Staff id'));

// GET /staff — admin only: full list with rates
router.get('/', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM staff ORDER BY id');
  res.json(rows);
});

// POST /staff — admin only, create a staff profile
router.post('/', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, contact_number, rate_per_job } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  const { rows } = await pool.query(
    `INSERT INTO staff (name, contact_number, rate_per_job) VALUES ($1, $2, $3) RETURNING *`,
    [name, contact_number || null, rate_per_job || null]
  );
  res.status(201).json(rows[0]);
});

// PATCH /staff/:id — admin can change anything incl. pay rate; a Delivery
// Staff account can update their own name/contact_number only (Section K.2
// "Profile" / Section L "Manage own profile"). Mirrors the self-vs-admin
// field gating already used in routes/customers.js — rate_per_job can never
// be touched by the staff member themself.
router.patch('/:id(\\d+)', requireAuth, requireSelfOrAdmin('id'), async (req, res) => {
  const isAdmin = req.user.role === 'admin';
  const { name, contact_number } = req.body;
  const { rate_per_job } = isAdmin ? req.body : {};

  const { rows } = await pool.query(
    `UPDATE staff SET name = COALESCE($1,name), contact_number = COALESCE($2,contact_number),
       rate_per_job = COALESCE($3,rate_per_job) WHERE id = $4 RETURNING *`,
    [name, contact_number, rate_per_job, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Staff not found' });
  res.json(rows[0]);
});

// GET /staff/:id — admin, or the staff member themself (needed by the
// Delivery Staff portal's Profile screen).
router.get('/:id(\\d+)', requireAuth, requireSelfOrAdmin('id'), async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM staff WHERE id = $1', [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'Staff not found' });
  res.json(rows[0]);
});

// GET /staff/:id/schedule — admin, or the staff member themself (Section K.2 "My Schedule")
router.get('/:id/schedule', requireAuth, requireSelfOrAdmin('id'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT bs.*, b.event_date, b.start_time, b.end_time, b.delivery_address, b.status AS booking_status,
            b.fulfillment_method, b.delivery_lat, b.delivery_lng,
            c.name AS customer_name, c.contact_number AS customer_contact
     FROM booking_staff bs
     JOIN bookings b ON b.id = bs.booking_id
     JOIN customers c ON c.id = b.customer_id
     WHERE bs.staff_id = $1
     ORDER BY b.event_date ASC`,
    [req.params.id]
  );
  res.json(rows);
});

// GET /staff/:id/payouts — admin, or the staff member themself (Section K.2 "My Payouts")
router.get('/:id/payouts', requireAuth, requireSelfOrAdmin('id'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT bs.booking_id, bs.job_type, bs.job_status, bs.pay_amount, b.event_date
     FROM booking_staff bs JOIN bookings b ON b.id = bs.booking_id
     WHERE bs.staff_id = $1 ORDER BY b.event_date DESC`,
    [req.params.id]
  );
  res.json(rows);
});

// POST /bookings/:bookingId/staff — admin assigns a staff member to a booking
// (mounted here under /staff/assign to keep this file self-contained; called with bookingId in body)
router.post('/assign', requireAuth, requireRole('admin'), async (req, res) => {
  const { booking_id, staff_id, pay_amount, job_type } = req.body;
  if (!booking_id || !staff_id || !job_type) {
    return res.status(400).json({ error: 'booking_id, staff_id, and job_type are required' });
  }

  const client = await pool.connect();
  let rows;
  try {
    await client.query('BEGIN');

    ({ rows } = await client.query(
      `INSERT INTO booking_staff (booking_id, staff_id, pay_amount, job_type, job_status)
       VALUES ($1, $2, $3, $4, 'assigned')
       ON CONFLICT (booking_id, staff_id) DO UPDATE SET pay_amount = EXCLUDED.pay_amount, job_type = EXCLUDED.job_type
       RETURNING *`,
      [booking_id, staff_id, pay_amount || null, job_type]
    ));

    // Keep bookings.labor_fee in sync with the sum of every assigned staff
    // member's pay for this job. Algorithm 5D treats labor_fee as an
    // operational cost allocated across owners at completion — without this,
    // it stayed frozen at the 0 set on booking creation and owners were never
    // charged their share of crew pay.
    await client.query(
      `UPDATE bookings SET
         labor_fee = COALESCE((SELECT SUM(pay_amount) FROM booking_staff WHERE booking_id = $1), 0),
         total_due = subtotal + COALESCE(delivery_fee, 0)
           + COALESCE((SELECT SUM(pay_amount) FROM booking_staff WHERE booking_id = $1), 0)
       WHERE id = $1`,
      [booking_id]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const io = req.app.get('io');
  broadcast(io, `staff:${staff_id}`, 'job_assigned', rows[0]);

  // Section 4: "delivery-staff job-assignment alerts" — in-app + email/SMS,
  // not just a live socket event the staff member might not be watching.
  const { rows: bookingRows } = await pool.query('SELECT event_date FROM bookings WHERE id = $1', [booking_id]);
  const { rows: staffUserRows } = await pool.query(
    `SELECT u.id AS user_id, u.email, s.contact_number
     FROM staff s LEFT JOIN users u ON u.linked_staff_id = s.id
     WHERE s.id = $1`,
    [staff_id]
  );
  if (staffUserRows[0]) {
    const su = staffUserRows[0];
    await notifyCustomer(
      pool, io,
      { userId: su.user_id, email: su.email, phone: su.contact_number },
      'job_assigned',
      `New job assigned: ${job_type} on ${bookingRows[0]?.event_date || 'the scheduled date'}. Check your schedule for details.`,
      'New delivery job assigned'
    );
  }

  res.status(201).json(rows[0]);
});

// PATCH /staff/jobs/:bookingId/:staffId/status — staff updates their own job status
// (en_route, delivered, picked_up, completed) + optional proof photo url.
router.patch('/jobs/:bookingId/:staffId/status', requireAuth, requireRole('admin', 'delivery_staff'), async (req, res) => {
  const { job_status, proof_photo_url } = req.body;
  const validStatuses = ['assigned', 'en_route', 'delivered', 'picked_up', 'completed'];
  if (!validStatuses.includes(job_status)) {
    return res.status(400).json({ error: `job_status must be one of ${validStatuses.join(', ')}` });
  }

  if (req.user.role === 'delivery_staff' && req.user.linked_staff_id !== Number(req.params.staffId)) {
    return res.status(403).json({ error: 'Forbidden — not your job' });
  }

  // Stage-specific proof: `delivered` is the drop-off milestone, `picked_up`
  // is the return milestone. proof_photo_url stays around for backward
  // compatibility (older clients, quick "current photo" glance) but gets
  // overwritten on every status change — dropoff_photo_urls/pickup_photo_urls
  // (migration 030) are append-only per stage so a drop-off photo survives
  // past the pickup step instead of being clobbered by it.
  const stageColumn = job_status === 'delivered' ? 'dropoff_photo_urls'
    : job_status === 'picked_up' ? 'pickup_photo_urls'
    : null;
  const stageAtColumn = stageColumn === 'dropoff_photo_urls' ? 'dropoff_photo_at'
    : stageColumn === 'pickup_photo_urls' ? 'pickup_photo_at'
    : null;

  const { rows } = await pool.query(
    `UPDATE booking_staff
     SET job_status = $1,
         proof_photo_url = COALESCE($2, proof_photo_url)
         ${stageColumn ? `, ${stageColumn} = CASE WHEN $2::text IS NOT NULL THEN ${stageColumn} || to_jsonb($2::text) ELSE ${stageColumn} END`
                       : ''}
         ${stageAtColumn ? `, ${stageAtColumn} = CASE WHEN $2::text IS NOT NULL THEN now() ELSE ${stageAtColumn} END`
                          : ''}
     WHERE booking_id = $3 AND staff_id = $4 RETURNING *`,
    [job_status, proof_photo_url || null, req.params.bookingId, req.params.staffId]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Job assignment not found' });

  const io = req.app.get('io');
  broadcast(io, 'admin_room', 'job_status_changed', rows[0]);

  res.json(rows[0]);
});

// ============================================================
// QR-tag based unit count-out (loading) / count-in (return)
// ============================================================
// Printable per-unit QR labels already exist (admin.js openUnitLabel) —
// each encodes inventory_units.unit_code and is designed to be read by a
// cheap keyboard-wedge barcode scanner (or the phone camera + any generic
// QR app), which just types the code + Enter into a focused text field.
// These two endpoints are what turns a scanned code into a recorded event.

async function assertStaffCanScan(bookingId, req) {
  if (req.user.role === 'admin') return;
  if (req.user.role === 'delivery_staff' && (await isStaffAssignedToBooking(bookingId, req.user.linked_staff_id))) return;
  const err = new Error('Forbidden — not your job');
  err.status = 403;
  throw err;
}

async function isStaffAssignedToBooking(bookingId, staffId) {
  const { rows } = await pool.query('SELECT 1 FROM booking_staff WHERE booking_id = $1 AND staff_id = $2', [bookingId, staffId]);
  return rows.length > 0;
}

// POST /staff/jobs/:bookingId/scan — body: { direction: 'out'|'in', unit_code }
// Records that a specific physical unit was loaded for delivery ('out') or
// returned ('in') for this booking. Scanning the same unit twice in the
// same direction for the same booking is a harmless no-op (idempotent),
// so bumping a tag against the scanner twice by accident doesn't matter.
router.patch('/jobs/:bookingId/scan', requireAuth, requireRole('admin', 'delivery_staff'), async (req, res) => {
  try {
    await assertStaffCanScan(req.params.bookingId, req);
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }

  const { direction, unit_code } = req.body;
  if (!['out', 'in'].includes(direction)) return res.status(400).json({ error: "direction must be 'out' or 'in'" });
  if (!unit_code) return res.status(400).json({ error: 'unit_code is required' });

  const { rows: unitRows } = await pool.query('SELECT id, status FROM inventory_units WHERE unit_code = $1', [unit_code]);
  if (!unitRows[0]) return res.status(404).json({ error: `No unit found with code ${unit_code}` });

  const { rows } = await pool.query(
    `INSERT INTO unit_scan_events (booking_id, inventory_unit_id, direction, scanned_by_staff_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (booking_id, inventory_unit_id, direction) DO NOTHING
     RETURNING *`,
    [req.params.bookingId, unitRows[0].id, direction, req.user.linked_staff_id || null]
  );

  const io = req.app.get('io');
  broadcast(io, 'admin_room', 'unit_scanned', { booking_id: Number(req.params.bookingId), unit_code, direction });

  res.status(rows[0] ? 201 : 200).json({
    unit_code,
    direction,
    already_scanned: !rows[0],
  });
});

// GET /staff/jobs/:bookingId/scan-summary — expected vs scanned-out vs
// scanned-in counts per item type, so a shortfall (fewer units came back
// than went out) is obvious at a glance instead of relying on memory.
router.get('/jobs/:bookingId/scan-summary', requireAuth, requireRole('admin', 'delivery_staff'), async (req, res) => {
  try {
    await assertStaffCanScan(req.params.bookingId, req);
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }

  const { rows } = await pool.query(
    `SELECT * FROM booking_scan_summary WHERE booking_id = $1 ORDER BY item_type_name`,
    [req.params.bookingId]
  );
  res.json(
    rows.map((r) => ({
      ...r,
      short_on_return: Number(r.scanned_out_count) > Number(r.scanned_in_count),
    }))
  );
});

// ============================================================
// Delivery route optimization (admin-only planning tool)
// ============================================================
const { optimizeRoute } = require('../services/routeOptimizer');

// GET /staff/route?date=YYYY-MM-DD — every booking on that date that needs
// a physical stop (fulfillment_method = 'delivery'), with its geocoded pin,
// whatever staff is already assigned (if any), and route_sequence if a
// route was already planned. This is the raw material the admin route
// planner works from — it does not filter out unassigned bookings, since
// planning who-goes-where is exactly what this screen is for.
router.get('/route', requireAuth, requireRole('admin'), async (req, res) => {
  const requestedDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
  const date = requestedDate || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'date must use YYYY-MM-DD format' });
  }

  const { rows } = await pool.query(
    `SELECT b.id AS booking_id, b.event_date, b.start_time, b.status,
            b.delivery_address, b.delivery_lat, b.delivery_lng,
            c.name AS customer_name, c.contact_number AS customer_contact,
            bs.staff_id, s.name AS staff_name, bs.job_type, bs.job_status, bs.route_sequence
     FROM bookings b
     JOIN customers c ON c.id = b.customer_id
     LEFT JOIN booking_staff bs ON bs.booking_id = b.id AND bs.job_type IN ('delivery', 'pickup')
     LEFT JOIN staff s ON s.id = bs.staff_id
     WHERE b.event_date = $1
       AND b.fulfillment_method = 'delivery'
       AND b.status IN ('confirmed', 'ongoing')
       AND b.deleted_at IS NULL
     ORDER BY bs.staff_id NULLS FIRST, bs.route_sequence NULLS LAST, b.start_time`,
    [date]
  );

  const { rows: depotRows } = await pool.query(
    'SELECT business_lat, business_lng, business_address FROM business_settings WHERE id = 1'
  );

  res.json({ depot: depotRows[0] || {}, stops: rows });
});

// POST /staff/route/optimize — given a set of booking_ids (already assigned
// to one staff member, or about to be), compute the shortest-path visiting
// order starting/ending at the shop. Doesn't write anything — the admin
// reviews the suggested order first and calls /route/save to persist it.
router.post('/route/optimize', requireAuth, requireRole('admin'), async (req, res) => {
  const { booking_ids } = req.body;
  if (!Array.isArray(booking_ids) || !booking_ids.length) {
    return res.status(400).json({ error: 'booking_ids (non-empty array) is required' });
  }

  const { rows: depotRows } = await pool.query(
    'SELECT business_lat, business_lng FROM business_settings WHERE id = 1'
  );
  const depotRow = depotRows[0];
  if (depotRow?.business_lat == null || depotRow?.business_lng == null) {
    return res.status(400).json({ error: 'Shop location is not set — add it under Settings > Shop Location first.' });
  }
  const depot = { lat: Number(depotRow.business_lat), lng: Number(depotRow.business_lng) };

  const { rows } = await pool.query(
    `SELECT b.id AS booking_id, b.delivery_address, b.delivery_lat, b.delivery_lng,
            c.name AS customer_name
     FROM bookings b JOIN customers c ON c.id = b.customer_id
     WHERE b.id = ANY($1::int[])`,
    [booking_ids]
  );

  const stops = rows.map((r) => ({
    booking_id: r.booking_id,
    customer_name: r.customer_name,
    delivery_address: r.delivery_address,
    lat: r.delivery_lat != null ? Number(r.delivery_lat) : null,
    lng: r.delivery_lng != null ? Number(r.delivery_lng) : null,
  }));

  const { order, distanceKm, skipped } = optimizeRoute(depot, stops);

  res.json({
    depot,
    ordered_stops: order.map((s, i) => ({ ...s, sequence: i + 1 })),
    distance_km: Math.round(distanceKm * 10) / 10,
    skipped_no_geocode: skipped,
  });
});

// PATCH /staff/route/save — persist a chosen stop order for one staff
// member's day. Upserts booking_staff (creating the assignment with
// job_type='delivery' if it doesn't exist yet) and sets route_sequence to
// each booking's position (1-based) in ordered_booking_ids.
router.patch('/route/save', requireAuth, requireRole('admin'), async (req, res) => {
  const { staff_id, ordered_booking_ids } = req.body;
  if (!staff_id || !Array.isArray(ordered_booking_ids) || !ordered_booking_ids.length) {
    return res.status(400).json({ error: 'staff_id and ordered_booking_ids (non-empty array) are required' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (let i = 0; i < ordered_booking_ids.length; i++) {
      const bookingId = ordered_booking_ids[i];
      await client.query(
        `INSERT INTO booking_staff (booking_id, staff_id, job_type, job_status, route_sequence)
         VALUES ($1, $2, 'delivery', 'assigned', $3)
         ON CONFLICT (booking_id, staff_id) DO UPDATE SET route_sequence = EXCLUDED.route_sequence`,
        [bookingId, staff_id, i + 1]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const io = req.app.get('io');
  broadcast(io, `staff:${staff_id}`, 'route_updated', { staff_id, ordered_booking_ids });

  res.json({ saved: true, staff_id, stop_count: ordered_booking_ids.length });
});

module.exports = router;
