require('dotenv').config();
const http = require('http');
const path = require('path');
const express = require('express');
// Patches Express's router so that a thrown/rejected error inside an
// async route handler is forwarded to the error-handling middleware below
// instead of becoming an unhandled promise rejection. Without this, ANY
// route that throws (a bad query, a missing column, a null-pointer bug)
// takes down the ENTIRE server process for EVERY user — not just returns
// a 500 to the one request that hit the bug. Must be required after
// 'express' and before any router files below are required, since it
// works by monkey-patching express.Router.prototype.
require('express-async-errors');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const { initWebsocket } = require('./websocket');

const authRoutes = require('./routes/auth');
const ownerRoutes = require('./routes/owners');
const inventoryRoutes = require('./routes/inventory');
const customerRoutes = require('./routes/customers');
const bookingRoutes = require('./routes/bookings');
const staffRoutes = require('./routes/staff');
const chatRoutes = require('./routes/chat');
const paymentRoutes = require('./routes/payments');
const loyaltyRoutes = require('./routes/loyalty');
const settingsRoutes = require('./routes/settings');
const damageRoutes = require('./routes/damage');
const changeRequestRoutes = require('./routes/change-requests');
const reportRoutes = require('./routes/reports');
const auditRoutes = require('./routes/audit');
// Previously shipped as unmounted *.example.js files — never actually
// wired into the app, so /quotation, /dashboard, and /availability had
// no live endpoints despite being documented in the README. Fixed here.
const quotationRoutes = require('./routes/quotation');
const dashboardRoutes = require('./routes/dashboard');
const availabilityRoutes = require('./routes/availability');
const waitlistRoutes = require('./routes/waitlist');
// New: event-day weather forecast + advisory (outdoor setups).
const weatherRoutes = require('./routes/weather');
// New: customer self-service 2D event layout designer (save/load floor plans).
const layoutRoutes = require('./routes/layouts');
// New: system-wide audit logging (every request, success and failure).
const { auditMiddleware } = require('./middleware/audit');
const pool = require('./db/pool');

const app = express();
const httpServer = http.createServer(app);

// helmet()'s default CSP only allows same-origin (script-src 'self' etc.),
// which is fine everywhere except the Delivery Staff "Map" tab: Leaflet
// itself is self-hosted (public/vendor/leaflet — no external <script>),
// but map tile *images* have to come from OpenStreetMap's tile servers —
// there's no free way to self-host global map imagery. Everything else
// stays on helmet's strict defaults; this only widens img-src.
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        'img-src': ["'self'", 'data:', 'https://*.tile.openstreetmap.org'],
      },
    },
  })
);
// Section 6 hardening: CORS_ORIGIN in .env restricts which origins may call
// this API cross-origin. Leave unset in local dev (defaults to allow-all,
// since the risk is low with bearer-token auth — no cookies to steal via
// CSRF), but set it to your real customer-facing domain(s) once deployed,
// comma-separated if there's more than one (e.g. main site + admin subdomain).
const corsOrigin = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim())
  : process.env.NODE_ENV === 'production' ? false : true;
if (process.env.NODE_ENV === 'production' && !process.env.CORS_ORIGIN) {
  console.warn('CORS_ORIGIN is not configured; cross-origin requests are disabled in production.');
}
app.use(cors({ origin: corsOrigin }));
app.use(express.json());

// System-wide audit log: every API request, success or failure, logged
// automatically — placed after body parsing (needs req.body/query ready)
// and before routes are mounted so req.user (set later by requireAuth on
// protected routes) is captured by the time the response finishes.
app.use(auditMiddleware(pool));

// Section 6: "HTTPS only in production." Most hosts (Railway/Render/etc.)
// terminate TLS at a proxy in front of the app, so we trust the proxy's
// x-forwarded-proto header rather than trying to terminate TLS ourselves.
if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') return next();
    return res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
  });
}

// Section 6 hardening pass: a global ceiling on top of the login-specific
// limiter already in routes/auth.js, so no single client can hammer any
// endpoint (booking creation, file uploads, etc.) into the ground.
app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300, // generous for a small operator system; tighten once real traffic patterns are known
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests — please slow down and try again shortly.' },
  })
);

// Public landing page + customer-facing static assets (Section H).
// NOTE: uploads/ (payment proofs, condition photos) is intentionally NOT
// served here — it's outside the public web root per Section 6, and only
// reachable through the authenticated GET /payments/file/:ref route.
app.use(express.static(path.join(__dirname, 'public')));

// Checks the actual DB connection, not just that the Node process is
// alive — a "server up but DB down" state is the one that matters most
// to catch quickly with uptime monitoring (UptimeRobot, a cron ping, etc.).
app.get('/health', async (req, res) => {
  try {
    const pool = require('./db/pool');
    await pool.query('SELECT 1');
    res.json({ status: 'ok', database: 'connected', timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(503).json({ status: 'error', database: 'disconnected' });
  }
});

// Reuse the installed app icon for browsers that request the conventional
// favicon path. The source icon is a PNG, but browsers accept it here.
app.get('/favicon.ico', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'icons', 'icon-192.png'));
});

// Friendly alias for the admin console (same file as /admin.html).
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

// Friendly aliases for the Owner (Mother/Wife) and Delivery Staff portals.
// Not aliased to /owners or /staff — those path prefixes are already the
// JSON API routers below, and a bare GET there would hit an API endpoint
// instead of serving the page.
app.get('/owner', (req, res) => res.sendFile(path.join(__dirname, 'public', 'owner.html')));
app.get('/delivery', (req, res) => res.sendFile(path.join(__dirname, 'public', 'delivery.html')));

// Friendly alias for the customer-facing 2D Event Layout Designer.
app.get('/layout-designer', (req, res) => res.sendFile(path.join(__dirname, 'public', 'layout-designer.html')));

// Shared login page for Owner (Mother/Wife) and Delivery Crew accounts.
// One login form, POSTs to the same /auth/login as everything else; which
// dashboard it lands on afterward depends on the account's role. Customer
// (/) and Admin (/admin) keep their own separate login screens.
app.get('/staff-login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'staff-login.html')));

// "Forgot password" landing page — the link emailed by POST
// /auth/forgot-password points here with ?token=..., for any of the 4
// roles. Deliberately public/unauthenticated (that's the whole point of a
// password reset link) and outside the /auth JSON API router since it
// serves an HTML page, not JSON.
app.get('/reset-password', (req, res) => res.sendFile(path.join(__dirname, 'public', 'reset-password.html')));
app.get('/verify-email', (req, res) => res.sendFile(path.join(__dirname, 'public', 'verify-email.html')));
app.use('/auth', authRoutes);
app.use('/owners', ownerRoutes);
app.use('/inventory', inventoryRoutes);
app.use('/customers', customerRoutes);
app.use('/bookings', bookingRoutes);
app.use('/staff', staffRoutes);
app.use('/chat', chatRoutes);
app.use('/payments', paymentRoutes);
app.use('/loyalty', loyaltyRoutes);
app.use('/settings', settingsRoutes);
app.use('/damage-reports', damageRoutes);
app.use('/change-requests', changeRequestRoutes);
app.use('/reports', reportRoutes);
app.use('/audit', auditRoutes);
app.use('/waitlist', waitlistRoutes);
app.use('/layouts', layoutRoutes);
// These routers define their own full paths (e.g. '/quotation/preview'),
// so they're mounted at '/' rather than under a prefix.
app.use('/', quotationRoutes);
app.use('/', dashboardRoutes);
app.use('/', availabilityRoutes);
app.use('/', weatherRoutes);

// Section 6: never leak stack traces / internals to the client.
app.use((err, req, res, next) => {
  console.error(err);
  if (err.message === 'Unsupported file type') {
    return res.status(400).json({ error: err.message });
  }
  res.status(500).json({ error: 'Internal server error' });
});

const io = initWebsocket(httpServer);
app.set('io', io);

const { startReminderScheduler } = require('./services/reminders');
startReminderScheduler(io);

const { startDamageWindowScheduler } = require('./services/damage-window');
startDamageWindowScheduler(io);

const { startReviewNudgeScheduler } = require('./services/review-nudges');
startReviewNudgeScheduler();

const { startWaitlistScheduler } = require('./services/waitlist-notifier');
startWaitlistScheduler(io);

// Fail loudly (in the logs) if outgoing email is broken, instead of only
// finding out when a customer says "I never got my password reset link".
// See services/notify.js#verifySmtpConfig for why this was added.
const { verifySmtpConfig } = require('./services/notify');
verifySmtpConfig();

const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => console.log(`Rental system API + WebSocket listening on port ${PORT}`));

// Last-resort safety net for errors that happen OUTSIDE a request (e.g. a
// scheduler tick, a fire-and-forget promise with no .catch()) — these
// aren't caught by express-async-errors above, since there's no request/
// response to forward them through. Logging and staying up beats a silent
// crash that takes bookings offline until someone notices and restarts
// npm start by hand.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandled rejection — server stayed up]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaught exception — server stayed up]', err);
});