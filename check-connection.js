require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

(async () => {
  try {
    console.log('DATABASE_URL used:', process.env.DATABASE_URL);

    const dbInfo = await pool.query(
      `SELECT current_database() AS db, inet_server_addr() AS host, inet_server_port() AS port`
    );
    console.log('Connected to:', dbInfo.rows[0]);

    const cols = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'owners' ORDER BY ordinal_position`
    );
    console.log('owners columns Node sees:', cols.rows.map(r => r.column_name));
  } catch (err) {
    console.error('Error:', err.message);
  } finally {
    await pool.end();
  }
})();