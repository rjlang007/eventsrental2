// Section 4: "Automated notifications... day-before reminders, return-due
// reminders, overdue alerts." Runs once daily inside the same process as
// the API server (see websocket.js/server.js wiring) so it can reuse the
// live socket connection for in-app pushes, not just email/SMS.
const cron = require('node-cron');
const pool = require('../db/pool');
const { notifyCustomer } = require('./notify');

async function customerContactFor(bookingId) {
  const { rows } = await pool.query(
    `SELECT u.id AS user_id, COALESCE(c.email, u.email) AS email, c.contact_number, b.event_date, b.id AS booking_id
     FROM bookings b
     JOIN customers c ON c.id = b.customer_id
     LEFT JOIN users u ON u.linked_customer_id = c.id
     WHERE b.id = $1`,
    [bookingId]
  );
  return rows[0];
}

async function runDayBeforeReminders(io) {
  // Confirmed bookings whose event is tomorrow.
  const { rows } = await pool.query(
    `SELECT id, event_date FROM bookings
     WHERE status = 'confirmed' AND event_date = CURRENT_DATE + INTERVAL '1 day'`
  );
  for (const b of rows) {
    const contact = await customerContactFor(b.id);
    if (!contact) continue;
    await notifyCustomer(
      pool, io,
      { userId: contact.user_id, email: contact.email, phone: contact.contact_number },
      'reminder',
      `Reminder: your rental is scheduled for tomorrow, ${b.event_date.toISOString().slice(0, 10)}.`,
      'Your rental is tomorrow'
    );
  }
  return rows.length;
}

async function runReturnDueReminders(io) {
  // Ongoing bookings whose event date was today - items are due back.
  const { rows } = await pool.query(
    `SELECT id, event_date FROM bookings
     WHERE status = 'ongoing' AND event_date = CURRENT_DATE`
  );
  for (const b of rows) {
    const contact = await customerContactFor(b.id);
    if (!contact) continue;
    await notifyCustomer(
      pool, io,
      { userId: contact.user_id, email: contact.email, phone: contact.contact_number },
      'reminder',
      `Reminder: today is the return date for your rented items.`,
      'Return reminder'
    );
  }
  return rows.length;
}

async function runOverdueAlerts(io) {
  // Still 'ongoing' a day or more past the event date - flag to both the
  // customer and the admin dashboard.
  const { rows } = await pool.query(
    `SELECT id, event_date, customer_id FROM bookings
     WHERE status = 'ongoing' AND event_date < CURRENT_DATE`
  );
  const { broadcast } = require('./notify');
  for (const b of rows) {
    const contact = await customerContactFor(b.id);
    if (contact) {
      await notifyCustomer(
        pool, io,
        { userId: contact.user_id, email: contact.email, phone: contact.contact_number },
        'overdue',
        `Your rented items were due back on ${b.event_date.toISOString().slice(0, 10)} and are now overdue. Please arrange return as soon as possible.`,
        'Overdue rental items'
      );
    }
    broadcast(io, 'admin_room', 'booking_overdue', { booking_id: b.id, event_date: b.event_date });
  }
  return rows.length;
}

// Registers the daily cron job. Call once from server.js at startup.
// Set DISABLE_CRON=true in .env to skip scheduling (useful for tests/CI).
function startReminderScheduler(io) {
  if (process.env.DISABLE_CRON === 'true') {
    console.log('[reminders] cron scheduler disabled via DISABLE_CRON');
    return null;
  }

  // Runs once a day at 8:00 AM server time - adjust the cron expression if
  // your host's timezone differs from your customers'.
  const task = cron.schedule('0 8 * * *', async () => {
    try {
      const [dayBefore, returnDue, overdue] = await Promise.all([
        runDayBeforeReminders(io),
        runReturnDueReminders(io),
        runOverdueAlerts(io),
      ]);
      console.log(`[reminders] sent: ${dayBefore} day-before, ${returnDue} return-due, ${overdue} overdue`);
    } catch (err) {
      console.error('[reminders] run failed', err);
    }
  });

  console.log('[reminders] daily scheduler started (8:00 AM)');
  return task;
}

module.exports = {
  startReminderScheduler,
  runDayBeforeReminders,
  runReturnDueReminders,
  runOverdueAlerts,
};
