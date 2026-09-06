// Directory: middleware/rateLimit.js
//
// Rate limiting for public-facing routes (booking creation, review
// submission, quotation preview) to block abuse/spam without needing an
// external service. Uses express-rate-limit.
//
// Install first:  npm install express-rate-limit
//
// Usage in a route file:
//   const { publicApiLimiter, bookingCreationLimiter } = require('../middleware/rateLimit');
//   router.post('/bookings', bookingCreationLimiter, requireAuth, async (req, res) => { ... });
//   router.post('/quotation/preview', publicApiLimiter, async (req, res) => { ... });

const rateLimit = require('express-rate-limit');

// General public API limiter — generous, just stops obvious abuse/scraping.
const publicApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests — please slow down and try again shortly.' },
});

// Tighter limiter specifically for booking creation and review submission —
// these are the two actions that can actually cost you money or reputation
// if spammed (fake bookings tying up inventory, fake reviews).
const bookingCreationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many booking attempts from this connection. Please try again later or contact us directly.' },
});

// "Forgot password" request limiter — this endpoint sends an email/SMS per
// call and (deliberately) always returns 200 regardless of whether the
// email exists, so the usual failed-login lockout in routes/auth.js can't
// catch abuse here. Keyed on IP; generous enough for a real user who
// mistypes or re-sends, tight enough to stop it being used to spam an
// inbox or hammer the mail provider.
const passwordResetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many password reset requests. Please try again later.' },
});

// Same reasoning as passwordResetLimiter: this endpoint also emails on
// every call and always returns a generic response, so it needs its own
// throttle rather than relying on login's failed-attempt lockout.
const emailVerificationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many verification emails requested. Please try again later.' },
});

module.exports = { publicApiLimiter, bookingCreationLimiter, passwordResetLimiter, emailVerificationLimiter };