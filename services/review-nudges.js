// Automated post-event review request — "a nudge a day after," since
// there's already a Reviews section (routes/loyalty.js POST /loyalty/reviews,
// the reviews table) but nothing currently prompts the customer to actually
// use it beyond the one-line mention baked into the 'completed' status
// email (see services/notification-triggers.js). That message goes out the
// moment the job is marked done — often before the customer has even
// finished using/returning the items. This runs once a day, the same
// pattern as services/reminders.js and services/damage-window.js, and
// finds bookings that:
//   - are 'completed'
//   - completed roughly 24h ago (a rolling window, not "exactly yesterday",
//     so a booking completed at any time of day still gets nudged ~a day
//     later rather than only if it happens to land on a fixed clock time)
//   - haven't already been nudged (review_requested_at IS NULL)
//   - don't already have a review on file (no point nudging someone who's
//     already reviewed)
//
// Runs daily rather than hourly like damage-window.js — a review nudge
// isn't as time-sensitive as a damage-report deadline, and daily avoids
// pestering the customer with near-duplicate reminders.

const cron = require('node-cron');
const pool = require('../db/pool');
const { notifyReviewRequest } = require('./notification-triggers');

// Exported separately so it can be triggered manually (e.g. an admin
// "send now" action) as well as from the cron job below.
async function runReviewRequestSweep() {
  const { rows: candidates } = await pool.query(
    `SELECT b.id
     FROM bookings b
     WHERE b.status = 'completed'
       AND b.completed_at IS NOT NULL
       AND b.review_requested_at IS NULL
       AND b.completed_at <= now() - INTERVAL '24 hours'
       AND b.completed_at > now() - INTERVAL '48 hours'
       AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.booking_id = b.id)`
  );

  for (const c of candidates) {
    try {
      await notifyReviewRequest(c.id);
      await pool.query(`UPDATE bookings SET review_requested_at = now() WHERE id = $1`, [c.id]);
    } catch (err) {
      // One booking's failed nudge shouldn't stop the rest of the sweep.
      console.error(`[review-nudges] failed for booking ${c.id}`, err.message);
    }
  }

  return candidates.length;
}

function startReviewNudgeScheduler() {
  if (process.env.DISABLE_CRON === 'true') {
    console.log('[review-nudges] cron scheduler disabled via DISABLE_CRON');
    return null;
  }

  // Once a day at 10:00 AM — after the 8:00 AM reminders job
  // (services/reminders.js), on the assumption a mid-morning nudge is
  // more likely to be read than one sent overnight.
  const task = cron.schedule('0 10 * * *', async () => {
    try {
      const sentCount = await runReviewRequestSweep();
      if (sentCount > 0) console.log(`[review-nudges] sent ${sentCount} review request(s)`);
    } catch (err) {
      console.error('[review-nudges] run failed', err);
    }
  });

  console.log('[review-nudges] daily scheduler started (10:00 AM)');
  return task;
}

module.exports = { runReviewRequestSweep, startReviewNudgeScheduler };
