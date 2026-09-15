const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const {
  hashPassword,
  verifyPassword,
  signAccessToken,
  generateRefreshToken,
  generatePasswordResetToken,
  hashResetToken,
  generateEmailVerificationToken,
  signTwoFactorChallenge,
  verifyTwoFactorChallenge,
} = require('../utils/auth');
const { generateSecret, verifyCode, otpauthUri } = require('../utils/totp');
const { requireAuth, requireRole } = require('../middleware/auth');
const { passwordResetLimiter, emailVerificationLimiter } = require('../middleware/rateLimit');
const { sendEmail } = require('../services/notify');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { hasValidSignature } = require('../utils/fileValidation');
const { verifyCaptcha, captchaConfigured } = require('../utils/captcha');

function getAppUrl(req) {
  const configuredUrl = (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).trim().replace(/\/$/, '');
  return /^https?:\/\//i.test(configuredUrl) ? configuredUrl : `https://${configuredUrl}`;
}

// ---------- Profile picture uploads ----------
// Same pattern as routes/inventory.js item photos and routes/settings.js
// package photos: stored under public/uploads/, served statically, no
// signed-in requirement to *view* one (avatars need to render for anyone
// looking at a chat thread), but uploading/replacing your own requires auth
// (see POST /me/profile-picture below — a user can only ever set their own).
const PROFILE_PICTURE_DIR = path.join(__dirname, '..', 'public', 'uploads', 'profile-pictures');
if (!fs.existsSync(PROFILE_PICTURE_DIR)) fs.mkdirSync(PROFILE_PICTURE_DIR, { recursive: true });

const PROFILE_PICTURE_ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const PROFILE_PICTURE_MAX_SIZE = 5 * 1024 * 1024; // 5MB
const PROFILE_PICTURE_EXTENSIONS = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

const profilePictureStorage = multer.diskStorage({
  destination: PROFILE_PICTURE_DIR,
  filename: (req, file, cb) => {
    const ext = PROFILE_PICTURE_EXTENSIONS[file.mimetype];
    cb(null, `${crypto.randomUUID()}${ext}`);
  },
});

const profilePictureUpload = multer({
  storage: profilePictureStorage,
  limits: { fileSize: PROFILE_PICTURE_MAX_SIZE },
  fileFilter: (req, file, cb) => {
    if (!PROFILE_PICTURE_ALLOWED_MIME.has(file.mimetype)) {
      return cb(new Error('Photo must be JPEG, PNG, or WebP'));
    }
    cb(null, true);
  },
});

// Shared by /auth/register and /auth/resend-verification — mints a token,
// stores its hash, and emails the confirmation link. Never throws: a
// verification email failing to send shouldn't break registration (the
// account still works; see the "not a login gate" note in the migration).
async function sendVerificationEmail(req, userId, email) {
  try {
    const { token, tokenHash, expiresAt } = generateEmailVerificationToken();
    await pool.query(
      'INSERT INTO email_verification_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
      [userId, tokenHash, expiresAt]
    );
    const appUrl = getAppUrl(req);
    const verifyLink = `${appUrl}/verify-email?token=${token}`;
    await sendEmail(
      email,
      'Confirm your email — Backyard Event Rentals',
      `Welcome! Please confirm your email address by opening this link (valid for 24 hours):\n\n${verifyLink}\n\nIf you didn't create this account, you can ignore this email.`,
      `<p>Welcome! Please confirm your email address:</p><p><a href="${verifyLink}">Confirm my email</a></p><p>This link is valid for 24 hours. If you didn't create this account, you can ignore this email.</p>`
    );
  } catch (err) {
    console.error('Could not send verification email:', err);
  }
}

const failedAttempts = new Map();
const MAX_ATTEMPTS = 5;
const LOCK_MS = 15 * 60 * 1000;

function checkLock(email) {
  const entry = failedAttempts.get(email);
  if (entry && entry.lockedUntil && entry.lockedUntil > Date.now()) {
    return true;
  }
  return false;
}

function registerFailure(email) {
  const entry = failedAttempts.get(email) || { count: 0, lockedUntil: null };
  entry.count += 1;
  if (entry.count >= MAX_ATTEMPTS) {
    entry.lockedUntil = Date.now() + LOCK_MS;
    entry.count = 0;
  }
  failedAttempts.set(email, entry);
}

function clearFailures(email) {
  failedAttempts.delete(email);
}

// Looks up the display info (real name + optional self-chosen username,
// see db/migrations/018_customer_username.sql) for a customer account, so
// /auth/login and /auth/me can hand the frontend something friendlier to
// show than the raw email — without the frontend needing a second request.
// Returns null for non-customer accounts (owner/admin/delivery_staff have
// no customers row to look up).
async function getCustomerDisplayInfo(linkedCustomerId) {
  if (!Number.isInteger(linkedCustomerId)) return null;
  const { rows } = await pool.query(
    'SELECT name, username FROM customers WHERE id = $1',
    [linkedCustomerId]
  );
  return rows[0] || null;
}

async function createLoginResponse(user) {
  const accessToken = signAccessToken(user);
  const { token: refreshToken, expiresAt } = generateRefreshToken();
  await pool.query('INSERT INTO sessions (user_id, token, expires_at) VALUES ($1, $2, $3)', [user.id, refreshToken, expiresAt]);
  const customerInfo = await getCustomerDisplayInfo(user.linked_customer_id);
  return {
    accessToken,
    refreshToken,
    user: {
      id: user.id,
      role: user.role,
      email: user.email,
      linked_owner_id: user.linked_owner_id,
      linked_staff_id: user.linked_staff_id,
      linked_customer_id: user.linked_customer_id,
      email_verified: !!user.email_verified_at,
      name: customerInfo ? customerInfo.name : null,
      username: customerInfo ? customerInfo.username : null,
      profile_picture_url: user.profile_picture_url,
      two_factor_enabled: !!user.totp_enabled,
    },
  };
}

// POST /auth/login
router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'email and password are required' });
  }
  const normalizedEmail = email.trim().toLowerCase();

  if (checkLock(normalizedEmail)) {
    return res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes.' });
  }

  try {
    // Match case-insensitively: emails are stored as typed at signup, but
    // logins shouldn't fail just because a phone keyboard auto-capitalized
    // the first letter or the address was pasted in a different case.
    const { rows } = await pool.query(
      'SELECT * FROM users WHERE LOWER(email) = $1 AND deleted_at IS NULL',
      [normalizedEmail]
    );
    const user = rows[0];

    if (!user || !(await verifyPassword(password, user.password_hash))) {
      registerFailure(normalizedEmail);
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    if (user.role === 'customer' && (!Number.isInteger(user.linked_customer_id) || user.linked_customer_id < 1)) {
      return res.status(409).json({ error: 'This customer account is not linked to a customer profile. Please contact the business.' });
    }

    clearFailures(normalizedEmail);

    if (user.role === 'admin' && user.totp_enabled) {
      return res.json({ requiresTwoFactor: true, challengeToken: signTwoFactorChallenge(user) });
    }

    res.json(await createLoginResponse(user));
  } catch (err) {
    console.error('LOGIN ERROR:', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// POST /auth/login/2fa — completes an admin login after password verification.
router.post('/login/2fa', async (req, res) => {
  const { challengeToken, code } = req.body || {};
  if (!challengeToken || !code) return res.status(400).json({ error: 'challengeToken and code are required' });
  try {
    const challenge = verifyTwoFactorChallenge(challengeToken);
    const { rows } = await pool.query(
      'SELECT * FROM users WHERE id = $1 AND role = \'admin\' AND deleted_at IS NULL',
      [challenge.sub]
    );
    const user = rows[0];
    if (!user || !user.totp_enabled || !verifyCode(user.totp_secret, code)) return res.status(401).json({ error: 'Invalid authenticator code' });
    res.json(await createLoginResponse(user));
  } catch (err) {
    res.status(401).json({ error: 'Invalid or expired 2FA challenge' });
  }
});

router.post('/2fa/setup', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query('SELECT email, totp_enabled FROM users WHERE id = $1', [req.user.sub]);
  if (!rows[0]) return res.status(404).json({ error: 'User not found' });
  if (rows[0].totp_enabled) return res.status(409).json({ error: '2FA is already enabled' });
  const secret = generateSecret();
  await pool.query('UPDATE users SET totp_secret = $1 WHERE id = $2', [secret, req.user.sub]);
  res.json({ secret, otpauth_uri: otpauthUri(secret, rows[0].email) });
});

router.get('/2fa/status', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query('SELECT totp_enabled FROM users WHERE id = $1', [req.user.sub]);
  if (!rows[0]) return res.status(404).json({ error: 'User not found' });
  res.json({ enabled: !!rows[0].totp_enabled });
});

router.post('/2fa/enable', requireAuth, requireRole('admin'), async (req, res) => {
  const { code } = req.body || {};
  const { rows } = await pool.query('SELECT totp_secret FROM users WHERE id = $1', [req.user.sub]);
  if (!rows[0]?.totp_secret) return res.status(409).json({ error: 'Run 2FA setup first' });
  if (!verifyCode(rows[0].totp_secret, code)) return res.status(400).json({ error: 'Invalid authenticator code' });
  await pool.query('UPDATE users SET totp_enabled = true WHERE id = $1', [req.user.sub]);
  res.json({ enabled: true });
});

router.post('/2fa/disable', requireAuth, requireRole('admin'), async (req, res) => {
  const { code } = req.body || {};
  const { rows } = await pool.query('SELECT totp_secret, totp_enabled FROM users WHERE id = $1', [req.user.sub]);
  if (!rows[0]?.totp_enabled || !verifyCode(rows[0].totp_secret, code)) return res.status(400).json({ error: 'Invalid authenticator code' });
  await pool.query('UPDATE users SET totp_enabled = false, totp_secret = NULL WHERE id = $1', [req.user.sub]);
  res.json({ enabled: false });
});

// GET /auth/me — returns the current user's fresh state from the DB, in
// the same shape as /auth/login's `user` object. The frontend caches that
// object in localStorage at login time and never had a way to refresh it,
// so flags like email_verified went stale the moment they changed on the
// server (e.g. right after clicking the email confirmation link in a
// different tab) — this lets the client re-sync without forcing a re-login.
router.get('/me', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, role, email, linked_owner_id, linked_staff_id, linked_customer_id, email_verified_at, profile_picture_url
       FROM users WHERE id = $1 AND deleted_at IS NULL`,
      [req.user.sub]
    );
    const user = rows[0];
    if (!user) return res.status(404).json({ error: 'User not found' });

    const customerInfo = await getCustomerDisplayInfo(user.linked_customer_id);

    res.json({
      id: user.id,
      role: user.role,
      email: user.email,
      linked_owner_id: user.linked_owner_id,
      linked_staff_id: user.linked_staff_id,
      linked_customer_id: user.linked_customer_id,
      email_verified: !!user.email_verified_at,
      name: customerInfo ? customerInfo.name : null,
      username: customerInfo ? customerInfo.username : null,
      profile_picture_url: user.profile_picture_url,
    });
  } catch (err) {
    console.error('GET /auth/me ERROR:', err);
    res.status(500).json({ error: 'Could not load current user' });
  }
});

// POST /auth/me/profile-picture — any signed-in role (admin, owner,
// delivery_staff, customer) uploads/replaces their OWN avatar. Deliberately
// not scoped by :id or requireRole — every account type gets exactly one
// picture, tied to req.user.sub (never a body/param value), so there's no
// way to set someone else's.
router.post('/me/profile-picture', requireAuth, profilePictureUpload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'An image file is required' });
  if (!(await hasValidSignature(req.file.path, req.file.mimetype))) {
    await fs.promises.unlink(req.file.path).catch(() => {});
    return res.status(400).json({ error: 'The uploaded file content does not match its declared type' });
  }

  const imageUrl = `/uploads/profile-pictures/${req.file.filename}`;
  const { rows } = await pool.query(
    `UPDATE users SET profile_picture_url = $1 WHERE id = $2 AND deleted_at IS NULL RETURNING id, profile_picture_url`,
    [imageUrl, req.user.sub]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Account not found' });

  res.json({ profile_picture_url: rows[0].profile_picture_url });
});

// DELETE /auth/me/profile-picture — remove your own avatar (falls back to
// the default placeholder everywhere it's shown).
router.delete('/me/profile-picture', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE users SET profile_picture_url = NULL WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
    [req.user.sub]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Account not found' });
  res.status(204).send();
});

// POST /auth/refresh — exchange a valid refresh token for a new access token
router.post('/refresh', async (req, res) => {
  const { refreshToken } = req.body;
  if (!refreshToken) return res.status(400).json({ error: 'refreshToken is required' });

  try {
    const { rows } = await pool.query(
      'SELECT s.*, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1',
      [refreshToken]
    );
    const session = rows[0];

    if (!session || new Date(session.expires_at) < new Date()) {
      return res.status(401).json({ error: 'Refresh token invalid or expired' });
    }

    // Account disabled since this refresh token was issued (admin toggled
    // it off under Accounts) — revoke the session outright instead of
    // quietly minting a fresh access token for a disabled login.
    if (session.deleted_at) {
      await pool.query('DELETE FROM sessions WHERE token = $1', [refreshToken]);
      return res.status(401).json({ error: 'This account has been disabled.' });
    }

    const accessToken = signAccessToken(session);
    res.json({ accessToken });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Refresh failed' });
  }
});

// POST /auth/logout — invalidate the refresh token (session)
router.post('/logout', async (req, res) => {
  const { refreshToken } = req.body;
  if (!refreshToken) return res.status(400).json({ error: 'refreshToken is required' });

  try {
    await pool.query('DELETE FROM sessions WHERE token = $1', [refreshToken]);
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Logout failed' });
  }
});

// POST /auth/users — admin-only account creation for all 4 role types.
router.post('/users', requireAuth, requireRole('admin'), async (req, res) => {
  const { role, email, password, linked_owner_id, linked_staff_id, linked_customer_id } = req.body;

  const validRoles = ['admin', 'superadmin', 'owner', 'delivery_staff', 'customer'];
  if (!validRoles.includes(role)) {
    return res.status(400).json({ error: `role must be one of ${validRoles.join(', ')}` });
  }
  if (!email || !password) {
    return res.status(400).json({ error: 'email and password are required' });
  }
  if (role === 'customer' && (!Number.isInteger(linked_customer_id) || linked_customer_id < 1)) {
    return res.status(400).json({ error: 'linked_customer_id is required for customer accounts' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'password must be at least 8 characters' });
  }

  try {
    const normalizedEmail = email.trim().toLowerCase();
    const password_hash = await hashPassword(password);
    const { rows } = await pool.query(
      `INSERT INTO users (role, email, password_hash, linked_owner_id, linked_staff_id, linked_customer_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, role, email, linked_owner_id, linked_staff_id, linked_customer_id, created_at`,
      [role, normalizedEmail, password_hash, linked_owner_id || null, linked_staff_id || null, linked_customer_id || null]
    );

    await pool.query(
      `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
       VALUES ($1, 'created_user', 'users', $2, $3)`,
      [req.user.sub, rows[0].id, `role=${role}`]
    );

    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Email already in use' });
    }
    console.error(err);
    res.status(500).json({ error: 'Could not create user' });
  }
});

// GET /auth/users — admin only. Lists every login account across all 4
// roles (admin, owner, delivery_staff, customer) with a display name pulled
// from whichever profile table it's linked to, and whether it's currently
// enabled (deleted_at IS NULL) — the single list the Accounts screen needs
// to let admin enable/disable anyone.
router.get('/users', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query(`
    SELECT
      u.id, u.role, u.email, u.created_at, u.deleted_at, u.profile_picture_url,
      u.linked_owner_id, u.linked_staff_id, u.linked_customer_id,
      COALESCE(o.name, s.name, c.name) AS linked_name
    FROM users u
    LEFT JOIN owners o ON o.id = u.linked_owner_id
    LEFT JOIN staff s ON s.id = u.linked_staff_id
    LEFT JOIN customers c ON c.id = u.linked_customer_id
    ORDER BY (u.deleted_at IS NULL) DESC, u.role, u.id
  `);
  res.json(rows.map((r) => ({ ...r, is_active: r.deleted_at === null })));
});

// PATCH /auth/users/:id/status — admin only. Enables/disables a login
// account (any of the 4 roles) without deleting it — reuses the existing
// users.deleted_at soft-delete column that /auth/login already checks
// (WHERE deleted_at IS NULL), so disabling here takes effect on their very
// next login attempt. Also immediately revokes any refresh token they're
// currently holding, so a disabled account can't just keep refreshing its
// way to a new access token (see the deleted_at check added to /auth/refresh).
// An admin can't disable their own account, to avoid locking everyone out.
router.patch('/users/:id/status', requireAuth, requireRole('admin'), async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Invalid user id' });

  const { is_active } = req.body;
  if (typeof is_active !== 'boolean') {
    return res.status(400).json({ error: 'is_active (boolean) is required' });
  }
  if (!is_active && userId === req.user.sub) {
    return res.status(400).json({ error: "You can't disable your own account." });
  }

  const { rows } = await pool.query(
    `UPDATE users SET deleted_at = ${is_active ? 'NULL' : 'now()'} WHERE id = $1
     RETURNING id, role, email, deleted_at`,
    [userId]
  );
  if (!rows[0]) return res.status(404).json({ error: 'User not found' });

  if (!is_active) {
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
  }

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, $2, 'users', $3, $4)`,
    [req.user.sub, is_active ? 'enabled_user' : 'disabled_user', userId, JSON.stringify({ email: rows[0].email, role: rows[0].role })]
  );

  res.json({ ...rows[0], is_active: rows[0].deleted_at === null });
});

// DELETE /auth/users/:id — admin only. Permanently removes an account's
// ability to log in (distinct from PATCH .../status, which is a reversible
// disable). Unlike the customer-facing DELETE /customers/:id, this never
// hard-deletes the row: audit_log, sessions, notifications, damage_reports,
// reviews, change_requests and unit_status_history all carry a plain
// `REFERENCES users(id)` FK (no ON DELETE CASCADE), so a hard delete on any
// account that ever took an action would fail with a foreign-key violation.
// Soft-deleting (deleted_at = now()) is therefore both the safe option and
// the one consistent with this codebase's "soft-deletes preferred over hard
// deletes so history/audit isn't lost" rule (see the note in customers.js).
// It also frees up the email address (renamed so it can be reused for a
// new account) and revokes any active session, same as a disable — the
// difference is this is presented as final in the UI, with no "re-enable"
// path offered afterward.
router.delete('/users/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Invalid user id' });

  if (userId === req.user.sub) {
    return res.status(400).json({ error: "You can't delete your own account." });
  }

  const existing = await pool.query(
    'SELECT id, role, email, deleted_at FROM users WHERE id = $1',
    [userId]
  );
  if (!existing.rows[0]) return res.status(404).json({ error: 'User not found' });
  if (existing.rows[0].deleted_at) {
    return res.status(400).json({ error: 'This account is already deleted.' });
  }

  // Guard against removing the last admin account and locking everyone out.
  if (existing.rows[0].role === 'admin') {
    const { rows: adminCount } = await pool.query(
      `SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin' AND deleted_at IS NULL`
    );
    if (adminCount[0].count <= 1) {
      return res.status(400).json({ error: "Can't delete the last remaining admin account." });
    }
  }

  const freedEmail = existing.rows[0].email
    ? `deleted-${userId}-${existing.rows[0].email}`
    : null;

  const { rows } = await pool.query(
    `UPDATE users SET deleted_at = now(), email = $2 WHERE id = $1
     RETURNING id, role, email, deleted_at`,
    [userId, freedEmail]
  );

  await pool.query('DELETE FROM sessions WHERE user_id = $1', [userId]);

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'deleted_user', 'users', $2, $3)`,
    [req.user.sub, userId, JSON.stringify({ email: existing.rows[0].email, role: existing.rows[0].role })]
  );

  res.json({ deleted: true, id: rows[0].id });
});

// POST /auth/register — public self-registration, customers only.
// GET /auth/config — public. Lets the frontend know whether to render the
// hCaptcha widget on the register form without hardcoding the site key
// (not secret, but keeping it server-driven means it can be added/removed
// via .env alone, no frontend deploy needed).
router.get('/config', (req, res) => {
  res.json({ captchaSiteKey: process.env.HCAPTCHA_SITE_KEY || null });
});

let warnedCaptchaNotConfigured = false;

router.post('/register', async (req, res) => {
  const { name, email, password, contact_number, address, h_captcha_token } = req.body;
  if (!name || !email || !password) {
    return res.status(400).json({ error: 'name, email and password are required' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'password must be at least 8 characters' });
  }

  // Fake/bot signups are the root of fake bookings: each account gets its
  // own booking-creation allowance (see middleware/rateLimit.js), so
  // scripted account creation via disposable emails is the cheapest way
  // to get around that limiter entirely. See .env for setup — this fails
  // open (with one console warning) until HCAPTCHA_SECRET is configured,
  // rather than locking out registration on a fresh install.
  if (captchaConfigured()) {
    const captchaResult = await verifyCaptcha(h_captcha_token, req.ip);
    if (!captchaResult.success) {
      return res.status(400).json({ error: captchaResult.error || 'Captcha verification failed.' });
    }
  } else if (!warnedCaptchaNotConfigured) {
    warnedCaptchaNotConfigured = true;
    console.warn('[captcha] HCAPTCHA_SECRET is not set — registration is unprotected against scripted sign-ups. See .env.');
  }

  const normalizedEmail = email.trim().toLowerCase();
  const normalizedContact = contact_number ? contact_number.trim() : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Tie new signups back to any customer already flagged risky by
    // reusing the same contact number. A blocked/watched customer can
    // otherwise sidestep that flag entirely just by registering a second
    // account under a new email address — the phone number is the one
    // piece of contact info that doesn't change as easily. This only sets
    // 'watch' (never auto-'blocked') so a false-positive shared/reissued
    // number doesn't lock someone out; an admin still makes the actual
    // call using customers.internal_notes for context.
    let initialRiskFlag = 'none';
    if (normalizedContact) {
      const { rows: matchingRiskyRows } = await client.query(
        `SELECT id, risk_flag FROM customers WHERE contact_number = $1 AND risk_flag IN ('watch', 'blocked') LIMIT 1`,
        [normalizedContact]
      );
      if (matchingRiskyRows[0]) {
        initialRiskFlag = 'watch';
      }
    }

    const customerResult = await client.query(
      `INSERT INTO customers (name, contact_number, email, address, risk_flag)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [name, normalizedContact, normalizedEmail, address || null, initialRiskFlag]
    );
    const customerId = customerResult.rows[0].id;

    const password_hash = await hashPassword(password);
    const userResult = await client.query(
      `INSERT INTO users (role, email, password_hash, linked_customer_id)
       VALUES ('customer', $1, $2, $3)
       RETURNING id, role, email, linked_customer_id, created_at`,
      [normalizedEmail, password_hash, customerId]
    );

    if (initialRiskFlag === 'watch') {
      await client.query(
        `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
         VALUES ($1, 'auto_flagged_watch', 'customers', $2, 'contact number matches an existing watch/blocked customer at signup')`,
        [userResult.rows[0].id, customerId]
      );
    }

    await client.query('COMMIT');

    // Fire-and-forget: don't make the customer wait on email delivery to
    // get their "account created" response, and don't let a mail failure
    // turn a successful registration into an error.
    sendVerificationEmail(req, userResult.rows[0].id, normalizedEmail);

    res.status(201).json(userResult.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Email already in use' });
    }
    console.error(err);
    res.status(500).json({ error: 'Registration failed' });
  } finally {
    client.release();
  }
});

// POST /auth/verify-email — public. Body: { token }.
// Consumes a single-use token minted by sendVerificationEmail() (called
// from /register and /resend-verification). Marks the account verified —
// this does NOT log the user in or affect their existing session, it just
// flips users.email_verified_at.
router.post('/verify-email', async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'token is required' });

  try {
    const tokenHash = hashResetToken(token); // same hash fn as password reset, see utils/auth.js
    const { rows } = await pool.query(
      `SELECT evt.*, u.deleted_at AS user_deleted_at FROM email_verification_tokens evt
       JOIN users u ON u.id = evt.user_id
       WHERE evt.token_hash = $1`,
      [tokenHash]
    );
    const record = rows[0];

    if (!record || record.used_at || new Date(record.expires_at) < new Date() || record.user_deleted_at) {
      return res.status(400).json({ error: 'This verification link is invalid or has expired. Please request a new one.' });
    }

    await pool.query('UPDATE users SET email_verified_at = now() WHERE id = $1', [record.user_id]);
    await pool.query('UPDATE email_verification_tokens SET used_at = now() WHERE id = $1', [record.id]);

    res.json({ success: true });
  } catch (err) {
    console.error('VERIFY EMAIL ERROR:', err);
    res.status(500).json({ error: 'Email verification failed' });
  }
});

// POST /auth/resend-verification — public. Body: { email }.
// Same "always return a generic message" shape as /forgot-password, so
// this can't be used to check which emails have accounts. Only actually
// sends if a matching, enabled, not-yet-verified customer account exists.
router.post('/resend-verification', emailVerificationLimiter, async (req, res) => {
  const { email } = req.body;
  const genericMessage = { message: 'If that account needs verification, a new confirmation link has been sent.' };
  if (!email) return res.status(400).json({ error: 'email is required' });

  try {
    const normalizedEmail = email.trim().toLowerCase();
    const { rows } = await pool.query(
      `SELECT id, email FROM users
       WHERE LOWER(email) = $1 AND deleted_at IS NULL AND email_verified_at IS NULL`,
      [normalizedEmail]
    );
    const user = rows[0];
    if (user) {
      await sendVerificationEmail(req, user.id, user.email);
    }
    res.json(genericMessage);
  } catch (err) {
    console.error('RESEND VERIFICATION ERROR:', err);
    res.json(genericMessage);
  }
});

// POST /auth/forgot-password — public, any role. Body: { email }.
// Always responds with the same generic message whether or not the email
// exists/is active — otherwise this endpoint becomes a way to fish for
// which emails have accounts. Real work (token + email) only happens if a
// matching, enabled account is found.
router.post('/forgot-password', passwordResetLimiter, async (req, res) => {
  const { email } = req.body;
  const genericMessage = { message: 'If an account exists for that email, a reset link has been sent.' };

  if (!email) return res.status(400).json({ error: 'email is required' });

  try {
    const normalizedEmail = email.trim().toLowerCase();
    const { rows } = await pool.query(
      `SELECT u.id, u.email
       FROM users u
       LEFT JOIN customers c ON c.id = u.linked_customer_id
       WHERE u.deleted_at IS NULL
         AND (LOWER(u.email) = $1 OR LOWER(c.email) = $1)
       ORDER BY CASE WHEN LOWER(u.email) = $1 THEN 0 ELSE 1 END
       LIMIT 1`,
      [normalizedEmail]
    );
    const user = rows[0];

    if (user) {
      const { token, tokenHash, expiresAt } = generatePasswordResetToken();
      await pool.query(
        'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
        [user.id, tokenHash, expiresAt]
      );

      const appUrl = getAppUrl(req);
      const resetLink = `${appUrl}/reset-password?token=${token}`;

      const mailResult = await sendEmail(
        user.email,
        'Reset your password — Backyard Event Rentals',
        `We received a request to reset your password. This link expires in 30 minutes and can only be used once:\n\n${resetLink}\n\nIf you didn't request this, you can safely ignore this email.`,
        `<p>We received a request to reset your password.</p><p><a href="${resetLink}">Reset your password</a></p><p>This link expires in 30 minutes and can only be used once. If you didn't request this, you can safely ignore this email.</p>`
      );
      if (!mailResult.sent) {
        console.error('[forgot-password] reset email was not sent:', mailResult);
      }
    }

    res.json(genericMessage);
  } catch (err) {
    console.error('FORGOT PASSWORD ERROR:', err);
    // Still return the generic message — don't let a server error leak
    // whether the email exists either.
    res.json(genericMessage);
  }
});

// POST /auth/reset-password — public. Body: { token, newPassword }.
// Consumes a single-use token minted by /auth/forgot-password.
router.post('/reset-password', async (req, res) => {
  const { token, newPassword } = req.body;
  if (!token || !newPassword) {
    return res.status(400).json({ error: 'token and newPassword are required' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'newPassword must be at least 8 characters' });
  }

  try {
    const tokenHash = hashResetToken(token);
    const { rows } = await pool.query(
      `SELECT prt.*, u.deleted_at AS user_deleted_at FROM password_reset_tokens prt
       JOIN users u ON u.id = prt.user_id
       WHERE prt.token_hash = $1`,
      [tokenHash]
    );
    const record = rows[0];

    if (!record || record.used_at || new Date(record.expires_at) < new Date() || record.user_deleted_at) {
      return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });
    }

    const password_hash = await hashPassword(newPassword);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [password_hash, record.user_id]);
    await pool.query('UPDATE password_reset_tokens SET used_at = now() WHERE id = $1', [record.id]);

    // Force a fresh login everywhere — a password reset (often after a
    // suspected compromise or a lost device) should kill any session that
    // was already open, same as the existing PATCH /auth/password does.
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [record.user_id]);

    await pool.query(
      `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
       VALUES ($1, 'password_reset', 'users', $1, 'via forgot-password flow')`,
      [record.user_id]
    );

    res.json({ success: true });
  } catch (err) {
    console.error('RESET PASSWORD ERROR:', err);
    res.status(500).json({ error: 'Password reset failed' });
  }
});

// PATCH /auth/password
router.patch('/password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'currentPassword and newPassword are required' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'newPassword must be at least 8 characters' });
  }

  try {
    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.sub]);
    const user = rows[0];
    if (!user || !(await verifyPassword(currentPassword, user.password_hash))) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const password_hash = await hashPassword(newPassword);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [password_hash, user.id]);

    await pool.query('DELETE FROM sessions WHERE user_id = $1', [user.id]);

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Password change failed' });
  }
});

module.exports = router;