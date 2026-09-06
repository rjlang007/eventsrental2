// Directory: routes/dashboard.js
//
// Mounted flat at app.use('/', dashboardRoutes) in server.js (paths below
// already include the /dashboard prefix). Was previously shipped as
// routes/dashboard.example.js and never wired into server.js, so the
// admin/owner/staff "one screen that sums everything up" views described
// in the README module map did not actually exist. Fixed here.

const express = require('express');
const router = express.Router();
const { requireAuth, requireRole, requireSelfOrAdmin, numericParamGuard } = require('../middleware/auth');
const { getAdminDashboard, getOwnerDashboard, getStaffDashboard } = require('../services/dashboard');

router.param('ownerId', numericParamGuard('ownerId'));
router.param('staffId', numericParamGuard('staffId'));

// GET /dashboard/admin — today's bookings, pending approvals, revenue
// snapshot, low-stock alerts, etc. in one call instead of many.
router.get('/dashboard/admin', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    res.json(await getAdminDashboard());
  } catch (err) {
    console.error('Admin dashboard failed:', err);
    res.status(500).json({ error: 'Failed to load dashboard' });
  }
});

// GET /dashboard/owner/:ownerId — owner sees only their own earnings data,
// admin can view any owner's.
router.get('/dashboard/owner/:ownerId', requireAuth, requireSelfOrAdmin('ownerId'), async (req, res) => {
  try {
    res.json(await getOwnerDashboard(parseInt(req.params.ownerId, 10)));
  } catch (err) {
    console.error('Owner dashboard failed:', err);
    res.status(500).json({ error: 'Failed to load dashboard' });
  }
});

// GET /dashboard/staff/:staffId — staff sees only their own jobs/payouts,
// admin can view any staff member's.
router.get('/dashboard/staff/:staffId', requireAuth, requireSelfOrAdmin('staffId'), async (req, res) => {
  try {
    res.json(await getStaffDashboard(parseInt(req.params.staffId, 10)));
  } catch (err) {
    console.error('Staff dashboard failed:', err);
    res.status(500).json({ error: 'Failed to load dashboard' });
  }
});

module.exports = router;
