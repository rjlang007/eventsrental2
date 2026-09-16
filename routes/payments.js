const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const pool = require('../db/pool');
const { requireAuth, requireRole, numericParamGuard } = require('../middleware/auth');
const { PAYMENT_ELIGIBLE_STATUSES } = require('../utils/bookingStatus');
const { notifyPaymentReceived } = require('../services/notification-triggers');
const { hasValidSignature } = require('../utils/fileValidation');

// Only :bookingId is numeric - :ref (proof-of-payment file reference) is a
// generated filename token and must NOT be guarded as an integer.
router.param('bookingId', numericParamGuard('Booking id'));

// Section 6: "File uploads (payment proofs, item-condition photos) validated
// for type/size, stored outside the public web root, served only to
// authorized roles." uploads/ is NOT served statically by Express (see
// server.js) - files only leave the server through the protected GET below.
const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const MAX_SIZE = 8 * 1024 * 1024; // 8MB
const MIME_EXTENSIONS = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf' };

const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (req, file, cb) => {
    const ext = MIME_EXTENSIONS[file.mimetype];
    cb(null, `${crypto.randomUUID()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_SIZE },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME.has(file.mimetype)) {
      return cb(new Error('Unsupported file type'));
    }
    cb(null, true);
  },
});

// POST /payments/proof - customer uploads a payment proof image/PDF for a booking.
// Returns an internal file reference (not a public URL) to store on the booking.
//
// Section D: payment is only ever accepted once admin has reviewed and
// confirmed the booking - never while it's still 'inquiry'/'pending_review'
// (that's what "reviewed and confirmed" means) and never once it's been
// 'rejected'/'cancelled'. booking_id is required here specifically so we
// can look that status up before accepting the file; PAYMENT_ELIGIBLE_STATUSES
// is the single source of truth for the gate, shared with PATCH
// /bookings/:id/payment in routes/bookings.js. Also confirms total_due has
// actually been finalized (set by PATCH /bookings/:id/review's approve
// step, Phase 4) before accepting a proof - a booking should never be
// 'confirmed' without a total to pay against, but this is a defensive,
// independent check rather than trusting that invariant blindly.
router.post('/proof', requireAuth, requireRole('customer', 'admin'), upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'file is required' });

  // Clean up the just-uploaded file on any rejection below - multer has
  // already written it to disk by this point, and we don't want orphaned
  // uploads piling up in uploads/ for requests we're refusing.
  const cleanupUploadedFile = () => fs.unlink(req.file.path, () => {});
  if (!(await hasValidSignature(req.file.path, req.file.mimetype))) {
    cleanupUploadedFile();
    return res.status(400).json({ error: 'The uploaded file content does not match its declared type' });
  }

  const bookingId = Number(req.body.booking_id);
  if (!req.body.booking_id || !Number.isInteger(bookingId) || bookingId <= 0) {
    cleanupUploadedFile();
    return res.status(400).json({ error: 'booking_id is required' });
  }

  const { rows } = await pool.query('SELECT id, customer_id, status, total_due FROM bookings WHERE id = $1', [bookingId]);
  const booking = rows[0];
  if (!booking) {
    cleanupUploadedFile();
    return res.status(404).json({ error: 'Booking not found' });
  }
  if (req.user.role === 'customer' && booking.customer_id !== req.user.linked_customer_id) {
    cleanupUploadedFile();
    return res.status(403).json({ error: 'Forbidden' });
  }
  if (!PAYMENT_ELIGIBLE_STATUSES.includes(booking.status)) {
    cleanupUploadedFile();
    return res.status(409).json({ error: 'Booking is not yet confirmed by admin' });
  }
  if (booking.total_due == null || Number(booking.total_due) <= 0) {
    cleanupUploadedFile();
    return res.status(409).json({ error: 'This booking does not have a finalized total to pay against yet.' });
  }

  res.status(201).json({ file_ref: req.file.filename });
});

// DELETE /payments/proof/:ref - removes a proof uploaded during a failed
// second-step attach, preventing orphaned files in uploads/.
router.delete('/proof/:ref', requireAuth, requireRole('customer', 'admin'), async (req, res) => {
  const bookingId = Number(req.body?.booking_id);
  const ref = req.params.ref;
  if (!Number.isInteger(bookingId) || bookingId <= 0) return res.status(400).json({ error: 'booking_id is required' });
  if (!/^[a-f0-9-]+\.[a-z0-9]+$/i.test(ref)) return res.status(400).json({ error: 'Invalid file reference' });

  const { rows } = await pool.query('SELECT customer_id, payment_status FROM bookings WHERE id = $1', [bookingId]);
  if (!rows[0]) return res.status(404).json({ error: 'Booking not found' });
  if (req.user.role === 'customer' && rows[0].customer_id !== req.user.linked_customer_id) return res.status(403).json({ error: 'Forbidden' });
  if (rows[0].payment_status === 'paid') return res.status(409).json({ error: 'A verified payment proof cannot be deleted' });

  await fs.promises.unlink(path.join(UPLOAD_DIR, ref)).catch(() => {});
  res.status(204).end();
});

// PATCH /payments/:bookingId/verify - admin manually accepts or rejects a
// customer's payment proof. No payment gateway or webhook is involved.
router.patch('/:bookingId/verify', requireAuth, requireRole('admin'), async (req, res) => {
  const { decision, rejection_note } = req.body || {};
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: "decision must be 'approve' or 'reject'" });
  if (decision === 'reject' && (!rejection_note || !rejection_note.trim())) {
    return res.status(400).json({ error: 'A rejection note is required' });
  }

  const { rows } = await pool.query(
    `UPDATE bookings SET
       payment_status = $1,
       payment_verified_at = CASE WHEN $1 = 'paid' THEN now() ELSE NULL END,
       payment_verified_by = CASE WHEN $1 = 'paid' THEN $2 ELSE NULL END,
       payment_rejection_note = $3
     WHERE id = $4 AND payment_status = 'pending_verification'
     RETURNING *`,
    [decision === 'approve' ? 'paid' : 'unpaid', req.user.sub, decision === 'reject' ? rejection_note.trim() : null, req.params.bookingId]
  );
  if (!rows[0]) return res.status(409).json({ error: 'Booking has no payment proof awaiting verification' });

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, $2, 'bookings', $3, $4)`,
    [req.user.sub, decision === 'approve' ? 'verified_payment' : 'rejected_payment_proof', rows[0].id, JSON.stringify({ rejection_note: rejection_note || null })]
  );
  if (decision === 'approve' && rows[0].deposit_paid) {
    notifyPaymentReceived(rows[0].id, rows[0].deposit_paid).catch((err) => console.error('[notifyPaymentReceived failed]', err.message));
  }
  res.json(rows[0]);
});

// POST /payments/condition-photo - before/after condition photos for damage_reports
router.post('/condition-photo', requireAuth, requireRole('admin', 'delivery_staff'), upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'file is required' });
  if (!(await hasValidSignature(req.file.path, req.file.mimetype))) {
    await fs.promises.unlink(req.file.path).catch(() => {});
    return res.status(400).json({ error: 'The uploaded file content does not match its declared type' });
  }
  res.status(201).json({ file_ref: req.file.filename });
});

// GET /payments/file/:ref - protected file serving. Only admin, or the
// customer who owns the related booking, may fetch a given proof-of-payment.
router.get('/file/:ref', requireAuth, async (req, res) => {
  const ref = req.params.ref;
  if (!/^[a-f0-9-]+\.[a-z0-9]+$/i.test(ref)) {
    return res.status(400).json({ error: 'Invalid file reference' });
  }

  if (!['admin', 'superadmin'].includes(req.user.role)) {
    const { rows } = await pool.query(
      `SELECT 1 FROM bookings b JOIN customers c ON c.id = b.customer_id
       WHERE b.proof_of_payment_url = $1 AND c.id = $2`,
      [ref, req.user.linked_customer_id]
    );
    if (rows.length === 0) return res.status(403).json({ error: 'Forbidden' });
  }

  const filePath = path.join(UPLOAD_DIR, ref);
  if (!filePath.startsWith(UPLOAD_DIR)) return res.status(400).json({ error: 'Invalid path' });
  res.sendFile(filePath, (err) => {
    if (err) res.status(404).json({ error: 'File not found' });
  });
});

// GET /payments/:bookingId/refund - fetch the refund state for a booking.
router.get('/:bookingId/refund', requireAuth, async (req, res) => {
  const { rows: bookingRows } = await pool.query(
    `SELECT b.id, b.payment_status, b.deposit_paid, b.cancellation_fee_amount, b.customer_id,
            c.name AS customer_name
     FROM bookings b
     JOIN customers c ON c.id = b.customer_id
     WHERE b.id = $1`,
    [req.params.bookingId]
  );
  const booking = bookingRows[0];
  if (!booking) return res.status(404).json({ error: 'Booking not found' });

  if (req.user.role === 'customer' && booking.customer_id !== req.user.linked_customer_id) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const { rows: refundRows } = await pool.query(
    `SELECT rr.*, u.email AS processed_by_email
     FROM refund_records rr
     LEFT JOIN users u ON u.id = rr.processed_by
     WHERE rr.booking_id = $1
     ORDER BY rr.processed_at DESC, rr.id DESC`,
    [req.params.bookingId]
  );

  res.json({
    booking_id: booking.id,
    payment_status: booking.payment_status,
    deposit_paid: Number(booking.deposit_paid || 0),
    cancellation_fee_amount: Number(booking.cancellation_fee_amount || 0),
    customer_name: booking.customer_name,
    refund_records: refundRows,
  });
});

// PATCH /payments/:bookingId/refund - admin marks a rejected/cancelled booking's refund status
router.patch('/:bookingId/refund', requireAuth, requireRole('admin'), async (req, res) => {
  const { status, amount, method, reference_number, notes } = req.body;
  if (!['refund_pending', 'refunded'].includes(status)) {
    return res.status(400).json({ error: "status must be 'refund_pending' or 'refunded'" });
  }
  if (status === 'refunded') {
    if (!Number.isFinite(Number(amount)) || Number(amount) <= 0) return res.status(400).json({ error: 'A positive refund amount is required' });
    if (!['gcash', 'maya', 'bank_transfer', 'cash', 'other'].includes(method)) return res.status(400).json({ error: 'A valid refund method is required' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM bookings WHERE id = $1 FOR UPDATE`,
      [req.params.bookingId]
    );
    const booking = rows[0];
    if (!booking) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Booking not found' });
    }
    if (!['cancelled', 'rejected'].includes(booking.status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Only cancelled or rejected bookings can be refunded' });
    }
    if (status === 'refund_pending' && !['paid', 'refund_pending'].includes(booking.payment_status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'A refund can only be started for a paid booking' });
    }
    if (status === 'refunded' && booking.payment_status !== 'refund_pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'The booking must be marked refund pending before completion' });
    }
    if (status === 'refunded') {
      const { rows: refundRows } = await client.query(
        'SELECT COALESCE(SUM(amount), 0) AS refunded_amount FROM refund_records WHERE booking_id = $1',
        [booking.id]
      );
      const paidAmount = Number(booking.deposit_paid || 0);
      const cancellationFee = Number(booking.cancellation_fee_amount || 0);
      const alreadyRefunded = Number(refundRows[0].refunded_amount || 0);
      const maximumRefund = Math.max(0, paidAmount - cancellationFee - alreadyRefunded);
      if (Number(amount) > maximumRefund + 0.005) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `Refund exceeds the remaining refundable amount of ${maximumRefund.toFixed(2)}` });
      }
      await client.query('UPDATE bookings SET payment_status = $1 WHERE id = $2', [status, booking.id]);
      await client.query(
        `INSERT INTO refund_records (booking_id, amount, method, reference_number, notes, processed_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [booking.id, Number(amount), method, reference_number || null, notes || null, req.user.sub]
      );
    } else {
      await client.query('UPDATE bookings SET payment_status = $1 WHERE id = $2', [status, booking.id]);
    }
    await client.query(
      `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
       VALUES ($1, $2, 'bookings', $3, $4)`,
      [req.user.sub, status === 'refunded' ? 'completed_refund' : 'started_refund', booking.id,
        JSON.stringify({ amount: status === 'refunded' ? Number(amount) : null, method: method || null, reference_number: reference_number || null })]
    );
    await client.query('COMMIT');
    res.json({ ...booking, payment_status: status });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Refund update failed' });
  } finally {
    client.release();
  }
});

module.exports = router;
