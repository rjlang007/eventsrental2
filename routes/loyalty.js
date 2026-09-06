const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole, requireSelfOrAdmin, numericParamGuard } = require('../middleware/auth');
const { generateVoucherCode } = require('../services/loyalty');
const { broadcast } = require('../services/notify');
// middleware/rateLimit.js's own header comment names review submission as
// one of the two actions bookingCreationLimiter is meant to guard (fake
// reviews, same as fake bookings) — it just was never actually applied here.
const { bookingCreationLimiter } = require('../middleware/rateLimit');

// Only :customerId is numeric here — :code (voucher redemption) is a
// legitimate alphanumeric string and must NOT be guarded as an integer.
router.param('customerId', numericParamGuard('Customer id'));
router.param('reviewId', numericParamGuard('Review id'));

// ---------- Vouchers ----------

// GET /loyalty/vouchers/:customerId — own vouchers, or admin
router.get('/vouchers/:customerId', requireAuth, requireSelfOrAdmin('customerId'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT * FROM vouchers WHERE customer_id = $1 ORDER BY expires_at DESC`,
    [req.params.customerId]
  );
  res.json(rows);
});

// POST /loyalty/vouchers/:code/redeem — mark a voucher used (called by admin at booking time)
router.patch('/vouchers/:code/redeem', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE vouchers SET is_used = TRUE
     WHERE code = $1 AND is_used = FALSE AND expires_at >= CURRENT_DATE RETURNING *`,
    [req.params.code]
  );
  if (!rows[0]) return res.status(409).json({ error: 'Voucher invalid, expired, or already used' });
  res.json(rows[0]);
});

// ---------- Referrals ----------

// POST /loyalty/referrals — record a referral; issues a reward voucher to the referrer
router.post('/referrals', requireAuth, requireRole('admin', 'customer'), async (req, res) => {
  const { referrer_customer_id, referred_customer_id } = req.body;
  if (!referrer_customer_id || !referred_customer_id) {
    return res.status(400).json({ error: 'referrer_customer_id and referred_customer_id are required' });
  }
  if (referrer_customer_id === referred_customer_id) {
    return res.status(400).json({ error: 'A customer cannot refer themself' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 90);

    const voucherResult = await client.query(
      `INSERT INTO vouchers (customer_id, code, discount_percent, expires_at)
       VALUES ($1, $2, 10, $3) RETURNING *`,
      [referrer_customer_id, generateVoucherCode(), expiresAt.toISOString().slice(0, 10)]
    );

    const referralResult = await client.query(
      `INSERT INTO referrals (referrer_customer_id, referred_customer_id, reward_voucher_id)
       VALUES ($1, $2, $3) RETURNING *`,
      [referrer_customer_id, referred_customer_id, voucherResult.rows[0].id]
    );

    await client.query('COMMIT');
    res.status(201).json({ referral: referralResult.rows[0], voucher: voucherResult.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Could not record referral' });
  } finally {
    client.release();
  }
});

// ---------- Reviews ----------

// POST /loyalty/reviews — customer reviews a completed booking
router.post('/reviews', bookingCreationLimiter, requireAuth, requireRole('customer'), async (req, res) => {
  const { booking_id, rating, comment } = req.body;
  if (!booking_id || !rating) return res.status(400).json({ error: 'booking_id and rating are required' });

  const { rows: bookingRows } = await pool.query(
    `SELECT * FROM bookings WHERE id = $1 AND customer_id = $2 AND status = 'completed'`,
    [booking_id, req.user.linked_customer_id]
  );
  if (!bookingRows[0]) {
    return res.status(403).json({ error: 'You can only review your own completed bookings' });
  }

  const { rows } = await pool.query(
    `INSERT INTO reviews (booking_id, customer_id, rating, comment) VALUES ($1, $2, $3, $4) RETURNING *`,
    [booking_id, req.user.linked_customer_id, rating, comment || null]
  );

  const io = req.app.get('io');
  broadcast(io, 'admin_room', 'new_review', { review_id: rows[0].id, booking_id });

  res.status(201).json(rows[0]);
});

// GET /loyalty/reviews — public, for the landing page. Only ever shows
// reviews admin hasn't unpublished (see PATCH /reviews/:reviewId below).
router.get('/reviews', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.rating, r.comment, r.admin_response, r.created_at, c.name AS customer_name
     FROM reviews r JOIN customers c ON c.id = r.customer_id
     WHERE r.is_published = TRUE
     ORDER BY r.created_at DESC LIMIT 50`
  );
  res.json(rows);
});

// GET /loyalty/reviews/admin — admin moderation queue: every review,
// published or not, with the booking/customer context attached.
router.get('/reviews/admin', requireAuth, requireRole('admin', 'owner'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.*, c.name AS customer_name, b.event_date
     FROM reviews r
     JOIN customers c ON c.id = r.customer_id
     JOIN bookings b ON b.id = r.booking_id
     ORDER BY r.created_at DESC`
  );
  res.json(rows);
});

// PATCH /loyalty/reviews/:reviewId — admin moderates: publish/unpublish
// and/or post a public reply.
router.patch('/reviews/:reviewId', requireAuth, requireRole('admin', 'owner'), async (req, res) => {
  const { is_published, admin_response } = req.body;
  const { rows } = await pool.query(
    `UPDATE reviews SET
       is_published = COALESCE($1, is_published),
       admin_response = COALESCE($2, admin_response),
       moderated_by = $3, moderated_at = now()
     WHERE id = $4 RETURNING *`,
    [is_published === undefined ? null : !!is_published, admin_response === undefined ? null : admin_response,
     req.user.sub, req.params.reviewId]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Review not found' });
  res.json(rows[0]);
});

module.exports = router;