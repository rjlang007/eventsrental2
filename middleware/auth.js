// Section 6: "Role-based access control enforced server-side on every API
// endpoint — a delivery staff account must get a 403 if it hits an
// admin-only endpoint directly, not just have the button hidden."
const { verifyAccessToken } = require('../utils/auth');

// Verifies the JWT and attaches the user claims to req.user.
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header' });
  }

  try {
    req.user = verifyAccessToken(token);
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// Restricts an endpoint to specific roles. Usage: requireRole('admin')
// or requireRole('admin', 'owner').
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Not authenticated' });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden — insufficient role' });
    }
    next();
  };
}

// For "own data only" endpoints (e.g. an Owner viewing their own earnings,
// Delivery Staff viewing their own jobs). Compares the resource's owner/staff
// id against the token's linked id, unless the caller is admin (who sees all).
function requireSelfOrAdmin(linkedIdParam) {
  return (req, res, next) => {
    if (req.user.role === 'admin') return next();

    const resourceId = parseInt(req.params[linkedIdParam], 10);
    const linkedField =
      req.user.role === 'owner'
        ? 'linked_owner_id'
        : req.user.role === 'delivery_staff'
        ? 'linked_staff_id'
        : 'linked_customer_id';

    if (req.user[linkedField] !== resourceId) {
      return res.status(403).json({ error: 'Forbidden — not your data' });
    }
    next();
  };
}

// Guards a numeric route param (e.g. :id, :bookingId) so a malformed value
// (like 'abc') is rejected with a clean 400 before it ever reaches a query —
// otherwise it falls through to Postgres as an invalid integer literal and
// surfaces as a bare 500. Use as: router.param('id', numericParamGuard('id')).
// Only apply this to params that are meant to be numeric — e.g. NOT to
// voucher codes or file refs, which are legitimately non-numeric strings.
function numericParamGuard(label) {
  return (req, res, next, value) => {
    if (!/^\d+$/.test(value)) {
      return res.status(400).json({ error: `${label} must be a positive integer` });
    }
    next();
  };
}

module.exports = { requireAuth, requireRole, requireSelfOrAdmin, numericParamGuard };
