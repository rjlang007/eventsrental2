require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

pool.query('SELECT 1')
  .then(() => {
    console.log('✅ Database connection SUCCESS');
    return pool.query('SELECT email FROM users');
  })
  .then((res) => {
    console.log('Existing user emails in DB:');
    res.rows.forEach((r) => console.log(' -', r.email));
    process.exit(0);
  })
  .catch((err) => {
    console.log('❌ Database connection FAILED');
    console.error(err.message);
    process.exit(1);
  });
