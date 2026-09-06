const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole, requireSelfOrAdmin, numericParamGuard } = require('../middleware/auth');

router.param('id', numericParamGuard('Customer id'));

// GET /customers — admin only: list + search (Section M "Customers" screen)
// LEFT JOINed to users so the list can show verification status without a
// second round-trip per row — a customer's own row is authoritative for
// name/username/etc, but "is their email verified" lives on their login
// account (users.email_verified_at), not on the customers table itself.
router.get('/', requireAuth, requireRole('admin'), async (req, res) => {
  const { risk_flag } = req.query;
  const params = [];
  const clauses = ['c.deleted_at IS NULL'];
  if (risk_flag) {
    params.push(risk_flag);
    clauses.push(`c.risk_flag = $${params.length}`);
  }
  const where = `WHERE ${clauses.join(' AND ')}`;
  const { rows } = await pool.query(
    `SELECT c.*, (u.email_verified_at IS NOT NULL) AS email_verified
     FROM customers c
     LEFT JOIN users u ON u.linked_customer_id = c.id AND u.deleted_at IS NULL
     ${where} ORDER BY c.id DESC`,
    params
  );
  res.json(rows);
});

// GET /customers/:id — admin sees full profile incl. internal notes; the
// customer themself sees their own profile minus internal_notes/risk_flag
// (Section D: risk flags/notes are "never shown to the customer").
router.get('/:id', requireAuth, requireSelfOrAdmin('id'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.*, (u.email_verified_at IS NOT NULL) AS email_verified
     FROM customers c
     LEFT JOIN users u ON u.linked_customer_id = c.id AND u.deleted_at IS NULL
     WHERE c.id = $1 AND c.deleted_at IS NULL`,
    [req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Customer not found' });

  const customer = rows[0];
  if (req.user.role !== 'admin') {
    delete customer.internal_notes;
    delete customer.risk_flag;
  }
  res.json(customer);
});

// PATCH /customers/:id — self can update contact info/address; admin can update anything
// including risk_flag + internal_notes (Section D).
router.patch('/:id', requireAuth, requireSelfOrAdmin('id'), async (req, res) => {
  const { name, username, contact_number, email, address, latitude, longitude } = req.body;
  const isAdmin = req.user.role === 'admin';
  const { risk_flag, internal_notes } = isAdmin ? req.body : {};

  // Empty string means "clear the username", not "leave unchanged" — so
  // someone can remove a username once set. COALESCE alone can't tell
  // those apart (both would otherwise fall through to the existing
  // value), so an explicit '' is normalized to NULL before the query.
  const usernameValue = username === '' ? null : username;

  if (usernameValue) {
    const clash = await pool.query(
      'SELECT id FROM customers WHERE LOWER(username) = LOWER($1) AND id != $2',
      [usernameValue, req.params.id]
    );
    if (clash.rows[0]) return res.status(409).json({ error: 'That username is already taken' });
  }

  const { rows } = await pool.query(
    `UPDATE customers SET
       name = COALESCE($1, name),
       username = CASE WHEN $2::text IS NOT NULL THEN NULLIF($2, '') ELSE username END,
       contact_number = COALESCE($3, contact_number),
       email = COALESCE($4, email),
       address = COALESCE($5, address),
       latitude = COALESCE($6, latitude),
       longitude = COALESCE($7, longitude),
       risk_flag = COALESCE($8, risk_flag),
       internal_notes = COALESCE($9, internal_notes)
     WHERE id = $10 RETURNING *`,
    [name, username, contact_number, email, address, latitude, longitude, risk_flag, internal_notes, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Customer not found' });

  if (isAdmin && (risk_flag || internal_notes)) {
    await pool.query(
      `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
       VALUES ($1, 'updated_customer_flag', 'customers', $2, $3)`,
      [req.user.sub, req.params.id, JSON.stringify({ risk_flag, internal_notes })]
    );
  }

  const customer = rows[0];
  if (!isAdmin) {
    delete customer.internal_notes;
    delete customer.risk_flag;
  }
  res.json(customer);
});

// DELETE /customers/:id — a customer's request to delete their data
// (Philippine Data Privacy Act, RA 10173 — Section 6: "Support a customer's
// request to delete their data.") The customer themself or an admin can
// trigger this. It's a soft delete (schema already carries deleted_at for
// exactly this reason, per Section 6: "Soft-deletes preferred over hard
// deletes... so history/audit isn't lost") — booking and earnings records
// tied to this customer are kept intact for financial/audit history, but:
//   - the customer row itself stops appearing in GET / and GET /:id
//   - the linked login account is soft-deleted too, so they can no longer
//     log in (auth.js's login query already filters WHERE deleted_at IS NULL)
//   - the action is written to audit_log so there's a record of who
//     requested/actioned the deletion and when
router.delete('/:id', requireAuth, requireSelfOrAdmin('id'), async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE customers SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
    [req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Customer not found' });

  await pool.query(
    `UPDATE users SET deleted_at = now() WHERE linked_customer_id = $1 AND deleted_at IS NULL`,
    [req.params.id]
  );

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'customer_data_deletion', 'customers', $2, $3)`,
    [
      req.user.sub,
      req.params.id,
      req.user.role === 'admin' ? 'Deleted by admin' : 'Self-requested deletion',
    ]
  );

  res.json({ deleted: true });
});

module.exports = router;
