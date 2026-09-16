// Section J: notifications must update live, not on refresh. This helper
// writes the notification row and, if a socket.io instance is attached to
// the app, emits it to that user's room immediately.
async function notifyUser(pool, io, userId, type, message) {
  const { rows } = await pool.query(
    `INSERT INTO notifications (user_id, type, message) VALUES ($1, $2, $3) RETURNING *`,
    [userId, type, message]
  );
  const notification = rows[0];
  if (io) io.to(`user:${userId}`).emit('notification', notification);
  return notification;
}

// Broadcast a lighter-weight event (no DB row) for things like live
// availability/calendar updates that don't need a persisted notification.
function broadcast(io, room, event, payload) {
  if (io) io.to(room).emit(event, payload);
}

// ============================================================
// Section 4: "Automated notifications (SMS/email/Messenger): booking
// confirmations, day-before reminders, return-due reminders, overdue
// alerts, delivery-staff job-assignment alerts."
//
// These are best-effort side channels on top of the in-app notification
// above, which is always the source of truth (it's what the live dashboard
// and mobile web app actually read). If SMTP/SMS env vars aren't
// configured, these no-op with a console log instead of throwing - a
// misconfigured notification provider should never break a booking.
// ============================================================

let mailTransporter = null;
function getMailTransporter() {
  if (mailTransporter) return mailTransporter;
  if (!process.env.SMTP_HOST) return null;

  const nodemailer = require('nodemailer');
  mailTransporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      : undefined,
  });
  return mailTransporter;
}

// Called once at server startup (see server.js). Emails were failing
// silently in production: with SMTP_HOST/USER/PASS unset, sendEmail() just
// logs a SKIPPED line to mail-debug.log and returns normally, so
// forgot-password/verify-email endpoints kept responding with their
// generic "check your email" success message even though nothing was
// ever sent - nothing in the request/response cycle surfaced the problem.
// This runs a loud, one-time check at boot instead of waiting for a real
// user's password-reset attempt to reveal a misconfigured/expired
// mailbox. Never throws - a bad SMTP config should stop email, not the app.
// Shared low-level SMTP check used both as the standalone SMTP verification
// (when Resend isn't configured) and as a secondary check of the fallback
// path (when Resend is configured). Never throws.
async function checkSmtp() {
  if (!process.env.SMTP_HOST) return { ok: false, error: 'SMTP_HOST not set' };
  const missing = ['SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'].filter((key) => !process.env[key]);
  if (missing.length) return { ok: false, error: `missing ${missing.join(', ')}` };
  const transporter = getMailTransporter();
  try {
    await transporter.verify();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function verifySmtpConfig() {
  if (process.env.RESEND_API_KEY) {
    if (!process.env.RESEND_FROM && !process.env.SMTP_FROM) {
      const message = 'missing RESEND_FROM or SMTP_FROM';
      console.error(`[email] Resend configuration is incomplete: ${message}.`);
      return { configured: true, ok: false, error: message };
    }
    console.log('[email] Resend API configured - mail sending is enabled.');
    // Resend rejects sends from an unverified domain (a common state
    // mid-onboarding) with a 4xx error at send time, not at startup, so a
    // key + from-address being "present" here doesn't guarantee delivery
    // actually works yet. sendEmail() now falls back to SMTP automatically
    // if Resend fails, so surface whether that safety net is in place too.
    if (process.env.SMTP_HOST) {
      const smtpCheck = await checkSmtp();
      if (smtpCheck.ok) {
        console.log('[email] SMTP fallback also verified OK - emails will still go out via SMTP if Resend rejects a send (e.g. unverified sending domain).');
      } else {
        console.warn(`[email] Note: SMTP fallback is NOT working (${smtpCheck.error}). If Resend rejects sends (e.g. your sending domain isn't verified yet in the Resend dashboard), emails will fail with no fallback.`);
      }
    } else {
      console.warn('[email] Note: no SMTP_HOST configured as a fallback. If Resend rejects sends (e.g. your sending domain isn\'t verified yet in the Resend dashboard), emails will have nowhere to fall back to.');
    }
    return { configured: true, ok: true };
  }
  if (!process.env.SMTP_HOST) {
    console.warn(
      '\n[email] SMTP_HOST is not set - verification emails, password ' +
      'resets, receipts, and reminders will NOT be sent (they will be ' +
      'silently skipped and logged to mail-debug.log).\n' +
      '[email] To enable email, set SMTP_HOST / SMTP_PORT / SMTP_SECURE / ' +
      'SMTP_USER / SMTP_PASS / SMTP_FROM in .env, then restart the server.\n'
    );
    return { configured: false };
  }
  const smtpCheck = await checkSmtp();
  if (!smtpCheck.ok) {
    if (smtpCheck.error.startsWith('missing ')) {
      console.error(
        `\n[email] SMTP configuration is incomplete: ${smtpCheck.error}.\n` +
        '[email] Password resets, verification emails, receipts, and reminders will not be sent until these values are set in .env.\n'
      );
    } else {
      console.error(
        `\n[email] SMTP_HOST is set (${process.env.SMTP_HOST}) but the connection/login check FAILED: ${smtpCheck.error}\n` +
        '[email] Emails will keep failing until this is fixed. Common causes: ' +
        'wrong SMTP_PORT/SMTP_SECURE pairing (465 needs secure=true, 587/25 need ' +
        'secure=false), an expired app password, or the mailbox provider blocking ' +
        'this server\'s IP.\n'
      );
    }
    return { configured: true, ok: false, error: smtpCheck.error };
  }
  console.log(`[email] SMTP connection OK (${process.env.SMTP_HOST}:${process.env.SMTP_PORT || 587}) - mail sending is enabled.`);
  return { configured: true, ok: true };
}

const fs = require('fs');
const path = require('path');
const MAIL_LOG_PATH = path.join(__dirname, '..', 'mail-debug.log');
function logMailAttempt(line) {
  try {
    fs.appendFileSync(MAIL_LOG_PATH, `[${new Date().toISOString()}] ${line}\n`);
  } catch (e) {
    // best-effort only, never let logging break email sending
  }
}

async function sendEmail(to, subject, text, html) {
  if (!to) {
    logMailAttempt(`SKIPPED (no email on file) subject="${subject}"`);
    return { skipped: 'no email on file' };
  }
  if (process.env.RESEND_API_KEY) {
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: process.env.RESEND_FROM || process.env.SMTP_FROM,
          to: [to],
          subject,
          text,
          ...(html ? { html } : {}),
        }),
      });
      if (!response.ok) {
        const detail = await response.text();
        throw new Error(`Resend returned ${response.status}: ${detail}`);
      }
      const result = await response.json();
      logMailAttempt(`SENT via=resend to=${to} subject="${subject}" messageId=${result.id || 'unknown'}`);
      console.log(`[notify:email sent via Resend] to=${to} subject="${subject}"`);
      return { sent: true, messageId: result.id };
    } catch (err) {
      // Resend failing (e.g. an unverified sending domain during onboarding,
      // an expired/placeholder API key, or a "from" address Resend won't
      // accept) used to mean the email was dropped entirely, even though a
      // perfectly good SMTP fallback was sitting right there in the same
      // .env. Now we fall through to SMTP instead of giving up, and only
      // return the Resend error if SMTP isn't configured either or also
      // fails.
      console.error('[notify:email failed via Resend, falling back to SMTP if configured]', err.message);
      logMailAttempt(`FAILED via=resend to=${to} subject="${subject}" error="${err.message}"`);
      const fallback = await sendViaSmtp(to, subject, text, html);
      if (fallback.sent) return fallback;
      return { error: err.message, smtpFallbackError: fallback.error || fallback.skipped };
    }
  }

  return sendViaSmtp(to, subject, text, html);
}

async function sendViaSmtp(to, subject, text, html) {
  const transporter = getMailTransporter();
  if (!transporter) {
    console.log(`[notify:email skipped - SMTP not configured] to=${to} subject="${subject}"`);
    logMailAttempt(`SKIPPED (SMTP not configured) to=${to} subject="${subject}"`);
    return { skipped: 'SMTP not configured' };
  }
  try {
    const info = await transporter.sendMail({
      from: process.env.SMTP_FROM || 'no-reply@rentals.local',
      to,
      subject,
      text,
      ...(html ? { html } : {}),
    });
    logMailAttempt(`SENT to=${to} subject="${subject}" messageId=${info.messageId} response="${info.response}"`);
    return { sent: true };
  } catch (err) {
    console.error('[notify:email failed]', err.message);
    logMailAttempt(`FAILED to=${to} subject="${subject}" error="${err.message}"`);
    return { error: err.message };
  }
}

// Sends a quotation/receipt document by email as the HTML body itself
// (no PDF attachment needed - the email IS the printable document; the
// customer can still use "Print -> Save as PDF" from their inbox).
// Never throws - a failed send should never block a booking action.
async function sendDocumentEmail(to, subject, html, plainTextFallback) {
  if (!to) return { skipped: 'no email on file' };
  return sendEmail(to, subject, plainTextFallback || 'Please view this email in an HTML-capable mail client.', html);
}

// Generic SMS webhook dispatch. Written against a simple "POST JSON with an
// API key header" shape that most PH SMS gateways (Semaphore, Movider, etc.)
// follow - adjust the body/header field names to match whichever provider
// you sign up with; the request shape is intentionally left generic here.
async function sendSms(to, message) {
  if (!to) return { skipped: 'no phone number on file' };
  if (!process.env.SMS_API_URL || !process.env.SMS_API_KEY) {
    console.log(`[notify:sms skipped - SMS provider not configured] to=${to} message="${message}"`);
    return { skipped: 'SMS provider not configured' };
  }
  try {
    const res = await fetch(process.env.SMS_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.SMS_API_KEY}`,
      },
      body: JSON.stringify({ to, message, sender_name: process.env.SMS_SENDER_NAME || undefined }),
    });
    if (!res.ok) throw new Error(`SMS provider returned ${res.status}`);
    return { sent: true };
  } catch (err) {
    console.error('[notify:sms failed]', err.message);
    return { error: err.message };
  }
}

// Convenience wrapper used throughout routes/: writes the in-app
// notification (live via WebSocket) AND best-effort dispatches email/SMS
// if the recipient has contact info on file. Never throws - a failed SMS
// should never roll back a booking transaction.
async function notifyCustomer(pool, io, { userId, email, phone }, type, message, subject) {
  const notification = userId ? await notifyUser(pool, io, userId, type, message) : null;
  await Promise.allSettled([
    sendEmail(email, subject || 'Update on your rental booking', message),
    sendSms(phone, message),
  ]);
  return notification;
}

module.exports = { notifyUser, broadcast, sendEmail, sendSms, notifyCustomer, sendDocumentEmail, verifySmtpConfig };