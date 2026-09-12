const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole } = require('../middleware/auth');

router.use(requireAuth, requireRole('admin', 'superadmin'));

router.get('/', async (req, res) => {
  const { limit = 100, offset = 0, action, target_table, user_id } = req.query;
  const params = [];
  const clauses = [];

  if (action) {
    params.push(`%${String(action)}%`);
    clauses.push(`al.action ILIKE $${params.length}`);
  }
  if (target_table) {
    params.push(`%${String(target_table)}%`);
    clauses.push(`al.target_table ILIKE $${params.length}`);
  }
  if (user_id) {
    params.push(Number(user_id));
    clauses.push(`al.user_id = $${params.length}`);
  }

  const limitNum = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const offsetNum = Math.max(Number(offset) || 0, 0);

  const { rows } = await pool.query(
    `SELECT al.id, al.user_id, u.email AS user_email, al.action, al.target_table, al.target_id,
            al.details, al.created_at
     FROM audit_log al
     LEFT JOIN users u ON u.id = al.user_id
     ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
     ORDER BY al.created_at DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limitNum, offsetNum]
  );

  const totalRes = await pool.query(
    `SELECT COUNT(*)::int AS total
     FROM audit_log al
     ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}`,
    params
  );

  res.json({ items: rows, total: totalRes.rows[0].total, limit: limitNum, offset: offsetNum });
});

router.get('/summary', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT action, COUNT(*) AS events
     FROM audit_log
     GROUP BY action
     ORDER BY events DESC, action ASC
     LIMIT 20`
  );
  res.json(rows);
});

module.exports = router;
