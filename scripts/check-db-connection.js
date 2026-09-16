// Quick DB connectivity check - replaces the old check-connection.js /
// test-connection.js / test-db.js (three overlapping scripts that did
// nearly the same thing). Run with: node scripts/check-db-connection.js
//
// Uses the same pool config as the running app (db/pool.js), so a
// successful run here means the app itself will be able to connect too -
// not just that *a* connection string works.
require('dotenv').config();
const pool = require('../db/pool');

(async () => {
  try {
    const { rows } = await pool.query(
      `SELECT current_database() AS db, version() AS version, NOW() AS server_time`
    );
    console.log('✅ Database connection OK');
    console.log(rows[0]);

    const { rows: userCount } = await pool.query('SELECT COUNT(*) AS count FROM users');
    console.log(`Users table reachable - ${userCount[0].count} row(s).`);
  } catch (err) {
    console.error('❌ Database connection FAILED');
    console.error(err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
