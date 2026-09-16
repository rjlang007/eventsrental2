// Directory: routes/health.example.js
// Merge into server.js or your routes mounting - this one's small enough
// to just copy the route handler directly into server.js if you prefer.
//
// GET /health - for uptime monitoring (UptimeRobot, a cron ping, etc.) if
// you deploy this publicly. Checks the actual DB connection, not just that
// the Node process is alive - a "server up but DB down" state is the one
// that matters most to catch quickly.

const express = require('express');
const router = express.Router();
const pool = require('../db/pool');

router.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', database: 'connected', timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(503).json({ status: 'error', database: 'disconnected', error: err.message });
  }
});

module.exports = router;