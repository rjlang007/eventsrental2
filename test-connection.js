const pool = require('./db/pool');

(async () => {
  try {
    const result = await pool.query('SELECT version(), current_database() AS db, NOW() AS server_time');
    console.log('Connected via app config:');
    console.log(result.rows[0]);
  } catch (err) {
    console.error('Connection failed:', err.message);
  } finally {
    await pool.end();
  }
})();