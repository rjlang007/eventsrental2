// Example dashboard routes - merge into your real route mounting in server.js.

const express = require('express');
const router = express.Router();
const { requireAuth, requireRole, requireSelfOrAdmin, numericParamGuard } = require('../middleware/auth');
const { getAdminDashboard, getOwnerDashboard, getStaffDashboard } = require('../services/dashboard');

router.param('ownerId', numericParamGuard('ownerId'));
router.param('staffId', numericParamGuard('staffId'));

// GET /dashboard/admin
router.get('/dashboard/admin', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    res.json(await getAdminDashboard());
  } catch (err) {
    console.error('Admin dashboard failed:', err);
    res.status(500).json({ error: 'Failed to load dashboard' });
  }
});

// GET /dashboard/owner/:ownerId - owner sees only their own data, admin can view any
router.get('/dashboard/owner/:ownerId', requireAuth, requireSelfOrAdmin('ownerId'), async (req, res) => {
  try {
    res.json(await getOwnerDashboard(parseInt(req.params.ownerId, 10)));
  } catch (err) {
    console.error('Owner dashboard failed:', err);
    res.status(500).json({ error: 'Failed to load dashboard' });
  }
});

// GET /dashboard/staff/:staffId - staff sees only their own jobs, admin can view any
router.get('/dashboard/staff/:staffId', requireAuth, requireSelfOrAdmin('staffId'), async (req, res) => {
  try {
    res.json(await getStaffDashboard(parseInt(req.params.staffId, 10)));
  } catch (err) {
    console.error('Staff dashboard failed:', err);
    res.status(500).json({ error: 'Failed to load dashboard' });
  }
});

module.exports = router;