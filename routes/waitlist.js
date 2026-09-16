// Waitlist ("notify me if this frees up") - Medium-effort feature #1.
//
// A customer who wants more of an item_type than is currently available for
// a given event_date can join a waitlist instead of just being turned away
// at checkout. services/waitlist-notifier.js polls pending entries on a
// schedule and, the moment enough stock frees up for that item/date,
// notifies the customer (in-app + email/SMS) and marks the entry
// 'notified'. Joining does NOT reserve anything - it's just a heads-up
// list; the customer still has to come back and actually book.

const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole, numericParamGuard } = require('../middleware/auth');
const { getRemainingQuantity } = require('../services/availability');

router.param('id', numericParamGuard('Waitlist entry id'));

// POST /waitlist - customer joins the waitlist for an item/date/quantity.
router.post('/', requireAuth, requireRole('customer'), async (req, res) => {
  const { item_type_id, event_date, quantity } = req.body;
  const customer_id = req.user.linked_customer_id;

  if (!customer_id) return res.status(400).json({ error: 'No customer profile linked to this account' });
  if (!item_type_id || !event_date || !quantity || Number(quantity) <= 0) {
    return res.status(400).json({ error: 'item_type_id, event_date, and a positive quantity are required' });
  }
  if (new Date(event_date) < new Date(new Date().toDateString())) {
    return res.status(400).json({ error: 'event_date cannot be in the past' });
  }

  const { rows: itemRows } = await pool.query('SELECT id, name FROM item_types WHERE id = $1', [item_type_id]);
  if (!itemRows[0]) return res.status(404).json({ error: 'Item type not found' });

  // Not a hard block - a customer might still want the heads-up even if
  // stock technically covers them right now (e.g. they're not ready to
  // commit yet) - just a friendly note back on the response.
  const currentlyAvailable = await getRemainingQuantity(item_type_id, event_date, 1);

  const { rows } = await pool.query(
    `INSERT INTO waitlist_entries (customer_id, item_type_id, event_date, quantity)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [customer_id, item_type_id, event_date, quantity]
  );

  res.status(201).json({
    ...rows[0],
    item_type_name: itemRows[0].name,
    currently_available: currentlyAvailable,
    note: currentlyAvailable >= Number(quantity)
      ? 'Looks like enough is actually available right now - you can book normally, or stay on the list in case that changes.'
      : undefined,
  });
});

// GET /waitlist - customers see their own entries; admins see everyone's
// (optionally filtered by ?status=pending|notified|cancelled).
router.get('/', requireAuth, requireRole('customer', 'admin'), async (req, res) => {
  const { status } = req.query;
  const params = [];
  const conditions = [];

  if (req.user.role === 'customer') {
    params.push(req.user.linked_customer_id);
    conditions.push(`w.customer_id = $${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`w.status = $${params.length}`);
  }

  const { rows } = await pool.query(
    `SELECT w.*, it.name AS item_type_name, c.name AS customer_name, c.contact_number AS customer_contact_number
     FROM waitlist_entries w
     JOIN item_types it ON it.id = w.item_type_id
     JOIN customers c ON c.id = w.customer_id
     ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''}
     ORDER BY w.event_date ASC, w.created_at ASC`,
    params
  );
  res.json(rows);
});

// DELETE /waitlist/:id - the customer who joined can leave the list;
// admin can remove any entry (e.g. cleaning up stale ones).
router.delete('/:id', requireAuth, requireRole('customer', 'admin'), async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM waitlist_entries WHERE id = $1', [req.params.id]);
  const entry = rows[0];
  if (!entry) return res.status(404).json({ error: 'Waitlist entry not found' });
  if (req.user.role === 'customer' && entry.customer_id !== req.user.linked_customer_id) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  await pool.query(`UPDATE waitlist_entries SET status = 'cancelled' WHERE id = $1`, [req.params.id]);
  res.status(204).end();
});

module.exports = router;
