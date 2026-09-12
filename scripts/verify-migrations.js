// scripts/verify-migrations.js
//
// Confirms the schema objects added by migrations 028 onward actually exist,
// without needing psql (avoids the same PowerShell env-var/quoting issues
// as run-migrations.js). Uses the same pool as the rest of the app.
//
// Usage:
//   node scripts/verify-migrations.js

require('dotenv').config();
const pool = require('../db/pool');

const CHECKS = [
  {
    label: 'users.profile_picture_url column',
    sql: `SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'profile_picture_url'`,
  },
  {
    label: 'chat_messages.sender_user_id column',
    sql: `SELECT 1 FROM information_schema.columns WHERE table_name = 'chat_messages' AND column_name = 'sender_user_id'`,
  },
  {
    label: 'blackout_dates table',
    sql: `SELECT 1 FROM information_schema.tables WHERE table_name = 'blackout_dates'`,
  },
  {
    label: 'waitlist_entries table',
    sql: `SELECT 1 FROM information_schema.tables WHERE table_name = 'waitlist_entries'`,
  },
  {
    label: 'refund_records table',
    sql: `SELECT 1 FROM information_schema.tables WHERE table_name = 'refund_records'`,
  },
  {
    label: 'users.totp_enabled column',
    sql: `SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'totp_enabled'`,
  },
  {
    label: 'booking_drafts table',
    sql: `SELECT 1 FROM information_schema.tables WHERE table_name = 'booking_drafts'`,
  },
];

(async () => {
  let allGood = true;
  for (const check of CHECKS) {
    try {
      const { rows } = await pool.query(check.sql);
      if (rows.length) {
        console.log(`✅ ${check.label}`);
      } else {
        console.log(`❌ ${check.label} — NOT FOUND`);
        allGood = false;
      }
    } catch (err) {
      console.log(`❌ ${check.label} — error checking: ${err.message}`);
      allGood = false;
    }
  }
  console.log(allGood ? '\nAll checks passed.' : '\nSome checks failed — run npm run db:migrate and retry.');
  await pool.end();
  process.exitCode = allGood ? 0 : 1;
})();
