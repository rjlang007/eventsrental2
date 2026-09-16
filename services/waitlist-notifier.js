// Waitlist notifier - the other half of routes/waitlist.js. Stock frees up
// asynchronously (a cancellation, a rejection, a no-show release, a newly
// added batch) from all kinds of different code paths, so rather than
// hooking a check into every single one of them, this runs on a schedule
// (same pattern as services/reminders.js / review-nudges.js) and
// re-evaluates every still-pending entry directly against
// check_item_availability() - the exact same function real bookings use,
// so "enough is free" here means the customer really could book it.
//
// Runs every 15 minutes rather than daily/hourly like the other cron
// jobs - a freed-up table or chair is time-sensitive; the customer who
// notices first gets it, so a long delay defeats the point.

const cron = require('node-cron');
const pool = require('../db/pool');
const { getRemainingQuantity } = require('./availability');
const { notifyCustomer } = require('./notify');

async function runWaitlistSweep(io) {
  const { rows: pending } = await pool.query(
    `SELECT w.*, it.name AS item_type_name, u.id AS user_id, COALESCE(c.email, u.email) AS email, c.contact_number
     FROM waitlist_entries w
     JOIN item_types it ON it.id = w.item_type_id
     JOIN customers c ON c.id = w.customer_id
     LEFT JOIN users u ON u.linked_customer_id = c.id
     WHERE w.status = 'pending'
       AND w.event_date >= CURRENT_DATE`
  );

  let notifiedCount = 0;
  for (const entry of pending) {
    try {
      const remaining = await getRemainingQuantity(entry.item_type_id, entry.event_date, 1);
      if (remaining < entry.quantity) continue;

      const message =
        `Good news - ${entry.quantity}× ${entry.item_type_name} is now available for ${entry.event_date.toISOString().slice(0, 10)}. ` +
        `Log in and book soon, since it's first-come-first-served.`;

      await notifyCustomer(
        pool, io,
        { userId: entry.user_id, email: entry.email, phone: entry.contact_number },
        'waitlist_available',
        message,
        `${entry.item_type_name} is available now`
      );

      await pool.query(
        `UPDATE waitlist_entries SET status = 'notified', notified_at = now() WHERE id = $1`,
        [entry.id]
      );
      notifiedCount++;
    } catch (err) {
      // One entry's failed check/notify shouldn't stop the rest of the sweep.
      console.error(`[waitlist-notifier] failed for entry ${entry.id}`, err.message);
    }
  }
  return notifiedCount;
}

function startWaitlistScheduler(io) {
  if (process.env.DISABLE_CRON === 'true') {
    console.log('[waitlist-notifier] cron scheduler disabled via DISABLE_CRON');
    return null;
  }

  const task = cron.schedule('*/15 * * * *', async () => {
    try {
      const notifiedCount = await runWaitlistSweep(io);
      if (notifiedCount > 0) console.log(`[waitlist-notifier] notified ${notifiedCount} customer(s)`);
    } catch (err) {
      console.error('[waitlist-notifier] run failed', err);
    }
  });

  console.log('[waitlist-notifier] scheduler started (every 15 minutes)');
  return task;
}

module.exports = { runWaitlistSweep, startWaitlistScheduler };
