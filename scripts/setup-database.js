// Initializes a fresh database, then applies all numbered migrations.
// Existing deployments should use `npm run db:migrate` instead.
const fs = require('fs');
const path = require('path');
const pool = require('../db/pool');

const root = path.join(__dirname, '..');
const migrationsDir = path.join(root, 'db', 'migrations');

async function main() {
  await pool.query(fs.readFileSync(path.join(root, 'db', 'schema.sql'), 'utf8'));
  await pool.query(fs.readFileSync(path.join(root, 'db', 'seed.sql'), 'utf8'));
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMP NOT NULL DEFAULT now()
    )
  `);

  const files = fs.readdirSync(migrationsDir)
    .filter((file) => /^\d{3}_.*\.sql$/.test(file))
    .sort();

  for (const file of files) {
    const { rows } = await pool.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [file]);
    if (rows.length) {
      console.log(`-> ${file} already applied`);
      continue;
    }
    await pool.query('BEGIN');
    try {
      await pool.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
      await pool.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
      await pool.query('COMMIT');
      console.log(`-> ${file} applied`);
    } catch (err) {
      await pool.query('ROLLBACK');
      throw new Error(`${file}: ${err.message}`);
    }
  }
  console.log(`Database setup complete. Applied ${files.length} migration file(s) or confirmed them already.`);
}

main()
  .catch((err) => {
    console.error('Database setup failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
