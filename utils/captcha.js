// Directory: utils/captcha.js
//
// Server-side verification for hCaptcha, used to gate POST /auth/register
// (Section: fake-booking hardening). A free hCaptcha account/site is
// required - see .env's HCAPTCHA_SITE_KEY/HCAPTCHA_SECRET comments.
//
// Deliberately fails OPEN when not configured (captchaConfigured() ===
// false) rather than blocking every signup on a fresh install that hasn't
// set up hCaptcha yet - routes/auth.js checks captchaConfigured() and logs
// a one-time warning instead of hard-requiring a token in that case.

function captchaConfigured() {
  return Boolean(process.env.HCAPTCHA_SECRET);
}

// Verifies a token from the hCaptcha widget (h-captcha-response) against
// hCaptcha's siteverify endpoint. Returns { success: boolean, error?: string }.
async function verifyCaptcha(token, remoteIp) {
  if (!captchaConfigured()) return { success: true, skipped: true };
  if (!token || typeof token !== 'string') {
    return { success: false, error: 'Captcha verification is required.' };
  }

  const params = new URLSearchParams();
  params.set('secret', process.env.HCAPTCHA_SECRET);
  params.set('response', token);
  if (remoteIp) params.set('remoteip', remoteIp);

  try {
    const resp = await fetch('https://api.hcaptcha.com/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    const data = await resp.json();
    if (!data.success) {
      console.warn('[captcha] verification failed:', data['error-codes']);
      return { success: false, error: 'Captcha verification failed. Please try again.' };
    }
    return { success: true };
  } catch (err) {
    // Network hiccup talking to hCaptcha shouldn't be indistinguishable
    // from a bad captcha to the person registering, but it also shouldn't
    // let signups through unchecked - log it clearly and fail closed.
    console.error('[captcha] siteverify request failed:', err.message);
    return { success: false, error: 'Could not verify captcha right now. Please try again.' };
  }
}

module.exports = { verifyCaptcha, captchaConfigured };
