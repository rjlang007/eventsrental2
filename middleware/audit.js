// System-wide audit logging. Mounted once, near the top of server.js,
// before routes are mounted. Logs EVERY API request — successful or
// failed, authenticated or anonymous (e.g. a failed login attempt) — to
// the audit_log table, without requiring each route to remember to log
// itself. Route-level audit_log inserts (approvals, rejections, etc.)
// still exist for their extra business context; this middleware is the
// safety net that guarantees nothing falls through the cracks.
//
// Skips static assets, health checks, and the noisy socket.io polling
// endpoint so audit_log doesn't fill up with irrelevant rows.

const SKIP_PREFIXES = ['/socket.io', '/health', '/admin.css', '/admin.js', '/favicon.ico'];
const SKIP_EXTENSIONS = ['.css', '.js', '.png', '.jpg', '.jpeg', '.svg', '.ico', '.map', '.woff', '.woff2'];

function shouldSkip(path) {
  if (SKIP_PREFIXES.some((p) => path.startsWith(p))) return true;
  if (SKIP_EXTENSIONS.some((ext) => path.endsWith(ext))) return true;
  return false;
}

function auditMiddleware(pool) {
  return function (req, res, next) {
    const path = req.originalUrl.split('?')[0];
    if (shouldSkip(path)) return next();

    const startedAt = Date.now();
    req.requestId = req.headers['x-request-id'] || `req_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;

    res.on('finish', () => {
      const statusCode = res.statusCode;
      const outcome = statusCode < 400 ? 'success' : 'failure';
      const userId = req.user ? req.user.sub : null;

      // Never let logging break the app — fire and forget, catch quietly.
      pool
        .query(
          `INSERT INTO audit_log (user_id, action, target_table, target_id, details, created_at)
           VALUES ($1, $2, NULL, NULL, $3, now())`,
          [
            userId,
            `${req.method} ${path}`,
            JSON.stringify({
              outcome,
              status_code: statusCode,
              duration_ms: Date.now() - startedAt,
              role: req.user ? req.user.role : null,
              request_id: req.requestId,
              query: Object.keys(req.query || {}).length ? req.query : undefined,
            }),
          ]
        )
        .catch((err) => console.error('[audit log write failed]', err.message));
    });

    res.setHeader('x-request-id', req.requestId);
    next();
  };
}

module.exports = { auditMiddleware, shouldSkip };
