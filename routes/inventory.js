const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole, numericParamGuard } = require('../middleware/auth');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
// Same rate-limit gap as the quotation/booking/review routes: this file's
// GET /availability is public/unauthenticated and read frequently by the
// customer catalog + booking-review stock check, so it should carry the
// same public limiter as the other public endpoints.
const { publicApiLimiter } = require('../middleware/rateLimit');

router.param('id', numericParamGuard('Id'));

// ---------- Item type photo uploads ----------
// Same pattern as routes/settings.js payment-qr uploads: stored under
// public/uploads/ (public, no auth) so the customer catalog can show them
// without needing a signed-in session.
const ITEM_PHOTO_DIR = path.join(__dirname, '..', 'public', 'uploads', 'item-photos');
if (!fs.existsSync(ITEM_PHOTO_DIR)) fs.mkdirSync(ITEM_PHOTO_DIR, { recursive: true });

const ITEM_PHOTO_ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ITEM_PHOTO_MAX_SIZE = 5 * 1024 * 1024; // 5MB

const itemPhotoStorage = multer.diskStorage({
  destination: ITEM_PHOTO_DIR,
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).slice(0, 10);
    cb(null, `${crypto.randomUUID()}${ext}`);
  },
});

const itemPhotoUpload = multer({
  storage: itemPhotoStorage,
  limits: { fileSize: ITEM_PHOTO_MAX_SIZE },
  fileFilter: (req, file, cb) => {
    if (!ITEM_PHOTO_ALLOWED_MIME.has(file.mimetype)) {
      return cb(new Error('Photo must be JPEG, PNG, or WebP'));
    }
    cb(null, true);
  },
});

// ---------- Item Types (catalog) ----------

// GET /inventory/item-types - public browse (Section H: customers browse live inventory).
// Only shows enabled types - a disabled type (e.g. temporarily out of
// stock, or retired) shouldn't be selectable by a customer browsing or
// getting a live quote.
router.get('/item-types', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT it.*,
            COALESCE(
              (SELECT json_agg(p.image_url ORDER BY p.sort_order, p.id)
               FROM item_type_photos p WHERE p.item_type_id = it.id),
              '[]'::json
            ) AS gallery
     FROM item_types it
     WHERE it.is_active = true
     ORDER BY it.id`
  );
  res.json(rows);
});

// GET /inventory/item-types/all - admin only. Includes disabled types too,
// so the Inventory management screen can still see/edit/re-enable them.
router.get('/item-types/all', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM item_types ORDER BY id');
  res.json(rows);
});

// POST /inventory/item-types - admin only
router.post('/item-types', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, base_rental_rate, unit_cost } = req.body;
  if (!name || base_rental_rate == null) {
    return res.status(400).json({ error: 'name and base_rental_rate are required' });
  }
  const { rows } = await pool.query(
    `INSERT INTO item_types (name, base_rental_rate, unit_cost) VALUES ($1, $2, $3) RETURNING *`,
    [name, base_rental_rate, unit_cost || null]
  );
  res.status(201).json(rows[0]);
});

// PATCH /inventory/item-types/:id - admin only (pricing changes, and
// enable/disable via is_active). Disabling hides it from the public
// catalog and blocks new quotes/bookings against it, without touching any
// existing inventory or booking history.
router.patch('/item-types/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, base_rental_rate, unit_cost, is_active } = req.body;
  const { rows } = await pool.query(
    `UPDATE item_types SET
       name = COALESCE($1, name),
       base_rental_rate = COALESCE($2, base_rental_rate),
       unit_cost = COALESCE($3, unit_cost),
       is_active = COALESCE($4, is_active)
     WHERE id = $5 RETURNING *`,
    [name, base_rental_rate, unit_cost, is_active, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Item type not found' });

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'changed_price', 'item_types', $2, $3)`,
    [req.user.sub, req.params.id, JSON.stringify(req.body)]
  );

  res.json(rows[0]);
});

// POST /inventory/item-types/:id/photo - admin only, multipart/form-data
// with a single file field "image". Sets/replaces the catalog photo shown
// to customers in the kiosk-style ordering screen.
router.post('/item-types/:id/photo', requireAuth, requireRole('admin'), itemPhotoUpload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'An image file is required' });

  const imageUrl = `/uploads/item-photos/${req.file.filename}`;
  const { rows } = await pool.query(
    `UPDATE item_types SET image_url = $1 WHERE id = $2 RETURNING *`,
    [imageUrl, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Item type not found' });

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'updated_item_photo', 'item_types', $2, $3)`,
    [req.user.sub, req.params.id, JSON.stringify({ image_url: imageUrl })]
  );

  res.json(rows[0]);
});

// POST /inventory/item-types/:id/gallery-photo - admin only, multipart/form-data
// with a single file field "image". Adds ONE MORE photo to that item's
// carousel, on top of (not replacing) its main image_url cover photo.
router.post('/item-types/:id/gallery-photo', requireAuth, requireRole('admin'), itemPhotoUpload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'An image file is required' });

  const imageUrl = `/uploads/item-photos/${req.file.filename}`;
  const { rows: typeRows } = await pool.query('SELECT id FROM item_types WHERE id = $1', [req.params.id]);
  if (!typeRows[0]) return res.status(404).json({ error: 'Item type not found' });

  const { rows: countRows } = await pool.query(
    'SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM item_type_photos WHERE item_type_id = $1',
    [req.params.id]
  );
  const { rows } = await pool.query(
    `INSERT INTO item_type_photos (item_type_id, image_url, sort_order) VALUES ($1, $2, $3) RETURNING *`,
    [req.params.id, imageUrl, countRows[0].next_order]
  );

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'added_gallery_photo', 'item_types', $2, $3)`,
    [req.user.sub, req.params.id, JSON.stringify({ image_url: imageUrl })]
  );

  res.status(201).json(rows[0]);
});

// DELETE /inventory/item-types/:id/gallery-photo/:photoId - admin only.
router.delete('/item-types/:id/gallery-photo/:photoId', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query(
    'DELETE FROM item_type_photos WHERE id = $1 AND item_type_id = $2 RETURNING *',
    [req.params.photoId, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Gallery photo not found' });
  res.json({ deleted: true });
});

// ---------- Inventory Batches ----------
// Section A: "Owners can add new inventory anytime - it becomes a new batch under their ownership."
// Section L: admin can add/edit any inventory; an Owner can only add/edit their own batches.

// GET /inventory/batches - filterable by type, owner, status (Section B)
router.get('/batches', requireAuth, async (req, res) => {
  const { item_type_id, owner_id } = req.query;
  const conditions = [];
  const params = [];

  // Non-admin owners only ever see their own batches.
  if (req.user.role === 'owner') {
    params.push(req.user.linked_owner_id);
    conditions.push(`b.owner_id = $${params.length}`);
  } else if (owner_id) {
    params.push(owner_id);
    conditions.push(`b.owner_id = $${params.length}`);
  }

  if (item_type_id) {
    params.push(item_type_id);
    conditions.push(`b.item_type_id = $${params.length}`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT b.*, o.name AS owner_name, it.name AS item_type_name
     FROM inventory_batches b
     JOIN owners o ON o.id = b.owner_id
     JOIN item_types it ON it.id = b.item_type_id
     ${where}
     ORDER BY b.purchase_date DESC`,
    params
  );
  res.json(rows);
});

// POST /inventory/batches - admin only. Owner accounts (Mother/Wife) are
// monitor-only across the whole system per Section L: they can view their
// own batches/units/earnings/damage reports, but every write - including
// adding their own inventory - goes through Randall/admin.
router.post('/batches', requireAuth, requireRole('admin'), async (req, res) => {
  const { owner_id, item_type_id, quantity, cost_per_unit, purchase_date } = req.body;

  if (!item_type_id || !quantity) {
    return res.status(400).json({ error: 'item_type_id and quantity are required' });
  }
  if (!owner_id) {
    return res.status(400).json({ error: 'owner_id is required' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const batchResult = await client.query(
      `INSERT INTO inventory_batches (owner_id, item_type_id, quantity, cost_per_unit, purchase_date)
       VALUES ($1, $2, $3, $4, COALESCE($5, CURRENT_DATE)) RETURNING *`,
      [owner_id, item_type_id, quantity, cost_per_unit || null, purchase_date || null]
    );
    const batch = batchResult.rows[0];

    // Auto-generate individually trackable units, e.g. CHAIR-000042
    const { rows: typeRows } = await client.query(
      'SELECT name FROM item_types WHERE id = $1',
      [item_type_id]
    );
    const prefix = (typeRows[0]?.name || 'ITEM').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

    // Bulk-insert all units in a single statement. A pg client can only run
    // one query at a time - firing N inserts concurrently via Promise.all()
    // on the same client (the previous approach) is deprecated and queues up
    // silently rather than actually running in parallel; unnest() here does
    // the same job as one real query, correctly and much faster for a large
    // batch (e.g. 100 chairs).
    const unitCodes = [];
    for (let i = 0; i < quantity; i++) {
      unitCodes.push(`${prefix}-${batch.id}-${String(i + 1).padStart(4, '0')}`);
    }
    if (unitCodes.length > 0) {
      await client.query(
        `INSERT INTO inventory_units (batch_id, unit_code, status)
         SELECT $1, code, 'available' FROM unnest($2::text[]) AS code`,
        [batch.id, unitCodes]
      );
    }

    await client.query('COMMIT');
    res.status(201).json(batch);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Could not create inventory batch' });
  } finally {
    client.release();
  }
});

// PATCH /inventory/batches/:id/reset-maintenance - admin only. Called after
// an admin actually performs the maintenance/cleaning pass on a batch that
// crossed its usage threshold; zeroes the counter and clears the alert flag
// so the cycle (see PATCH /bookings/:id/status 'completed' branch) can
// repeat cleanly.
router.patch('/batches/:id/reset-maintenance', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE inventory_batches
     SET uses_since_maintenance = 0, maintenance_alert_sent_at = NULL
     WHERE id = $1 RETURNING *`,
    [req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Batch not found' });
  res.json(rows[0]);
});

// ---------- Inventory Units (status/condition tracking) ----------

// GET /inventory/units - filterable by type, owner, status, admin/owner only
router.get('/units', requireAuth, requireRole('admin', 'owner'), async (req, res) => {
  const { item_type_id, owner_id, status } = req.query;
  const conditions = [];
  const params = [];

  if (req.user.role === 'owner') {
    params.push(req.user.linked_owner_id);
    conditions.push(`b.owner_id = $${params.length}`);
  } else if (owner_id) {
    params.push(owner_id);
    conditions.push(`b.owner_id = $${params.length}`);
  }
  if (item_type_id) {
    params.push(item_type_id);
    conditions.push(`b.item_type_id = $${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`u.status = $${params.length}`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT u.*, b.owner_id, b.item_type_id, it.name AS item_type_name
     FROM inventory_units u
     JOIN inventory_batches b ON b.id = u.batch_id
     JOIN item_types it ON it.id = b.item_type_id
     ${where}
     ORDER BY u.unit_code`,
    params
  );
  res.json(rows);
});

// PATCH /inventory/units/:id - mark damaged/maintenance/needs_cleaning/retired/available
// (Section B, admin only per permissions matrix - "Add/edit inventory" for owners is limited
// to their own batches, but unit status changes like damage flags stay admin-controlled to
// keep the audit trail centralized).
// 'needs_cleaning' covers a unit returned dirty but not damaged - it shouldn't be marked
// available again until cleaned, but it also doesn't belong in 'maintenance' (structural
// repair) or 'damaged' (needs a damage report).
router.patch('/units/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { status, notes } = req.body;
  const validStatuses = ['available', 'rented', 'needs_cleaning', 'maintenance', 'damaged', 'retired'];
  if (!validStatuses.includes(status)) {
    return res.status(400).json({ error: `status must be one of ${validStatuses.join(', ')}` });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: existingRows } = await client.query(
      `SELECT status FROM inventory_units WHERE id = $1 FOR UPDATE`,
      [req.params.id]
    );
    if (!existingRows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Unit not found' });
    }
    const oldStatus = existingRows[0].status;

    const { rows } = await client.query(
      `UPDATE inventory_units SET status = $1 WHERE id = $2 RETURNING *`,
      [status, req.params.id]
    );

    await client.query(
      `INSERT INTO unit_status_history (unit_id, old_status, new_status, changed_by, notes)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.params.id, oldStatus, status, req.user.sub, notes || null]
    );

    await client.query(
      `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
       VALUES ($1, $2, 'inventory_units', $3, $4)`,
      [req.user.sub, `marked_${status}`, req.params.id, JSON.stringify({ old_status: oldStatus, notes: notes || null })]
    );

    await client.query('COMMIT');
    res.json(rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Could not update unit status' });
  } finally {
    client.release();
  }
});

// GET /inventory/units/:id/history - full status-change trail for one unit
// (who changed it, when, old → new, notes). Admin/owner only, same access
// level as viewing units at all.
router.get('/units/:id/history', requireAuth, requireRole('admin', 'owner'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT h.*, u.email AS changed_by_email
     FROM unit_status_history h
     LEFT JOIN users u ON u.id = h.changed_by
     WHERE h.unit_id = $1
     ORDER BY h.changed_at DESC`,
    [req.params.id]
  );
  res.json(rows);
});

// ---------- Availability (Algorithm 5A) ----------

// GET /inventory/availability?item_type_id=&start_date=&end_date=
// Re-validated server-side - never trust the frontend alone (prevents double-booking).
router.get('/availability', publicApiLimiter, async (req, res) => {
  const { item_type_id, start_date, end_date } = req.query;
  if (!item_type_id || !start_date || !end_date) {
    return res.status(400).json({ error: 'item_type_id, start_date, and end_date are required' });
  }

  try {
    const totalOwnedResult = await pool.query(
      `SELECT COALESCE(SUM(quantity), 0) AS total FROM inventory_batches WHERE item_type_id = $1`,
      [item_type_id]
    );
    const totalOwned = Number(totalOwnedResult.rows[0].total);

    // A booking's items count as "booked" (unavailable) for a given date
    // window under either condition:
    //   1. Normal scheduled overlap - the requested [start_date, end_date]
    //      falls within the booking's own [event_date, event_date+days-1]
    //      window. Covers future/upcoming reservations.
    //   2. Open-ended hold - the booking is 'ongoing' (materials have
    //      physically gone out and the admin has NOT yet marked the job
    //      'completed', which is the action that flips the units back to
    //      'available' in inventory_units - see PATCH /bookings/:id/status).
    //      Without this clause, the moment a booking's originally-scheduled
    //      end date passed, the date-math in (1) alone would stop counting
    //      it as booked and start showing those units as free again for
    //      tomorrow - even if they're still sitting unreturned at a venue.
    //      So: any 'ongoing' booking blocks every date from today onward,
    //      no matter what its original days_rented said, until an admin
    //      actually recalls/collects the materials and marks it completed.
    const bookedResult = await pool.query(
      `SELECT COALESCE(SUM(bi.quantity), 0) AS booked
       FROM booking_items bi
       JOIN bookings b ON b.id = bi.booking_id
       WHERE bi.item_type_id = $1
         AND b.status IN ('inquiry', 'pending_review', 'confirmed', 'ongoing')
         AND b.deleted_at IS NULL
         AND (
           (b.event_date <= $3::date AND (b.event_date + (bi.days_rented - 1)) >= $2::date)
           OR (b.status = 'ongoing' AND $3::date >= CURRENT_DATE)
         )`,
      [item_type_id, start_date, end_date]
    );
    const alreadyBooked = Number(bookedResult.rows[0].booked);

    const unavailableResult = await pool.query(
      `SELECT COUNT(*) AS count
       FROM inventory_units u
       JOIN inventory_batches b ON b.id = u.batch_id
       WHERE b.item_type_id = $1 AND u.status IN ('needs_cleaning', 'maintenance', 'damaged', 'retired')`,
      [item_type_id]
    );
    const unavailable = Number(unavailableResult.rows[0].count);

    const available = totalOwned - alreadyBooked - unavailable;

    res.json({ item_type_id: Number(item_type_id), total_owned: totalOwned, already_booked: alreadyBooked, unavailable, available: Math.max(available, 0) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not compute availability' });
  }
});

module.exports = router;