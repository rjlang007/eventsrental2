const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const pool = require('../db/pool');
const { requireAuth, requireRole, numericParamGuard } = require('../middleware/auth');
const { PAYMENT_ELIGIBLE_STATUSES } = require('../utils/bookingStatus');

// Only :bookingId is numeric — :ref (proof-of-payment file reference) is a
// generated filename token and must NOT be guarded as an integer.
router.param('bookingId', numericParamGuard('Booking id'));

// Section 6: "File uploads (payment proofs, item-condition photos) validated
// for type/size, stored outside the public web root, served only to
// authorized roles." uploads/ is NOT served statically by Express (see
// server.js) — files only leave the server through the protected GET below.
const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const MAX_SIZE = 8 * 1024 * 1024; // 8MB

const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).slice(0, 10);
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

// POST /payments/proof — customer uploads a payment proof image/PDF for a booking.
// Returns an internal file reference (not a public URL) to store on the booking.
//
// Section D: payment is only ever accepted once admin has reviewed and
// confirmed the booking — never while it's still 'inquiry'/'pending_review'
// (that's what "reviewed and confirmed" means) and never once it's been
// 'rejected'/'cancelled'. booking_id is required here specifically so we
// can look that status up before accepting the file; PAYMENT_ELIGIBLE_STATUSES
// is the single source of truth for the gate, shared with PATCH
// /bookings/:id/payment in routes/bookings.js. Also confirms total_due has
// actually been finalized (set by PATCH /bookings/:id/review's approve
// step, Phase 4) before accepting a proof — a booking should never be
// 'confirmed' without a total to pay against, but this is a defensive,
// independent check rather than trusting that invariant blindly.
router.post('/proof', requireAuth, requireRole('customer', 'admin'), upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'file is required' });

  // Clean up the just-uploaded file on any rejection below — multer has
  // already written it to disk by this point, and we don't want orphaned
  // uploads piling up in uploads/ for requests we're refusing.
  const cleanupUploadedFile = () => fs.unlink(req.file.path, () => {});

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

// POST /payments/condition-photo — before/after condition photos for damage_reports
router.post('/condition-photo', requireAuth, requireRole('admin', 'delivery_staff'), upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'file is required' });
  res.status(201).json({ file_ref: req.file.filename });
});

// GET /payments/file/:ref — protected file serving. Only admin, or the
// customer who owns the related booking, may fetch a given proof-of-payment.
router.get('/file/:ref', requireAuth, async (req, res) => {
  const ref = req.params.ref;
  if (!/^[a-f0-9-]+\.[a-z0-9]+$/i.test(ref)) {
    return res.status(400).json({ error: 'Invalid file reference' });
  }

  if (req.user.role !== 'admin') {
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

// PATCH /payments/:bookingId/refund — admin marks a rejected/cancelled booking's refund status
router.patch('/:bookingId/refund', requireAuth, requireRole('admin'), async (req, res) => {
  const { status } = req.body; // 'refund_pending' | 'refunded'
  if (!['refund_pending', 'refunded'].includes(status)) {
    return res.status(400).json({ error: "status must be 'refund_pending' or 'refunded'" });
  }
  const { rows } = await pool.query(
    `UPDATE bookings SET payment_status = $1 WHERE id = $2 RETURNING *`,
    [status, req.params.bookingId]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Booking not found' });
  res.json(rows[0]);
});

module.exports = router;
