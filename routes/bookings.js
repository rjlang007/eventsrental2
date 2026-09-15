const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole, requireSelfOrAdmin, numericParamGuard } = require('../middleware/auth');
const { runEarningsSplit } = require('../services/earnings');
const { runLoyaltyTrigger } = require('../services/loyalty');
const { notifyUser, notifyCustomer, broadcast } = require('../services/notify');
const {
  notifyBookingStatusChange,
  notifyPaymentReceived,
  notifyIdReturned,
} = require('../services/notification-triggers');
const { getAllowedFrom, VALID_TARGET_STATUSES, PAYMENT_ELIGIBLE_STATUSES, validateBulkBookingStatusRequest } = require('../utils/bookingStatus');
const { geocodeAddress } = require('../utils/geocode');
const { sendBookingDocumentEmail } = require('../services/booking-document');
const { getSeasonalSurcharge, getBlackoutConflict } = require('../services/pricing');
// Built in middleware/rateLimit.js but never actually wired to a route —
// meant booking creation was only protected by the generous global 300
// req/15min limiter in server.js, not the intentionally tighter 10/hour
// booking-specific one. Wiring it here so a spammed connection can't flood
// the admin's pending-review queue or repeatedly tie up limited inventory.
const { bookingCreationLimiter, bookingCreationLimiterPerCustomer } = require('../middleware/rateLimit');

// Guard every :id param on this router — a malformed id (e.g. 'abc') was
// previously falling through to the query layer and surfacing as a bare
// 500 ("Status update failed") instead of a proper 400. Found and fixed
// this session while verifying the booking status-transition flow.
router.param('id', numericParamGuard('Booking id'));

// A delivery_staff account is only supposed to touch jobs it's actually
// assigned to (booking_staff) — same principle already enforced in
// routes/staff.js's PATCH /jobs/:bookingId/:staffId/status. This was
// missing on three endpoints below (GET /:id, PATCH /:id/status, PATCH
// /:id/id-collateral), which meant any delivery_staff login could view
// any customer's contact/address details, or change the status of ANY
// booking — including pushing an unrelated job to 'completed' and
// triggering its earnings split/payout — just by guessing a booking id.
// Admins always pass through untouched.
async function isStaffAssignedToBooking(bookingId, staffId) {
  const { rows } = await pool.query(
    'SELECT 1 FROM booking_staff WHERE booking_id = $1 AND staff_id = $2',
    [bookingId, staffId]
  );
  return rows.length > 0;
}

// Used when recomputing total_due server-side (PATCH /:id/review) so we
// never persist floating-point artifacts like 1234.500000000002.
function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

// Same enum PATCH /:id/payment already validates against — kept as one
// literal here too (rather than importing) since it's just as small and
// this avoids a cross-file rename hazard; both call sites are in this file.
const ALLOWED_PAYMENT_METHODS = ['gcash', 'maya', 'bank_transfer'];

// ---------- Algorithm 5C: crew size suggestion ----------

function suggestCrew(totalTablesAndChairs) {
  return Math.max(1, Math.ceil(totalTablesAndChairs / 12));
}

// A booking needs *someone we can actually call* before it's confirmed —
// this is deliberately lenient (no PH-specific prefix/carrier rules) since
// the goal is just to catch empty/garbage input, not to gatekeep valid
// formats. Accepts digits, spaces, '+', and '-' only, and requires between
// 7 and 15 digits (covers local landlines through full E.164 numbers, e.g.
// "0917 123 4567", "+63 917 123 4567", "917-123-4567").
function isValidContactNumber(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (!/^[0-9+\-\s]+$/.test(trimmed)) return false;
  const digitCount = (trimmed.match(/\d/g) || []).length;
  return digitCount >= 7 && digitCount <= 15;
}

// ---------- Algorithm 5A: server-side availability re-check ----------
async function checkAvailability(client, item_type_id, event_date, daysRented = 1, excludeBookingId = null) {
  const totalOwnedResult = await client.query(
    `SELECT COALESCE(SUM(quantity), 0) AS total FROM inventory_batches WHERE item_type_id = $1`,
    [item_type_id]
  );
  const totalOwned = Number(totalOwnedResult.rows[0].total);

  const bookedResult = await client.query(
    `SELECT COALESCE(SUM(bi.quantity), 0) AS booked
     FROM booking_items bi
     JOIN bookings b ON b.id = bi.booking_id
     WHERE bi.item_type_id = $1
       AND b.status IN ('inquiry', 'pending_review', 'confirmed', 'ongoing')
       AND b.deleted_at IS NULL
       AND b.event_date <= ($2::date + ($3 - 1))
       AND (b.event_date + (bi.days_rented - 1)) >= $2::date
       AND ($4::int IS NULL OR b.id != $4)`,
    [item_type_id, event_date, daysRented, excludeBookingId]
  );
  const alreadyBooked = Number(bookedResult.rows[0].booked);

  const unavailableResult = await client.query(
    `SELECT COUNT(*) AS count
     FROM inventory_units u
     JOIN inventory_batches b ON b.id = u.batch_id
     WHERE b.item_type_id = $1 AND u.status IN ('maintenance', 'damaged', 'retired')`,
    [item_type_id]
  );
  const unavailable = Number(unavailableResult.rows[0].count);

  return Math.max(totalOwned - alreadyBooked - unavailable, 0);
}

// Picks batches to fulfill a requested quantity of an item_type, oldest-first
// (FIFO), so each booking_item can resolve to an owner. Returns an array of
// { batch_id, quantity } lines summing to the requested quantity, or null if
// there isn't enough available stock across batches.
async function allocateBatches(client, item_type_id, quantity) {
  const { rows: batches } = await client.query(
    `SELECT b.id, b.quantity,
            b.quantity - COALESCE((
              SELECT SUM(u.status_count) FROM (
                SELECT COUNT(*) AS status_count FROM inventory_units u2
                WHERE u2.batch_id = b.id AND u2.status IN ('maintenance','damaged','retired')
              ) u
            ), 0) AS usable_quantity
     FROM inventory_batches b
     WHERE b.item_type_id = $1
     ORDER BY b.purchase_date ASC NULLS LAST, b.id ASC`,
    [item_type_id]
  );

  const allocations = [];
  let remaining = quantity;
  for (const batch of batches) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, Number(batch.usable_quantity));
    if (take > 0) {
      allocations.push({ batch_id: batch.id, quantity: take });
      remaining -= take;
    }
  }
  return remaining > 0 ? null : allocations;
}

// ---------- GET /bookings ----------
// Admin: all bookings (Section M). Customer: own bookings only.
router.get('/', requireAuth, async (req, res) => {
  const { status } = req.query;
  const params = [];
  const conditions = ['b.deleted_at IS NULL'];

  if (req.user.role === 'customer') {
    params.push(req.user.linked_customer_id);
    conditions.push(`b.customer_id = $${params.length}`);
  } else if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (status) {
    params.push(status);
    conditions.push(`b.status = $${params.length}`);
  }

  const { rows } = await pool.query(
    `SELECT b.*, c.name AS customer_name, c.contact_number AS customer_contact_number
     FROM bookings b JOIN customers c ON c.id = b.customer_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY b.event_date DESC, b.created_at DESC`,
    params
  );
  res.json(rows);
});

router.get('/drafts', requireAuth, requireRole('customer'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT * FROM booking_drafts
     WHERE customer_id = $1
     ORDER BY updated_at DESC, created_at DESC`,
    [req.user.linked_customer_id]
  );
  res.json(rows);
});

router.post('/drafts', requireAuth, requireRole('customer'), async (req, res) => {
  const { name, draft } = req.body || {};
  if (!draft || typeof draft !== 'object') {
    return res.status(400).json({ error: 'draft data is required' });
  }

  const safeName = (typeof name === 'string' && name.trim()) ? name.trim() : `Saved draft ${new Date().toLocaleDateString('en-PH')}`;
  const { rows } = await pool.query(
    `INSERT INTO booking_drafts (customer_id, name, draft_data, updated_at)
     VALUES ($1, $2, $3::jsonb, now())
     RETURNING *`,
    [req.user.linked_customer_id, safeName, JSON.stringify(draft)]
  );
  res.status(201).json(rows[0]);
});

router.patch('/drafts/:id', requireAuth, requireRole('customer'), async (req, res) => {
  const { name, draft } = req.body || {};
  if (!draft || typeof draft !== 'object') {
    return res.status(400).json({ error: 'draft data is required' });
  }

  const { rows } = await pool.query(
    `UPDATE booking_drafts
     SET name = COALESCE($1, name),
         draft_data = $2::jsonb,
         updated_at = now()
     WHERE id = $3 AND customer_id = $4
     RETURNING *`,
    [typeof name === 'string' && name.trim() ? name.trim() : null, JSON.stringify(draft), req.params.id, req.user.linked_customer_id]
  );

  if (!rows[0]) return res.status(404).json({ error: 'Draft not found' });
  res.json(rows[0]);
});

router.delete('/drafts/:id', requireAuth, requireRole('customer'), async (req, res) => {
  const { rows } = await pool.query(
    `DELETE FROM booking_drafts
     WHERE id = $1 AND customer_id = $2
     RETURNING id`,
    [req.params.id, req.user.linked_customer_id]
  );

  if (!rows[0]) return res.status(404).json({ error: 'Draft not found' });
  res.json({ deleted: true, id: rows[0].id });
});

// ---------- GET /bookings/:id ----------
router.patch('/bulk-status', requireAuth, requireRole('admin'), async (req, res) => {
  let ids;
  let status;

  try {
    ({ ids, status } = validateBulkBookingStatusRequest(req.body?.ids, req.body?.status));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const allowedFrom = getAllowedFrom(status);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows: currentRows } = await client.query(
      `SELECT id, status FROM bookings WHERE id = ANY($1::int[]) AND deleted_at IS NULL ORDER BY id ASC`,
      [ids]
    );

    const validIds = currentRows
      .filter((row) => allowedFrom.includes(row.status))
      .map((row) => row.id);

    if (!validIds.length) {
      await client.query('ROLLBACK');
      const currentStatusSummary = currentRows.map((row) => `${row.id}:${row.status}`).join(', ') || 'none';
      return res.status(409).json({
        error: `None of the selected bookings can move to '${status}' from their current status. Current states: ${currentStatusSummary}`,
      });
    }

    const { rows: updatedRows } = await client.query(
      `UPDATE bookings SET status = $1
       WHERE id = ANY($2::int[]) AND status = ANY($3::text[])
       RETURNING id, status, customer_id, event_date`,
      [status, validIds, allowedFrom]
    );

    if (status === 'ongoing') {
      for (const bookingId of validIds) {
        await client.query(
          `UPDATE inventory_units u SET status = 'rented'
           FROM inventory_batches b, booking_items bi
           WHERE u.batch_id = b.id AND bi.batch_id = b.id AND bi.booking_id = $1
             AND u.status = 'available'`,
          [bookingId]
        );
      }
    }

    if (status === 'cancelled') {
      for (const bookingId of validIds) {
        const { rows: bookingRows } = await client.query('SELECT * FROM bookings WHERE id = $1', [bookingId]);
        const booking = bookingRows[0];
        if (!booking) continue;

        const { rows: settingsRows } = await client.query(
          'SELECT full_refund_days_before, late_cancellation_fee_percent FROM business_settings WHERE id = 1'
        );
        const cutoffDays = Number(settingsRows[0]?.full_refund_days_before ?? 1);
        const feePercent = Number(settingsRows[0]?.late_cancellation_fee_percent ?? 100);
        const msPerDay = 24 * 60 * 60 * 1000;
        const daysUntilEvent = Math.floor(
          (new Date(booking.event_date).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / msPerDay
        );
        const hasDeposit = Number(booking.deposit_paid || 0) > 0;
        const qualifiesForRefund = hasDeposit && daysUntilEvent >= cutoffDays;
        const cancellationFee = qualifiesForRefund
          ? 0
          : round2((Number(booking.deposit_paid || 0) * feePercent) / 100);

        if (qualifiesForRefund) {
          await client.query(
            `UPDATE bookings SET payment_status = 'refund_pending', cancellation_fee_amount = 0 WHERE id = $1`,
            [booking.id]
          );
        } else if (cancellationFee > 0) {
          await client.query(
            `UPDATE bookings SET cancellation_fee_amount = $1 WHERE id = $2`,
            [cancellationFee, booking.id]
          );
        }

        await client.query(
          `UPDATE inventory_units u SET status = 'available'
           FROM inventory_batches b, booking_items bi
           WHERE u.batch_id = b.id AND bi.batch_id = b.id AND bi.booking_id = $1
             AND u.status = 'rented'`,
          [booking.id]
        );

        await client.query(
          `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
           VALUES ($1, 'bulk_cancelled_booking', 'bookings', $2, $3)`,
          [req.user.sub, booking.id, JSON.stringify({ days_until_event: daysUntilEvent, refund_qualified: qualifiesForRefund, cancellation_fee_amount: cancellationFee })]
        );
      }
    }

    if (status === 'no_show') {
      for (const bookingId of validIds) {
        const { rows: bookingRows } = await client.query('SELECT * FROM bookings WHERE id = $1', [bookingId]);
        const booking = bookingRows[0];
        if (!booking) continue;

        const { rows: settingsRows } = await client.query('SELECT no_show_fee_percent FROM business_settings WHERE id = 1');
        const feePercent = Number(settingsRows[0]?.no_show_fee_percent ?? 100);
        const noShowFee = round2((Number(booking.deposit_paid || 0) * feePercent) / 100);

        if (noShowFee > 0) {
          await client.query(
            `UPDATE bookings SET cancellation_fee_amount = $1 WHERE id = $2`,
            [noShowFee, booking.id]
          );
        }

        await client.query(
          `UPDATE inventory_units u SET status = 'available'
           FROM inventory_batches b, booking_items bi
           WHERE u.batch_id = b.id AND bi.batch_id = b.id AND bi.booking_id = $1
             AND u.status = 'rented'`,
          [booking.id]
        );

        await client.query(
          `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
           VALUES ($1, 'bulk_marked_no_show', 'bookings', $2, $3)`,
          [req.user.sub, booking.id, JSON.stringify({ no_show_fee_amount: noShowFee })]
        );
      }
    }

    if (status === 'completed') {
      for (const bookingId of validIds) {
        const { rows: bookingRows } = await client.query('SELECT * FROM bookings WHERE id = $1', [bookingId]);
        const booking = bookingRows[0];
        if (!booking) continue;

        const { rows: scanRows } = await client.query(
          `SELECT COALESCE(SUM(scanned_out_count), 0) AS scanned_out_count,
                  COALESCE(SUM(scanned_in_count), 0) AS scanned_in_count
           FROM booking_scan_summary WHERE booking_id = $1`,
          [booking.id]
        );
        const scannedOut = Number(scanRows[0]?.scanned_out_count || 0);
        const scannedIn = Number(scanRows[0]?.scanned_in_count || 0);
        if (scannedOut > 0 && scannedIn < scannedOut) {
          continue;
        }

        await runEarningsSplit(client, booking.id);
        await runLoyaltyTrigger(client, booking.customer_id);
        await client.query(`UPDATE bookings SET completed_at = now() WHERE id = $1`, [booking.id]);
        await client.query(
          `UPDATE inventory_units u SET status = 'available'
           FROM inventory_batches b, booking_items bi
           WHERE u.batch_id = b.id AND bi.batch_id = b.id AND bi.booking_id = $1
             AND u.status = 'rented'`,
          [booking.id]
        );
        await client.query(
          `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
           VALUES ($1, 'bulk_completed_booking', 'bookings', $2, NULL)`,
          [req.user.sub, booking.id]
        );
      }
    }

    await client.query('COMMIT');

    const io = req.app.get('io');
    for (const booking of updatedRows) {
      broadcast(io, `calendar:${booking.event_date}`, 'availability_changed', { event_date: booking.event_date });
      broadcast(io, 'admin_room', 'booking_updated', { booking_id: booking.id, status });
      notifyBookingStatusChange(booking.id, status).catch((err) => console.error('[notifyBookingStatusChange failed]', err.message));
    }

    res.json({
      updated: updatedRows.map((row) => ({ id: row.id, status: row.status })),
      requested_status: status,
      ignored: currentRows.filter((row) => !allowedFrom.includes(row.status)).map((row) => ({ id: row.id, current_status: row.status })),
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Bulk status update failed' });
  } finally {
    client.release();
  }
});

router.get('/:id', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT b.*, c.name AS customer_name, c.contact_number AS customer_contact_number,
            c.address AS customer_address
     FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE b.id = $1`,
    [req.params.id]
  );
  const booking = rows[0];
  if (!booking) return res.status(404).json({ error: 'Booking not found' });

  if (req.user.role === 'customer' && booking.customer_id !== req.user.linked_customer_id) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  if (req.user.role === 'delivery_staff' && !(await isStaffAssignedToBooking(booking.id, req.user.linked_staff_id))) {
    return res.status(403).json({ error: 'Forbidden — not your job' });
  }
  if (req.user.role === 'customer') {
    delete booking.review_notes;
  }

  const items = await pool.query(
    `SELECT bi.*, it.name AS item_type_name FROM booking_items bi
     JOIN item_types it ON it.id = bi.item_type_id WHERE bi.booking_id = $1`,
    [req.params.id]
  );
  const staff = await pool.query(
    `SELECT bs.*, s.name AS staff_name FROM booking_staff bs
     JOIN staff s ON s.id = bs.staff_id WHERE bs.booking_id = $1`,
    [req.params.id]
  );
  // Was previously missing entirely — booking detail showed items but not
  // add-ons (tablecloths/skirting/etc.), even though they're charged and
  // stored on booking_addons. Needed so a reconstructed receipt/quotation
  // for an existing booking is complete.
  const addons = await pool.query(
    `SELECT ba.*, a.name AS addon_name FROM booking_addons ba
     JOIN addons a ON a.id = ba.addon_id WHERE ba.booking_id = $1`,
    [req.params.id]
  );

  res.json({ ...booking, items: items.rows, staff: staff.rows, addons: addons.rows });
});

// ---------- POST /bookings — customer submits a booking request ----------
// Implements Algorithm 5B (price calc) + 5F (blocked customer check) +
// re-validates availability server-side (5A) before accepting.
router.post('/', bookingCreationLimiter, requireAuth, requireRole('customer', 'admin'), bookingCreationLimiterPerCustomer, async (req, res) => {
  const {
    customer_id: bodyCustomerId, // admin can book on behalf of a customer
    event_date,
    start_time,
    end_time,
    delivery_address,
    delivery_lat: pinnedLat,   // from the customer's map pin (Shopee/Google-Maps style picker),
    delivery_lng: pinnedLng,   // sent by public/app.js when they dropped or dragged a pin — exact,
                               // no geocoding needed. Optional: falls back to geocoding the address
                               // text below if omitted (e.g. an admin booking on a customer's behalf).
    fulfillment_method = 'pickup', // 'delivery' or 'pickup' — pickup is free, no deposit required
    items, // [{ item_type_id, quantity, days_rented }]
    addons = [], // [{ addon_id, quantity }] — tablecloths, skirting, elastic covers, etc.
    delivery_fee = 0,
    payment_method,
    terms_accepted, // boolean — must match what was shown via GET /settings/terms
    contact_number, // the number we should call to confirm THIS order — snapshotted onto
                     // the booking (see contact_number column on bookings), independent of
                     // whatever's on the customer's profile.
  } = req.body;

  const customer_id = req.user.role === 'customer' ? req.user.linked_customer_id : bodyCustomerId;

  const hasValidPin =
    pinnedLat != null && pinnedLng != null && !isNaN(Number(pinnedLat)) && !isNaN(Number(pinnedLng)) &&
    Number(pinnedLat) >= -90 && Number(pinnedLat) <= 90 && Number(pinnedLng) >= -180 && Number(pinnedLng) <= 180;

  if (!customer_id || !event_date || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'customer_id, event_date, and at least one item are required' });
  }
  if (!['delivery', 'pickup'].includes(fulfillment_method)) {
    return res.status(400).json({ error: "fulfillment_method must be 'delivery' or 'pickup'" });
  }
  if (!isValidContactNumber(contact_number)) {
    return res.status(400).json({ error: 'A phone number is required so we can confirm your order' });
  }
  // A dropped map pin is an acceptable substitute for typed address text —
  // either is enough to know where to deliver.
  if (fulfillment_method === 'delivery' && !delivery_address && !hasValidPin) {
    return res.status(400).json({ error: 'A delivery address or a pinned map location is required for delivery bookings' });
  }

  // Section 8: "By submitting a booking, the customer acknowledges and agrees
  // to these terms" — enforced server-side, not just a frontend checkbox.
  // Admin-created bookings (booking on a customer's behalf) skip this, since
  // the admin isn't the one being bound by the T&Cs.
  if (req.user.role === 'customer' && terms_accepted !== true) {
    return res.status(400).json({ error: 'You must accept the Terms & Conditions to submit a booking.' });
  }

  // Require a verified email before a customer can actually submit a
  // booking (registration itself is NOT gated — see
  // db/migrations/017_email_verification.sql). This is the point contact
  // info actually matters (booking confirmations, delivery coordination),
  // and it's a much less disruptive place to enforce it than blocking
  // login/browsing right after signup. Admin-created bookings skip this,
  // same as the T&Cs check above.
  if (req.user.role === 'customer') {
    const { rows: verifyRows } = await pool.query('SELECT email_verified_at FROM users WHERE id = $1', [req.user.sub]);
    if (!verifyRows[0]?.email_verified_at) {
      return res.status(403).json({
        error: 'Please verify your email before submitting a booking. Check your inbox for the confirmation link, or request a new one.',
        code: 'EMAIL_NOT_VERIFIED',
      });
    }
  }

  // Blackout dates (Section: business-wide closures, migration 028) — a
  // business-wide "we're closed" window, separate from per-item stock
  // availability checked below. Customers can never self-book into an
  // active blackout range; an admin booking on a customer's behalf can
  // still deliberately override it (same exception pattern as the T&Cs
  // and email-verification checks above).
  if (req.user.role === 'customer') {
    const blackout = await getBlackoutConflict(pool, event_date);
    if (blackout.blocked) {
      return res.status(409).json({
        error: `We're not taking bookings for ${event_date} (${blackout.reason}). Please choose a different date.`,
        code: 'BLACKOUT_DATE',
        reason: blackout.reason,
        start_date: blackout.start_date,
        end_date: blackout.end_date,
      });
    }
  }

  // Geocode the delivery address BEFORE opening the DB transaction/row lock
  // below — this is an external HTTP call to Nominatim, and holding a
  // `SELECT ... FOR UPDATE` open while waiting on a third-party network
  // call would needlessly block other bookings for the same customer.
  // Best-effort only: a geocoding failure (address not found, Nominatim
  // briefly down/rate-limited) must never block the booking itself — staff
  // still see the raw address text on the job and can fall back to
  // searching it manually; the map pin is just missing for that stop.
  let deliveryLat = null;
  let deliveryLng = null;

  if (fulfillment_method === 'delivery' && hasValidPin) {
    // Customer dropped/dragged a map pin — this is already an exact
    // coordinate, so skip the geocoding round-trip entirely.
    deliveryLat = Number(pinnedLat);
    deliveryLng = Number(pinnedLng);
  } else if (fulfillment_method === 'delivery' && delivery_address) {
    try {
      const geocoded = await geocodeAddress(delivery_address);
      if (geocoded) {
        deliveryLat = geocoded.latitude;
        deliveryLng = geocoded.longitude;
      }
    } catch (geoErr) {
      console.error('Geocoding delivery address failed (booking still proceeds):', geoErr.message);
    }
  }

  // Staff still need something readable on the job sheet even if the
  // customer only dropped a pin and never typed an address.
  const resolvedDeliveryAddress =
    delivery_address || (hasValidPin ? `Pinned location (${deliveryLat.toFixed(5)}, ${deliveryLng.toFixed(5)}) — see map` : null);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 'watch' customers can still submit — that flag is informational only,
    // surfaced to admins on the customer profile so they know to pay extra
    // attention during the call-confirmation step. 'blocked' now actually
    // blocks new booking requests (previously it didn't — see prior
    // comment history — which meant a customer an admin had explicitly
    // blocked could keep tying up inventory with new requests indefinitely).
    // Admins can still create a booking on a blocked customer's behalf
    // (bodyCustomerId path, requireRole('customer','admin') above) for
    // cases like an in-person cash arrangement.
    const customerResult = await client.query('SELECT * FROM customers WHERE id = $1 FOR UPDATE', [customer_id]);
    const customer = customerResult.rows[0];
    if (!customer) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Customer not found' });
    }
    if (customer.risk_flag === 'blocked' && req.user.role !== 'admin') {
      await client.query('ROLLBACK');
      return res.status(403).json({
        error: 'This account is currently restricted from creating new bookings. Please contact us directly to resolve this.',
      });
    }

    // 5A — re-validate availability & resolve owning batches per line item
    const itemTypeIds = items.map((i) => i.item_type_id);
    const itemTypesResult = await client.query(
      `SELECT * FROM item_types WHERE id = ANY($1::int[])`,
      [itemTypeIds]
    );
    const itemTypesById = new Map(itemTypesResult.rows.map((it) => [it.id, it]));

    const resolvedLines = [];
    let subtotal = 0;
    let totalTablesAndChairs = 0;

    for (const line of items) {
      const itemType = itemTypesById.get(line.item_type_id);
      if (!itemType) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Unknown item_type_id ${line.item_type_id}` });
      }
      if (itemType.base_rental_rate == null) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `${itemType.name} isn't priced yet and can't be booked` });
      }
      if (itemType.is_active === false) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `${itemType.name} isn't currently available for booking` });
      }

      // Serialize reservations for this item type. The lock is held until
      // COMMIT, so concurrent requests cannot both pass the same check.
      await client.query('SELECT id FROM item_types WHERE id = $1 FOR UPDATE', [line.item_type_id]);

      const daysRented = line.days_rented || 1;
      const available = await checkAvailability(client, line.item_type_id, event_date, daysRented);
      if (available < line.quantity) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: `Not enough ${itemType.name} available for ${event_date}`,
          available,
          requested: line.quantity,
          item_type_id: line.item_type_id,
          item_type_name: itemType.name,
        });
      }

      const allocations = await allocateBatches(client, line.item_type_id, line.quantity);
      if (!allocations) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `Could not allocate stock for ${itemType.name}` });
      }

      const rate = itemType.base_rental_rate;
      for (const alloc of allocations) {
        resolvedLines.push({
          item_type_id: line.item_type_id,
          batch_id: alloc.batch_id,
          quantity: alloc.quantity,
          rate_used: rate,
          days_rented: daysRented,
        });
        subtotal += Number(rate) * alloc.quantity * daysRented;
      }

      // Matches by substring rather than an exact name, so renaming an item
      // type (e.g. '6ft Table' -> '6ft Table (Lifetime foldable)' in
      // db/seed.sql) doesn't silently break crew suggestions.
      if (/table|chair/i.test(itemType.name)) {
        totalTablesAndChairs += line.quantity;
      }
    }

    // Seasonal / peak pricing surcharge (Phase 2, item #5) — applies only
    // to the item rental subtotal above (not add-ons/delivery), and is
    // snapshotted onto the booking below so a rule changed/deleted later
    // never retroactively changes this booking's total. A rule can be a %
    // of the item subtotal or a flat peso fee; see services/pricing.js for
    // the "largest computed amount for this subtotal wins, not stacked" rule.
    const seasonalSurcharge = await getSeasonalSurcharge(client, event_date, subtotal);
    const seasonalSurchargePercent = seasonalSurcharge.percent;
    const seasonalSurchargeAmount = seasonalSurcharge.amount;
    const seasonalSurchargeType = seasonalSurcharge.type;
    const seasonalSurchargeRuleName = seasonalSurcharge.rule_name;
    subtotal += seasonalSurchargeAmount;

    // Add-ons (tablecloths, skirting, elastic covers, etc.) — priced per
    // piece per rental, layered onto the same booking. Without this, addon
    // stock (see db/seed.sql) would be bookable in name only: never charged,
    // never counted toward revenue, and never part of anyone's earnings split.
    const resolvedAddons = [];
    if (Array.isArray(addons) && addons.length > 0) {
      const addonIds = addons.map((a) => a.addon_id);
      const addonTypesResult = await client.query(
        `SELECT * FROM addons WHERE id = ANY($1::int[])`,
        [addonIds]
      );
      const addonsById = new Map(addonTypesResult.rows.map((a) => [a.id, a]));
      for (const line of addons) {
        const addonType = addonsById.get(line.addon_id);
        if (!addonType) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: `Unknown addon_id ${line.addon_id}` });
        }
        if (addonType.rate == null) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: `${addonType.name} isn't priced yet and can't be booked` });
        }
        if (addonType.is_active === false) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: `${addonType.name} isn't currently available for booking` });
        }
        const quantity = line.quantity || 1;
        resolvedAddons.push({ addon_id: line.addon_id, quantity, rate_used: addonType.rate });
        subtotal += Number(addonType.rate) * quantity;
      }
    }

    const suggestedCrew = suggestCrew(totalTablesAndChairs);
    const laborFee = 0; // set once staff rates are assigned (Section F); crew size suggested here only
    const effectiveDeliveryFee = fulfillment_method === 'delivery' ? Number(delivery_fee) : 0;
    const totalDue = subtotal + effectiveDeliveryFee + laborFee;

    // Deposit rule: 50% deposit, DELIVERY bookings only (pickup is free, no
    // deposit needed) — and it isn't actually collected/requested until
    // Randall accepts the order (see PATCH /:id/review). We still surface
    // what it WOULD be here so the customer can see it upfront.
    const { rows: settingsRowsForDeposit } = await client.query('SELECT deposit_percent FROM business_settings WHERE id = 1');
    const depositPercent = fulfillment_method === 'delivery'
      ? Number(settingsRowsForDeposit[0].deposit_percent) / 100
      : 0;
    const depositRequired = Math.round(totalDue * depositPercent);

    // Snapshot the exact T&Cs text in effect right now, so what the customer
    // agreed to remains provable even if business_settings numbers change later.
    let termsSnapshot = null;
    let termsAcceptedAt = null;
    if (req.user.role === 'customer') {
      const { rows: settingsRows } = await client.query('SELECT * FROM business_settings WHERE id = 1');
      const s = settingsRows[0];
      termsSnapshot =
        (fulfillment_method === 'delivery'
          ? `Deposit ${s.deposit_percent}% (delivery, requested once accepted), `
          : `No deposit (pickup), `) +
        `no damage deposit, ${s.rental_window_hours}h rental window, late fee ₱${s.late_fee_per_hour}/hr, ` +
        `cleaning fee ₱${s.cleaning_fee_per_item}/item, full refund if cancelled ${s.full_refund_days_before}+ ` +
        `day(s) before event/delivery, no refund inside that window. ` +
        `Full text: GET /settings/terms at time of booking.`;
      termsAcceptedAt = new Date();
    }

    const bookingResult = await client.query(
      `INSERT INTO bookings
         (customer_id, event_date, start_time, end_time, delivery_address, fulfillment_method, status,
          payment_status, payment_method, subtotal, delivery_fee, labor_fee, total_due,
          terms_accepted_at, terms_snapshot, delivery_lat, delivery_lng,
          seasonal_surcharge_percent, seasonal_surcharge_amount,
          seasonal_surcharge_type, seasonal_surcharge_rule_name, contact_number)
       VALUES ($1, $2, $3, $4, $5, $6, 'inquiry', 'unpaid', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
       RETURNING *`,
      [customer_id, event_date, start_time || null, end_time || null, resolvedDeliveryAddress,
       fulfillment_method, payment_method || null, subtotal, effectiveDeliveryFee, laborFee, totalDue,
       termsAcceptedAt, termsSnapshot, deliveryLat, deliveryLng,
       seasonalSurchargePercent, seasonalSurchargeAmount,
       seasonalSurchargeType, seasonalSurchargeRuleName, contact_number.trim()]
    );
    const booking = bookingResult.rows[0];

    for (const line of resolvedLines) {
      await client.query(
        `INSERT INTO booking_items (booking_id, item_type_id, batch_id, quantity, rate_used, days_rented)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [booking.id, line.item_type_id, line.batch_id, line.quantity, line.rate_used, line.days_rented]
      );
    }

    for (const line of resolvedAddons) {
      await client.query(
        `INSERT INTO booking_addons (booking_id, addon_id, quantity, rate_used)
         VALUES ($1, $2, $3, $4)`,
        [booking.id, line.addon_id, line.quantity, line.rate_used]
      );
    }

    await client.query('COMMIT');

    const io = req.app.get('io');
    broadcast(io, 'admin_room', 'new_booking_request', { booking_id: booking.id, customer_id });
    broadcast(io, `calendar:${event_date}`, 'availability_changed', { event_date });

    res.status(201).json({
      ...booking,
      items: resolvedLines,
      addons: resolvedAddons,
      suggested_crew: suggestedCrew,
      deposit_required: depositRequired,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Could not create booking' });
  } finally {
    client.release();
  }
});

// ---------- PATCH /bookings/:id/payment — customer submits proof of payment ----------
// Payment is only ever accepted once admin has reviewed and confirmed the
// booking (PATCH /:id/review) — never while it's still 'inquiry' or
// 'pending_review', and never once it's 'rejected'/'cancelled'. This used
// to instead auto-move an 'inquiry' booking to 'pending_review' as a way
// of flagging it for review; that's been reversed — admin confirmation now
// has to come first, payment second. PAYMENT_ELIGIBLE_STATUSES (utils/
// bookingStatus.js) is the single source of truth for this gate, shared
// with POST /payments/proof.
router.patch('/:id/payment', requireAuth, requireRole('customer', 'admin'), async (req, res) => {
  const { proof_of_payment_url, deposit_paid, damage_deposit, payment_method } = req.body;
  const isCustomerSubmission = req.user.role === 'customer';

  if (isCustomerSubmission && !proof_of_payment_url) {
    return res.status(400).json({ error: 'Payment proof is required for customer payment submissions' });
  }

  if (payment_method != null && !['gcash', 'maya', 'bank_transfer'].includes(payment_method)) {
    return res.status(400).json({ error: "payment_method must be 'gcash', 'maya', or 'bank_transfer'" });
  }

  const { rows: existing } = await pool.query('SELECT * FROM bookings WHERE id = $1', [req.params.id]);
  if (!existing[0]) return res.status(404).json({ error: 'Booking not found' });
  if (req.user.role === 'customer' && existing[0].customer_id !== req.user.linked_customer_id) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  if (!PAYMENT_ELIGIBLE_STATUSES.includes(existing[0].status)) {
    return res.status(409).json({ error: 'Booking is not yet confirmed by admin' });
  }

  // Re-check status inside the UPDATE itself (not just the SELECT above) so
  // a status change racing with this request (e.g. admin rejects the
  // booking in the moment between our SELECT and this UPDATE) can't slip
  // payment_status through anyway — same conditional-UPDATE pattern used
  // in PATCH /:id/review and PATCH /:id/status.
  const { rows } = await pool.query(
    `UPDATE bookings SET
       proof_of_payment_url = COALESCE($1, proof_of_payment_url),
       deposit_paid = COALESCE($2, deposit_paid),
       damage_deposit = COALESCE($3, damage_deposit),
       payment_method = COALESCE($4, payment_method),
       payment_status = $7,
       payment_rejection_note = NULL,
       payment_verified_at = CASE WHEN $7 = 'paid' THEN now() ELSE NULL END,
       payment_verified_by = CASE WHEN $7 = 'paid' THEN $8 ELSE NULL END
     WHERE id = $5 AND status = ANY($6::text[]) RETURNING *`,
    [proof_of_payment_url, deposit_paid, damage_deposit, payment_method, req.params.id, PAYMENT_ELIGIBLE_STATUSES,
      isCustomerSubmission ? 'pending_verification' : 'paid', isCustomerSubmission ? null : req.user.sub]
  );
  if (!rows[0]) {
    return res.status(409).json({ error: 'Booking is not yet confirmed by admin' });
  }

  const io = req.app.get('io');
  broadcast(io, 'admin_room', 'booking_updated', { booking_id: rows[0].id, status: rows[0].status });

  // Best-effort email/SMS letting the customer know their payment proof
  // came through — never blocks the response if it fails (see notifySafely
  // in services/notification-triggers.js).
  if (rows[0].deposit_paid && rows[0].payment_status === 'paid') {
    notifyPaymentReceived(rows[0].id, rows[0].deposit_paid).catch((err) =>
      console.error('[notifyPaymentReceived failed]', err.message)
    );
  }

  res.json(rows[0]);
});

// ---------- POST /bookings/:id/send-quotation — manual send button ----------
// Admin clicks "Send Quotation" (before payment/approval) or "Send Receipt"
// (after payment/completion) in the booking drawer. Emails the customer the
// same document they can already view/print in-app. Never 500s the whole
// request on an SMTP failure — reports skipped/error status instead so the
// admin sees what happened without the page breaking.
router.post('/:id/send-quotation', requireAuth, requireRole('admin'), async (req, res) => {
  const isReceipt = req.body?.type === 'receipt';
  try {
    const result = await sendBookingDocumentEmail(req.params.id, isReceipt);

    await pool.query(
      `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
       VALUES ($1, $2, 'bookings', $3, $4)`,
      [
        req.user.sub,
        result.sent ? 'sent_document_email' : 'sent_document_email_failed',
        req.params.id,
        JSON.stringify({ type: isReceipt ? 'receipt' : 'quotation', ...result, booking: undefined }),
      ]
    );

    if (result.skipped) {
      return res.status(200).json({ sent: false, reason: result.skipped });
    }
    if (result.error) {
      return res.status(502).json({ sent: false, error: result.error });
    }
    res.json({ sent: true });
  } catch (err) {
    if (err.code === 'BOOKING_NOT_FOUND') {
      return res.status(404).json({ error: err.message });
    }
    console.error('Send quotation/receipt failed:', err);
    res.status(500).json({ error: 'Failed to send document' });
  }
});

// ---------- PATCH /bookings/:id/review — admin approves or rejects ----------
// "Approve" is also the "confirm with payment details" step (Phase 4): the
// admin picks which payment_qr_codes row to show the customer and finalizes
// the delivery fee, and the server recomputes+stores total_due from the
// booking's own subtotal/labor_fee — never trusts a total sent by the
// frontend. Requires a confirmation call to already be logged
// (call_confirmed_at, Phase 3) before a booking can be approved.
router.patch('/:id/review', requireAuth, requireRole('admin'), async (req, res) => {
  const { decision, review_notes, payment_method, delivery_fee, payment_qr_code_id } = req.body; // decision: 'approve' | 'reject'
  if (!['approve', 'reject'].includes(decision)) {
    return res.status(400).json({ error: "decision must be 'approve' or 'reject'" });
  }

  const newStatus = decision === 'approve' ? 'confirmed' : 'rejected';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Pull the current row first — approval needs to read
    // fulfillment_method/subtotal/labor_fee/call_confirmed_at to validate
    // and recompute total_due before the UPDATE below. Also re-checked in
    // the UPDATE's WHERE clause (same conditional-UPDATE pattern used
    // elsewhere in this file) so a status change racing with this request
    // can't slip a second review through.
    const { rows: currentRows } = await client.query(
      `SELECT * FROM bookings WHERE id = $1 AND status = 'pending_review'`,
      [req.params.id]
    );
    const current = currentRows[0];
    if (!current) {
      await client.query('ROLLBACK');
      const { rows: anyRow } = await pool.query('SELECT id FROM bookings WHERE id = $1', [req.params.id]);
      if (!anyRow[0]) return res.status(404).json({ error: 'Booking not found' });
      return res.status(409).json({ error: 'Booking is not awaiting review (already reviewed)' });
    }

    // Defaults for reject / unchanged fields — the UPDATE below always
    // writes these columns, so a reject just re-persists the existing
    // values rather than clearing anything out.
    let finalPaymentMethod = current.payment_method;
    let finalDeliveryFee = current.delivery_fee;
    let finalTotalDue = current.total_due;
    let finalQrId = current.payment_qr_code_id;
    let finalQrProvider = current.payment_qr_provider;
    let finalQrAccountName = current.payment_qr_account_name;
    let finalQrAccountNumber = current.payment_qr_account_number;
    let finalQrImageUrl = current.payment_qr_image_url;

    if (decision === 'approve') {
      // ---- Confirm-with-payment-details validation (Phase 4) ----
      if (!current.call_confirmed_at) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'A confirmation call must be logged (PATCH /:id/call-confirmation) before this booking can be approved.',
        });
      }

      if (current.fulfillment_method === 'delivery' && current.delivery_safety_status !== 'safe') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'The delivery location must be reviewed and marked safe before this booking can be approved.',
        });
      }

      if (current.fulfillment_method === 'delivery' && !current.delivery_address &&
          (current.delivery_lat == null || current.delivery_lng == null)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'A delivery address or map pin is required before approval.' });
      }

      if (!payment_method || !ALLOWED_PAYMENT_METHODS.includes(payment_method)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `payment_method is required and must be one of ${ALLOWED_PAYMENT_METHODS.join(', ')}`,
        });
      }

      if (payment_qr_code_id == null) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'payment_qr_code_id is required' });
      }
      const { rows: qrRows } = await client.query(
        `SELECT id, provider, account_name, account_number, image_url FROM payment_qr_codes WHERE id = $1`,
        [payment_qr_code_id]
      );
      if (!qrRows[0]) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'payment_qr_code_id does not reference a known QR code' });
      }
      const qr = qrRows[0];

      // delivery_fee is admin-set per booking — required for delivery
      // (the address-based estimate at booking-creation time may not be
      // final), forced to 0 for pickup regardless of what was sent.
      if (current.fulfillment_method === 'delivery') {
        const fee = Number(delivery_fee);
        if (delivery_fee == null || Number.isNaN(fee) || fee < 0) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'delivery_fee is required (a non-negative number) for delivery bookings' });
        }
        finalDeliveryFee = fee;
      } else {
        finalDeliveryFee = 0;
      }

      // Server is the sole source of truth for total_due — subtotal and
      // labor_fee were fixed at booking-creation time (POST /), only
      // delivery_fee is finalized here; never trust a total sent from the
      // frontend.
      finalTotalDue = round2(Number(current.subtotal || 0) + finalDeliveryFee + Number(current.labor_fee || 0));
      finalPaymentMethod = payment_method;
      finalQrId = qr.id;
      finalQrProvider = qr.provider;
      finalQrAccountName = qr.account_name;
      finalQrAccountNumber = qr.account_number;
      finalQrImageUrl = qr.image_url;
    }

    const { rows } = await client.query(
      `UPDATE bookings SET
         status = $1, review_notes = $2, reviewed_by = $3,
         payment_method = $4, delivery_fee = $5, total_due = $6,
         payment_qr_code_id = $7, payment_qr_provider = $8,
         payment_qr_account_name = $9, payment_qr_account_number = $10,
         payment_qr_image_url = $11
       WHERE id = $12 AND status = 'pending_review' RETURNING *`,
      [
        newStatus, review_notes || null, req.user.linked_owner_id || null,
        finalPaymentMethod, finalDeliveryFee, finalTotalDue,
        finalQrId, finalQrProvider, finalQrAccountName, finalQrAccountNumber, finalQrImageUrl,
        req.params.id,
      ]
    );
    if (!rows[0]) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Booking is not awaiting review (already reviewed)' });
    }
    const booking = rows[0];

    if (decision === 'reject') {
      await client.query(
        `UPDATE bookings SET payment_status = 'refund_pending' WHERE id = $1 AND payment_status = 'paid'`,
        [booking.id]
      );
    }

    await client.query(
      `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
       VALUES ($1, $2, 'bookings', $3, $4)`,
      [
        req.user.sub,
        decision === 'approve' ? 'approved_booking' : 'rejected_booking',
        booking.id,
        decision === 'approve'
          ? JSON.stringify({
              review_notes: review_notes || null,
              payment_method: booking.payment_method,
              delivery_fee: booking.delivery_fee,
              total_due: booking.total_due,
              payment_qr_code_id: booking.payment_qr_code_id,
            })
          : (review_notes || null),
      ]
    );

    // Notify the customer's account — in-app (live) plus email/SMS if on file.
    const { rows: userRows } = await client.query(
      `SELECT u.id, COALESCE(c.email, u.email) AS email, c.contact_number
       FROM users u JOIN customers c ON c.id = u.linked_customer_id
       WHERE u.linked_customer_id = $1`,
      [booking.customer_id]
    );
    await client.query('COMMIT');

    const io = req.app.get('io');
    const message =
      decision === 'approve'
        ? `Your booking for ${booking.event_date} has been confirmed.`
        : `Your booking for ${booking.event_date} was not approved. Your deposit will be refunded.`;
    for (const u of userRows) {
      await notifyCustomer(
        pool, io,
        { userId: u.id, email: u.email, phone: u.contact_number },
        'booking_update', message,
        decision === 'approve' ? 'Your booking is confirmed!' : 'Update on your booking request'
      );
    }
    broadcast(io, `calendar:${booking.event_date}`, 'availability_changed', { event_date: booking.event_date });

    // Auto-send the quotation by email once approved — best-effort, never
    // blocks the response or the approval itself if SMTP isn't configured
    // or the send fails for any reason.
    if (decision === 'approve') {
      sendBookingDocumentEmail(booking.id, false)
        .then((result) =>
          pool.query(
            `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
             VALUES ($1, $2, 'bookings', $3, $4)`,
            [
              req.user.sub,
              result.sent ? 'auto_sent_quotation' : 'auto_sent_quotation_failed',
              booking.id,
              JSON.stringify({ ...result, booking: undefined }),
            ]
          )
        )
        .catch((err) => console.error('[auto-send quotation failed]', err.message));
    }

    res.json(booking);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Review failed' });
  } finally {
    client.release();
  }
});

// ---------- PATCH /bookings/:id/reject — admin rejects, reason required ----------
// A dedicated, always-explicit rejection path. Unlike PATCH /:id/review's
// `review_notes` (optional, and documented + enforced as internal-only —
// see the `delete booking.review_notes` line in GET /:id), this endpoint
// always requires a `reason` and stores it in the customer-facing
// `rejection_note` column: no silent rejections, and the customer is
// always told something in the admin's own words. Valid from 'inquiry' or
// 'pending_review' only — same conditional-UPDATE + 409 pattern used
// elsewhere in this file, so a status change racing with this request
// can't be clobbered.
//
// Deliberately does NOT touch any block/ban flag on the customer (there
// isn't one in this schema) — a rejected booking has zero effect on the
// customer's ability to submit a new one.
const REJECTABLE_FROM_STATUSES = ['inquiry', 'pending_review'];

router.patch('/:id/reject', requireAuth, requireRole('admin'), async (req, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason) {
    return res.status(400).json({ error: 'A reason is required to reject a booking.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `UPDATE bookings SET
         status = 'rejected', rejection_note = $1, reviewed_by = $2
       WHERE id = $3 AND status = ANY($4::text[]) RETURNING *`,
      [reason, req.user.linked_owner_id || null, req.params.id, REJECTABLE_FROM_STATUSES]
    );
    const booking = rows[0];
    if (!booking) {
      await client.query('ROLLBACK');
      const { rows: currentRows } = await pool.query('SELECT status FROM bookings WHERE id = $1', [req.params.id]);
      if (!currentRows[0]) return res.status(404).json({ error: 'Booking not found' });
      return res.status(409).json({
        error: `Cannot reject a booking from its current status ('${currentRows[0].status}'). Expected one of: ${REJECTABLE_FROM_STATUSES.join(', ')}.`,
      });
    }

    // Mirrors PATCH /:id/review's reject-side refund handling — a deposit
    // already paid on a booking that ends up rejected still needs to go
    // back, regardless of which rejection path was used.
    await client.query(
      `UPDATE bookings SET payment_status = 'refund_pending' WHERE id = $1 AND payment_status = 'paid'`,
      [booking.id]
    );

    await client.query(
      `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
       VALUES ($1, 'rejected_booking', 'bookings', $2, $3)`,
      [req.user.sub, booking.id, reason]
    );

    // Notify the customer's account — in-app (live) plus email/SMS if on
    // file. Keep this message generic (mirrors PATCH /:id/review); the
    // actual reason is surfaced in-app via GET /bookings, framed with
    // warmer copy (see public/app.js) rather than pushed verbatim through
    // an SMS/email channel we don't control the presentation of.
    const { rows: userRows } = await client.query(
      `SELECT u.id, COALESCE(c.email, u.email) AS email, c.contact_number
       FROM users u JOIN customers c ON c.id = u.linked_customer_id
       WHERE u.linked_customer_id = $1`,
      [booking.customer_id]
    );
    await client.query('COMMIT');

    const io = req.app.get('io');
    for (const u of userRows) {
      await notifyCustomer(
        pool, io,
        { userId: u.id, email: u.email, phone: u.contact_number },
        'booking_update',
        `Your booking for ${booking.event_date} was not approved. Your deposit will be refunded if one was paid.`,
        'Update on your booking request'
      );
    }
    broadcast(io, `calendar:${booking.event_date}`, 'availability_changed', { event_date: booking.event_date });
    broadcast(io, 'admin_room', 'booking_updated', { booking_id: booking.id, status: 'rejected' });

    res.json(booking);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Rejection failed' });
  } finally {
    client.release();
  }
});

// ---------- PATCH /bookings/:id/location-safety — admin safety gate ----------
// This is deliberately separate from the customer call confirmation: the
// operator must inspect the pinned/address location and decide whether the
// delivery crew can safely reach and work there.
router.patch('/:id/location-safety', requireAuth, requireRole('admin'), async (req, res) => {
  const { decision, notes } = req.body || {};
  if (!['safe', 'unsafe', 'needs_review'].includes(decision)) {
    return res.status(400).json({ error: "decision must be 'safe', 'unsafe', or 'needs_review'" });
  }

  const { rows: bookingRows } = await pool.query(
    `SELECT delivery_address, delivery_lat, delivery_lng
     FROM bookings
     WHERE id = $1 AND fulfillment_method = 'delivery'
       AND status IN ('inquiry', 'pending_review')`,
    [req.params.id]
  );
  if (!bookingRows[0]) return res.status(404).json({ error: 'Delivery booking not found or no longer awaiting review.' });
  if (decision === 'safe' && !bookingRows[0].delivery_address &&
      (bookingRows[0].delivery_lat == null || bookingRows[0].delivery_lng == null)) {
    return res.status(400).json({ error: 'A delivery address or map pin is required before marking the location safe.' });
  }
  if (decision !== 'safe' && (!notes || !notes.trim())) {
    return res.status(400).json({ error: 'A note is required when a location is unsafe or needs more review.' });
  }

  const { rows } = await pool.query(
    `UPDATE bookings
     SET delivery_safety_status = $1,
         delivery_safety_notes = $2,
         delivery_safety_reviewed_at = now(),
         delivery_safety_reviewed_by = $3
     WHERE id = $4 AND fulfillment_method = 'delivery' AND status IN ('inquiry', 'pending_review')
     RETURNING *`,
    [decision, typeof notes === 'string' ? notes.trim() || null : null, req.user.sub, req.params.id]
  );
  if (!rows[0]) {
    const { rows: currentRows } = await pool.query('SELECT id, status, fulfillment_method FROM bookings WHERE id = $1', [req.params.id]);
    if (!currentRows[0]) return res.status(404).json({ error: 'Booking not found' });
    return res.status(409).json({ error: 'Only delivery bookings awaiting review can receive a safety decision.' });
  }

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'reviewed_delivery_safety', 'bookings', $2, $3)`,
    [req.user.sub, rows[0].id, JSON.stringify({ decision, notes: rows[0].delivery_safety_notes })]
  );
  res.json(rows[0]);
});

// ---------- PATCH /bookings/:id/call-confirmation — admin logs a confirmation call ----------
// Lightweight checkpoint, not a hard gate: records that admin actually
// called the customer to confirm order details before approving the
// booking. Only makes sense before a booking has been decided on, so it's
// restricted to the same window PATCH /:id/review acts on ('inquiry' or
// 'pending_review') — same conditional-UPDATE + 409 pattern used there and
// in PATCH /:id/payment. Can be called more than once (e.g. a follow-up
// call) — each call just overwrites call_confirmed_at/call_notes with the
// latest.
router.patch('/:id/call-confirmation', requireAuth, requireRole('admin'), async (req, res) => {
  const { notes } = req.body;

  const { rows } = await pool.query(
    `UPDATE bookings SET call_confirmed_at = now(), call_notes = $1
     WHERE id = $2 AND status = ANY($3::text[]) RETURNING *`,
    [notes || null, req.params.id, ['inquiry', 'pending_review']]
  );
  if (!rows[0]) {
    const { rows: currentRows } = await pool.query('SELECT status FROM bookings WHERE id = $1', [req.params.id]);
    if (!currentRows[0]) return res.status(404).json({ error: 'Booking not found' });
    return res.status(409).json({
      error: `Can only log a confirmation call while the booking is awaiting review (currently '${currentRows[0].status}').`,
    });
  }

  res.json(rows[0]);
});

// ---------- PATCH /bookings/:id/status — general status transitions ----------
// confirmed -> ongoing -> completed, or -> cancelled. Completion triggers the
// earnings split (5D), loyalty counter (5E), and flips rented units back to
// 'available' inventory.
router.patch('/:id/status', requireAuth, requireRole('admin', 'delivery_staff'), async (req, res) => {
  const { status } = req.body;
  if (!VALID_TARGET_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of ${VALID_TARGET_STATUSES.join(', ')}` });
  }
  if (req.user.role === 'delivery_staff' && !(await isStaffAssignedToBooking(req.params.id, req.user.linked_staff_id))) {
    return res.status(403).json({ error: 'Forbidden — not your job' });
  }

  // Section D's status flow is inquiry -> pending_review -> confirmed/rejected
  // -> ongoing -> completed/cancelled. Without this guard, any booking —
  // including one never approved by an admin — could be pushed straight to
  // 'completed' and fire the earnings split, which breaks the manual-
  // approval-only design principle from Section 1. Mirrors the same
  // conditional-UPDATE + 409 pattern already used in PATCH /:id/review.
  // Rules live in utils/bookingStatus.js so they're covered by the unit
  // test suite (tests/unit/bookingStatus.test.js) without needing a DB.
  const allowedFrom = { [status]: getAllowedFrom(status) };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `UPDATE bookings SET status = $1 WHERE id = $2 AND status = ANY($3::text[]) RETURNING *`,
      [status, req.params.id, allowedFrom[status]]
    );
    const booking = rows[0];
    if (!booking) {
      await client.query('ROLLBACK');
      const { rows: currentRows } = await pool.query('SELECT status FROM bookings WHERE id = $1', [req.params.id]);
      if (!currentRows[0]) return res.status(404).json({ error: 'Booking not found' });
      return res.status(409).json({
        error: `Cannot move booking to '${status}' from its current status ('${currentRows[0].status}'). Expected one of: ${allowedFrom[status].join(', ')}.`,
      });
    }

    if (status === 'completed') {
      const { rows: scanRows } = await client.query(
        `SELECT COALESCE(SUM(scanned_out_count), 0) AS scanned_out_count,
                COALESCE(SUM(scanned_in_count), 0) AS scanned_in_count
         FROM booking_scan_summary
         WHERE booking_id = $1`,
        [booking.id]
      );
      const scannedOut = Number(scanRows[0]?.scanned_out_count || 0);
      const scannedIn = Number(scanRows[0]?.scanned_in_count || 0);
      if (scannedOut > 0 && scannedIn < scannedOut) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: `Cannot complete booking: ${scannedOut - scannedIn} scanned item(s) are still missing from the return count.`,
        });
      }
    }

    let earnings = [];
    let loyalty = null;
    let batchesNeedingMaintenanceAlert = [];

    if (status === 'completed') {
      earnings = await runEarningsSplit(client, booking.id);
      loyalty = await runLoyaltyTrigger(client, booking.customer_id);

      // Phase 2 item #6: starts the damage-report window clock — see
      // services/damage-window.js for the auto-close job that reads this.
      await client.query(`UPDATE bookings SET completed_at = now() WHERE id = $1`, [booking.id]);

      // Section B: units return to available once the job completes.
      await client.query(
        `UPDATE inventory_units u SET status = 'available'
         FROM inventory_batches b, booking_items bi
         WHERE u.batch_id = b.id AND bi.batch_id = b.id AND bi.booking_id = $1
           AND u.status = 'rented'`,
        [booking.id]
      );

      // Maintenance/cleaning-due alerts (Medium-effort feature #3) — every
      // completed job wears down the batches that fulfilled it, so bump
      // each one's uses_since_maintenance by that line's quantity. If a
      // batch crosses business_settings.maintenance_alert_threshold_uses,
      // fire an admin notification ONCE (maintenance_alert_sent_at guards
      // against re-alerting on every subsequent booking) — an admin clears
      // it via PATCH /inventory/batches/:id/reset-maintenance after
      // actually doing the maintenance/cleaning pass.
      const { rows: usedBatches } = await client.query(
        `UPDATE inventory_batches b SET uses_since_maintenance = b.uses_since_maintenance + bi.total_qty
         FROM (
           SELECT batch_id, SUM(quantity) AS total_qty
           FROM booking_items
           WHERE booking_id = $1 AND batch_id IS NOT NULL
           GROUP BY batch_id
         ) bi
         WHERE b.id = bi.batch_id
         RETURNING b.id, b.uses_since_maintenance, b.maintenance_alert_sent_at, b.item_type_id`,
        [booking.id]
      );
      const { rows: thresholdRows } = await client.query(
        'SELECT maintenance_alert_threshold_uses FROM business_settings WHERE id = 1'
      );
      const maintenanceThreshold = Number(thresholdRows[0]?.maintenance_alert_threshold_uses) || 50;
      const batchesNeedingAlert = usedBatches.filter(
        (b) => b.uses_since_maintenance >= maintenanceThreshold && !b.maintenance_alert_sent_at
      );
      for (const b of batchesNeedingAlert) {
        await client.query(`UPDATE inventory_batches SET maintenance_alert_sent_at = now() WHERE id = $1`, [b.id]);
      }
      batchesNeedingMaintenanceAlert = batchesNeedingAlert;

      await client.query(
        `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
         VALUES ($1, 'completed_booking', 'bookings', $2, NULL)`,
        [req.user.sub, booking.id]
      );

      // Auto-send the official receipt by email once completed —
      // best-effort, fires after commit below so it never risks the
      // earnings-split transaction.
      const userIdForAudit = req.user.sub;
      const bookingIdForReceipt = booking.id;
      process.nextTick(() => {
        sendBookingDocumentEmail(bookingIdForReceipt, true)
          .then((result) =>
            pool.query(
              `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
               VALUES ($1, $2, 'bookings', $3, $4)`,
              [
                userIdForAudit,
                result.sent ? 'auto_sent_receipt' : 'auto_sent_receipt_failed',
                bookingIdForReceipt,
                JSON.stringify({ ...result, booking: undefined }),
              ]
            )
          )
          .catch((err) => console.error('[auto-send receipt failed]', err.message));
      });
    }

    if (status === 'cancelled') {
      // Section 8.5 refund rule (single cutoff): cancelling/rescheduling
      // full_refund_days_before+ day(s) before event_date -> full refund of
      // deposit; inside that window -> a cancellation fee is auto-charged
      // against the deposit instead (business_settings
      // .late_cancellation_fee_percent — defaults to 100%, i.e. the whole
      // deposit, which is exactly the old no-refund behavior, just now
      // recorded as an explicit amount instead of silently withheld).
      // days_before uses whole calendar days between today and the event date.
      const { rows: settingsRows } = await client.query(
        'SELECT full_refund_days_before, late_cancellation_fee_percent FROM business_settings WHERE id = 1'
      );
      const cutoffDays = Number(settingsRows[0].full_refund_days_before);
      const feePercent = Number(settingsRows[0].late_cancellation_fee_percent ?? 100);
      const msPerDay = 24 * 60 * 60 * 1000;
      const daysUntilEvent = Math.floor(
        (new Date(booking.event_date).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / msPerDay
      );
      const hasDeposit = Number(booking.deposit_paid || 0) > 0;
      const qualifiesForRefund = hasDeposit && daysUntilEvent >= cutoffDays;
      const cancellationFee = qualifiesForRefund
        ? 0
        : round2((Number(booking.deposit_paid || 0) * feePercent) / 100);

      if (qualifiesForRefund) {
        await client.query(
          `UPDATE bookings SET payment_status = 'refund_pending', cancellation_fee_amount = 0 WHERE id = $1`,
          [booking.id]
        );
      } else if (cancellationFee > 0) {
        await client.query(
          `UPDATE bookings SET cancellation_fee_amount = $1 WHERE id = $2`,
          [cancellationFee, booking.id]
        );
      }

      // Whatever units this booking had on hold (or already marked 'rented'
      // if it was cancelled mid-job from 'ongoing') go back into the usable
      // pool immediately — a cancelled booking should free stock for other
      // customers right away, not just implicitly via check_item_availability()
      // ignoring 'cancelled' bookings from here on.
      await client.query(
        `UPDATE inventory_units u SET status = 'available'
         FROM inventory_batches b, booking_items bi
         WHERE u.batch_id = b.id AND bi.batch_id = b.id AND bi.booking_id = $1
           AND u.status = 'rented'`,
        [booking.id]
      );

      await client.query(
        `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
         VALUES ($1, 'cancelled_booking', 'bookings', $2, $3)`,
        [
          req.user.sub,
          booking.id,
          JSON.stringify({ days_until_event: daysUntilEvent, refund_qualified: qualifiesForRefund, cancellation_fee_amount: cancellationFee }),
        ]
      );
    }

    if (status === 'no_show') {
      // Customer never showed up for pickup/delivery. There's no "days
      // before the event" cutoff to check here — a no-show fee applies
      // whenever it happens — but it's the same shape as the cancellation
      // fee above: a configurable % of the deposit, tied to the deposit
      // policy, recorded explicitly rather than just leaving payment_status
      // as 'paid' with no record of why.
      const { rows: settingsRows } = await client.query(
        'SELECT no_show_fee_percent FROM business_settings WHERE id = 1'
      );
      const feePercent = Number(settingsRows[0].no_show_fee_percent ?? 100);
      const noShowFee = round2((Number(booking.deposit_paid || 0) * feePercent) / 100);

      if (noShowFee > 0) {
        await client.query(
          `UPDATE bookings SET cancellation_fee_amount = $1 WHERE id = $2`,
          [noShowFee, booking.id]
        );
      }

      // Units never left (or, if marked 'ongoing' first then no-showed on
      // return, are being written off as recovered) — release them.
      await client.query(
        `UPDATE inventory_units u SET status = 'available'
         FROM inventory_batches b, booking_items bi
         WHERE u.batch_id = b.id AND bi.batch_id = b.id AND bi.booking_id = $1
           AND u.status = 'rented'`,
        [booking.id]
      );

      await client.query(
        `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
         VALUES ($1, 'marked_no_show', 'bookings', $2, $3)`,
        [req.user.sub, booking.id, JSON.stringify({ no_show_fee_amount: noShowFee })]
      );
    }

    if (status === 'ongoing') {
      // Mark allocated units as rented for the duration of the job.
      await client.query(
        `UPDATE inventory_units u SET status = 'rented'
         FROM inventory_batches b, booking_items bi
         WHERE u.batch_id = b.id AND bi.batch_id = b.id AND bi.booking_id = $1
           AND u.status = 'available'`,
        [booking.id]
      );
    }

    await client.query('COMMIT');

    const io = req.app.get('io');
    broadcast(io, `calendar:${booking.event_date}`, 'availability_changed', { event_date: booking.event_date });
    broadcast(io, 'admin_room', 'booking_updated', { booking_id: booking.id, status });

    // Best-effort email/SMS to the customer for statuses that warrant one
    // ('ongoing' = items are out, 'completed' = thanks/review nudge,
    // 'cancelled'/'no_show' = fee notice if one was charged).
    // 'confirmed'/'rejected' are already handled in PATCH /:id/review above.
    // Never blocks the response if the send fails.
    notifyBookingStatusChange(booking.id, status).catch((err) =>
      console.error('[notifyBookingStatusChange failed]', err.message)
    );

    // Maintenance/cleaning-due alerts — best-effort, fires after commit so
    // it never risks the earnings-split transaction. Notifies every admin
    // account (in-app, live via socket if connected) that a batch just
    // crossed its usage threshold.
    if (batchesNeedingMaintenanceAlert.length > 0) {
      (async () => {
        try {
          const { rows: batchDetails } = await pool.query(
            `SELECT b.id, b.uses_since_maintenance, it.name AS item_type_name
             FROM inventory_batches b JOIN item_types it ON it.id = b.item_type_id
             WHERE b.id = ANY($1::int[])`,
            [batchesNeedingMaintenanceAlert.map((b) => b.id)]
          );
          const { rows: admins } = await pool.query(
            `SELECT id FROM users WHERE role = 'admin' AND deleted_at IS NULL`
          );
          for (const detail of batchDetails) {
            const message = `Batch #${detail.id} (${detail.item_type_name}) has been used ${detail.uses_since_maintenance} times since its last maintenance/cleaning check — worth a look before the next job.`;
            for (const admin of admins) {
              await notifyUser(pool, io, admin.id, 'maintenance_due', message);
            }
          }
        } catch (err) {
          console.error('[maintenance-alert notify failed]', err.message);
        }
      })();
    }

    res.json({ ...booking, earnings, loyalty });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Status update failed' });
  } finally {
    client.release();
  }
});

// ---------- PATCH /bookings/:id/fees — admin records late/cleaning fees ----------
// These are charged to the customer same as before, but per Randall's
// preference they are kept entirely as his own personal income (not split
// with co-owners by investment %) — see services/earnings.js. Recording
// them here (rather than folding them into total_due) keeps them visible
// and separately auditable.
router.patch('/:id/fees', requireAuth, requireRole('admin'), async (req, res) => {
  const { late_fee_amount, cleaning_fee_amount } = req.body;

  const { rows: existingRows } = await pool.query('SELECT * FROM bookings WHERE id = $1', [req.params.id]);
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'Booking not found' });

  const newLateFee = late_fee_amount != null ? Number(late_fee_amount) : Number(existing.late_fee_amount || 0);
  const newCleaningFee = cleaning_fee_amount != null ? Number(cleaning_fee_amount) : Number(existing.cleaning_fee_amount || 0);
  const oldLateFee = Number(existing.late_fee_amount || 0);
  const oldCleaningFee = Number(existing.cleaning_fee_amount || 0);
  const newTotalDue = Number(existing.total_due || 0) - oldLateFee - oldCleaningFee + newLateFee + newCleaningFee;

  const { rows } = await pool.query(
    `UPDATE bookings SET
       late_fee_amount = $1,
       cleaning_fee_amount = $2,
       total_due = $3
     WHERE id = $4 RETURNING *`,
    [newLateFee, newCleaningFee, newTotalDue, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Booking not found' });

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'recorded_late_cleaning_fee', 'bookings', $2, $3)`,
    [req.user.sub, req.params.id, JSON.stringify(req.body)]
  );

  res.json(rows[0]);
});

// ---------- PATCH /bookings/:id/id-collateral — delivery staff / admin ----------
// Physical ID held/returned tracking only — never an image (Section D, 2.5).
router.patch('/:id/id-collateral', requireAuth, requireRole('admin', 'delivery_staff'), async (req, res) => {
  const { id_held, id_returned } = req.body;
  if (req.user.role === 'delivery_staff' && !(await isStaffAssignedToBooking(req.params.id, req.user.linked_staff_id))) {
    return res.status(403).json({ error: 'Forbidden — not your job' });
  }

  const { rows } = await pool.query(
    `UPDATE bookings SET
       id_held = COALESCE($1, id_held),
       id_held_by = CASE WHEN $1 IS NOT NULL THEN $2 ELSE id_held_by END,
       id_returned = COALESCE($3, id_returned)
     WHERE id = $4 RETURNING *`,
    [id_held || null, req.user.sub, id_returned, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Booking not found' });

  // Only fire when the ID was JUST confirmed returned on this call, not on
  // every unrelated edit to this endpoint.
  if (id_returned === true) {
    notifyIdReturned(rows[0].id).catch((err) =>
      console.error('[notifyIdReturned failed]', err.message)
    );
  }

  res.json(rows[0]);
});

// ---------- PATCH /bookings/:id/close-damage-window — admin manual override ----------
// Phase 2 item #6: normally the hourly job in services/damage-window.js
// closes this automatically once the configured window passes with no
// damage report filed. This lets an admin close it early by hand — e.g.
// items were inspected and cleared on the spot, no need to wait out the
// full window — but still blocks closing a booking that already has a
// damage report on file (that should stay open as a real dispute, not be
// waved through).
router.patch('/:id/close-damage-window', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows: bookingRows } = await pool.query('SELECT * FROM bookings WHERE id = $1', [req.params.id]);
  const booking = bookingRows[0];
  if (!booking) return res.status(404).json({ error: 'Booking not found' });
  if (booking.status !== 'completed') {
    return res.status(400).json({ error: 'Only completed bookings have a damage-report window to close' });
  }
  if (booking.damage_window_closed_at) {
    return res.status(400).json({ error: 'This booking\'s damage-report window is already closed' });
  }
  const { rows: reportRows } = await pool.query('SELECT 1 FROM damage_reports WHERE booking_id = $1', [req.params.id]);
  if (reportRows.length > 0) {
    return res.status(400).json({ error: 'Cannot close — a damage report has been filed against this booking' });
  }

  const { rows } = await pool.query(
    `UPDATE bookings SET damage_window_closed_at = now() WHERE id = $1 RETURNING *`,
    [req.params.id]
  );
  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'damage_window_closed_manually', 'bookings', $2, NULL)`,
    [req.user.sub, req.params.id]
  );
  res.json(rows[0]);
});

module.exports = router;