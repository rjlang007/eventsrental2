// Central PostgreSQL connection pool.
// All queries in the app go through this - never open ad-hoc connections.
const { Pool } = require('pg');
require('dotenv').config();

// Hosted Postgres providers (Supabase, Railway, Neon, etc.) require an SSL
// connection. A plain "localhost" DATABASE_URL doesn't need it. Rather than
// making every developer remember to set this by hand, detect it from the
// connection string itself.
const isLocal = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isLocal ? false : { rejectUnauthorized: false },
  // Keep pool modest - this is a small, single-operator system, not high-traffic.
  max: 10,
  idleTimeoutMillis: 30000,
});

pool.on('error', (err) => {
  // Don't crash the whole app on an idle client error - log and move on.
  console.error('Unexpected error on idle PostgreSQL client', err);
});

module.exports = pool;