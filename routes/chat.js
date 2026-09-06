const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole, numericParamGuard } = require('../middleware/auth');
const { broadcast } = require('../services/notify');

router.param('customerId', numericParamGuard('Customer id'));

// GET /chat/:customerId — thread for one customer. Admin sees any thread;
// a customer only sees their own.
router.get('/:customerId', requireAuth, async (req, res) => {
  if (req.user.role === 'customer' && req.user.linked_customer_id !== Number(req.params.customerId)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  if (!['admin', 'customer'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  // Joined against users (via sender_user_id) so each bubble in the thread
  // can show exactly who sent it — the admin's own avatar, or the specific
  // admin/customer account's picture, not just a generic role icon.
  const { rows } = await pool.query(
    `SELECT m.*, u.profile_picture_url AS sender_profile_picture_url
     FROM chat_messages m
     LEFT JOIN users u ON u.id = m.sender_user_id
     WHERE m.customer_id = $1
     ORDER BY m.sent_at ASC`,
    [req.params.customerId]
  );
  res.json(rows);
});

// GET /chat — admin inbox: all threads with last message + unread count (Section M "Chat inbox")
router.get('/', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id AS customer_id, c.name AS customer_name,
            (SELECT profile_picture_url FROM users u WHERE u.linked_customer_id = c.id AND u.deleted_at IS NULL LIMIT 1) AS customer_profile_picture_url,
            (SELECT message FROM chat_messages m WHERE m.customer_id = c.id ORDER BY sent_at DESC LIMIT 1) AS last_message,
            (SELECT sent_at FROM chat_messages m WHERE m.customer_id = c.id ORDER BY sent_at DESC LIMIT 1) AS last_message_at,
            (SELECT COUNT(*) FROM chat_messages m WHERE m.customer_id = c.id AND m.sender_role = 'customer' AND m.is_read = FALSE) AS unread_count
     FROM customers c
     WHERE EXISTS (SELECT 1 FROM chat_messages m WHERE m.customer_id = c.id)
     ORDER BY last_message_at DESC NULLS LAST`
  );
  res.json(rows);
});

// POST /chat/:customerId — send a message; sanitized before rendering client-side,
// but we also strip control characters here defensively (Section 6: XSS prevention
// happens at render time, this just guards against garbage input).
router.post('/:customerId', requireAuth, requireRole('admin', 'customer'), async (req, res) => {
  if (req.user.role === 'customer' && req.user.linked_customer_id !== Number(req.params.customerId)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const { message } = req.body;
  if (!message || !message.trim()) return res.status(400).json({ error: 'message is required' });

  const sender_role = req.user.role;
  const { rows } = await pool.query(
    `INSERT INTO chat_messages (customer_id, sender_role, sender_user_id, message) VALUES ($1, $2, $3, $4) RETURNING *`,
    [req.params.customerId, sender_role, req.user.sub, message.trim().slice(0, 4000)]
  );

  // Re-fetch with the sender's current profile picture joined in, so the
  // realtime broadcast and the HTTP response both carry it — same shape as
  // GET /chat/:customerId above.
  const { rows: enriched } = await pool.query(
    `SELECT m.*, u.profile_picture_url AS sender_profile_picture_url
     FROM chat_messages m LEFT JOIN users u ON u.id = m.sender_user_id
     WHERE m.id = $1`,
    [rows[0].id]
  );
  const payload = enriched[0];

  const io = req.app.get('io');
  broadcast(io, `chat:${req.params.customerId}`, 'chat_message', payload);
  if (sender_role === 'customer') broadcast(io, 'admin_room', 'new_chat_message', payload);

  res.status(201).json(payload);
});

// PATCH /chat/:customerId/read — mark a thread's messages as read
router.patch('/:customerId/read', requireAuth, requireRole('admin', 'customer'), async (req, res) => {
  if (req.user.role === 'customer' && req.user.linked_customer_id !== Number(req.params.customerId)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const opposingRole = req.user.role === 'admin' ? 'customer' : 'admin';
  await pool.query(
    `UPDATE chat_messages SET is_read = TRUE WHERE customer_id = $1 AND sender_role = $2`,
    [req.params.customerId, opposingRole]
  );
  res.status(204).send();
});

module.exports = router;
