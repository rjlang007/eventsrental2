// Password hashing + JWT helpers.
// Section 6: passwords hashed with bcrypt, never stored plain.
// Session tokens expire and are invalidated on logout; short-lived access
// token + longer-lived refresh token (stored in `sessions`, revocable).
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const SALT_ROUNDS = 12;
const ACCESS_TOKEN_TTL = '15m';
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

async function hashPassword(plain) {
  return bcrypt.hash(plain, SALT_ROUNDS);
}

async function verifyPassword(plain, hash) {
  return bcrypt.compare(plain, hash);
}

function signAccessToken(user) {
  // Keep the payload minimal - role + linked ids are what RBAC checks need.
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      linked_owner_id: user.linked_owner_id,
      linked_staff_id: user.linked_staff_id,
      linked_customer_id: user.linked_customer_id,
    },
    process.env.JWT_SECRET,
    { expiresIn: ACCESS_TOKEN_TTL }
  );
}

function generateRefreshToken() {
  const token = crypto.randomBytes(48).toString('hex');
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
  return { token, expiresAt };
}

function verifyAccessToken(token) {
  return jwt.verify(token, process.env.JWT_SECRET);
}

function signTwoFactorChallenge(user) {
  return jwt.sign({ sub: user.id, role: 'admin', purpose: 'totp_challenge' }, process.env.JWT_SECRET, { expiresIn: '5m' });
}

function verifyTwoFactorChallenge(token) {
  const payload = jwt.verify(token, process.env.JWT_SECRET);
  if (payload.purpose !== 'totp_challenge' || payload.role !== 'admin') throw new Error('Invalid 2FA challenge');
  return payload;
}

// --- Password reset ("Forgot password") ---
// Same shape as generateRefreshToken (raw random token + expiry), but kept
// separate since reset tokens are short-lived (30 min, set by the caller)
// and single-use, unlike refresh tokens. The raw token is what goes in the
// emailed link; only its hash is ever stored (see hashResetToken) so a DB
// leak alone can't be used to take over an account.
const RESET_TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes

function generatePasswordResetToken() {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashResetToken(token);
  const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);
  return { token, tokenHash, expiresAt };
}

function hashResetToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// --- Email verification (customer self-registration) ---
// Same raw-token/hashed-storage pattern as password reset above, just a
// longer-lived (24h) token since there's no urgency/security reason to make
// people confirm their email within minutes the way a password reset is.
const EMAIL_VERIFICATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function generateEmailVerificationToken() {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashResetToken(token); // same hash fn, just reused - no need for a second implementation
  const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TOKEN_TTL_MS);
  return { token, tokenHash, expiresAt };
}

module.exports = {
  hashPassword,
  verifyPassword,
  signAccessToken,
  generateRefreshToken,
  verifyAccessToken,
  signTwoFactorChallenge,
  verifyTwoFactorChallenge,
  generatePasswordResetToken,
  hashResetToken,
  generateEmailVerificationToken,
};
