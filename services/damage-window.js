// Phase 2, item #6 - "deposit auto-refund trigger", reworked to fit this
// business's actual rules: no damage/security deposit is collected (see
// migration 006's header comment), so there is nothing to refund. What
// this DOES do: once a booking is marked 'completed', if no damage
// report gets filed against it within business_settings
// .damage_report_window_hours (default 48h), automatically stamp
// damage_window_closed_at on the booking - a clear signal to admin that
// the job is fully settled, instead of that staying an open-ended manual
// judgment call forever.
//
// Runs hourly (not daily, like services/reminders.js) since the
// configured window can be as short as a few hours - a once-a-day check
// would add up to 24h of pointless latency on top of whatever window the
// admin actually configured.

const cron = require('node-cron');
const pool = require('../db/pool');
const { broadcast } = require('./notify');

// Exported separately so it can be called directly (e.g. an admin's
// manual "check now" action) as well as from the cron job below.
async function runDamageWindowAutoClose(io) {
  const { rows: settingsRows } = await pool.query(
    `SELECT damage_report_window_hours FROM business_settings WHERE id = 1`
  );
  const windowHours = Number(settingsRows[0]?.damage_report_window_hours ?? 48);

  // Candidates: completed, window not already closed, completed_at known
  // (bookings completed before migration 006 have a NULL completed_at
  // and are intentionally left alone - we can't know when their window
  // should have started), old enough now, and with zero damage reports
  // filed against them.
  const { rows: candidates } = await pool.query(
    `SELECT b.id
     FROM bookings b
     WHERE b.status = 'completed'
       AND b.completed_at IS NOT NULL
       AND b.damage_window_closed_at IS NULL
       AND b.completed_at <= now() - ($1 || ' hours')::interval
       AND NOT EXISTS (SELECT 1 FROM damage_reports dr WHERE dr.booking_id = b.id)`,
    [windowHours]
  );

  for (const c of candidates) {
    await pool.query(`UPDATE bookings SET damage_window_closed_at = now() WHERE id = $1`, [c.id]);
    await pool.query(
      `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
       VALUES (NULL, 'damage_window_auto_closed', 'bookings', $1, $2)`,
      [c.id, JSON.stringify({ window_hours: windowHours })]
    );
    if (io) broadcast(io, 'admin_room', 'damage_window_closed', { booking_id: c.id });
  }

  return candidates.length;
}

function startDamageWindowScheduler(io) {
  if (process.env.DISABLE_CRON === 'true') {
    console.log('[damage-window] cron scheduler disabled via DISABLE_CRON');
    return null;
  }

  // Top of every hour.
  const task = cron.schedule('0 * * * *', async () => {
    try {
      const closedCount = await runDamageWindowAutoClose(io);
      if (closedCount > 0) console.log(`[damage-window] auto-closed ${closedCount} booking(s)`);
    } catch (err) {
      console.error('[damage-window] run failed', err);
    }
  });

  console.log('[damage-window] hourly scheduler started');
  return task;
}

module.exports = { runDamageWindowAutoClose, startDamageWindowScheduler };
