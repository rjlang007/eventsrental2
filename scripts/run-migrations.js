// scripts/run-migrations.js
//
// Runs db/migrations/*.sql files directly against DATABASE_URL, reusing the
// same pg pool config as the rest of the app (db/pool.js), which already
// loads DATABASE_URL from .env via dotenv. This exists specifically to avoid
// psql + shell env-var quoting issues (e.g. PowerShell's $env: syntax vs
// bash's $VAR, multi-line paste concatenation, etc.) - this script only
// needs `node`, nothing else.
//
// Usage:
//   node scripts/run-migrations.js                 -> runs ALL migrations in db/migrations, in filename order
//   node scripts/run-migrations.js 028 034          -> runs only migrations numbered 028 through 034 (inclusive)
//   node scripts/run-migrations.js 034              -> runs only migration 034
//
// Applied filenames are recorded in schema_migrations, so migrations are
// skipped deliberately on later runs instead of relying on duplicate-object
// errors. Existing databases without this table are supported because the
// migration files are written with idempotent IF NOT EXISTS guards.

const fs = require('fs');
const path = require('path');
const pool = require('../db/pool');
const { containsDestructiveMigration } = require('../utils/validation');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'db', 'migrations');

function parseArgs() {
  const [fromArg, toArg] = process.argv.slice(2);
  if (!fromArg) return null; // run everything
  const from = fromArg.padStart(3, '0');
  const to = (toArg || fromArg).padStart(3, '0');
  return { from, to };
}

function fileNumber(filename) {
  return filename.slice(0, 3);
}

async function main() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMP NOT NULL DEFAULT now()
    )
  `);
  const range = parseArgs();
  let files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  if (range) {
    files = files.filter((f) => {
      const n = fileNumber(f);
      return n >= range.from && n <= range.to;
    });
  }

  if (!files.length) {
    console.log('No migration files matched. Nothing to do.');
    process.exit(0);
  }

  console.log(`Found ${files.length} migration file(s) to run:\n  ${files.join('\n  ')}\n`);

  let applied = 0;
  let skipped = 0;
  let failed = 0;

  for (const file of files) {
    const fullPath = path.join(MIGRATIONS_DIR, file);
    const sql = fs.readFileSync(fullPath, 'utf8');
    const { rows: appliedRows } = await pool.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [file]);
    if (appliedRows.length) {
      console.log(`-> ${file} already applied`);
      skipped++;
      continue;
    }
    if (containsDestructiveMigration(sql)) {
      console.log(`-> ${file} blocked (destructive migration detected)`);
      failed++;
      break;
    }

    process.stdout.write(`-> ${file} ... `);
    await pool.query('BEGIN');
    try {
      await pool.query(sql);
      await pool.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
      await pool.query('COMMIT');
      console.log('OK');
      applied++;
    } catch (err) {
      await pool.query('ROLLBACK');
      console.log('FAILED');
      console.error(`   ${err.message}`);
      failed++;
      // Stop rather than silently continuing through the rest of the
      // migrations in an unknown schema state.
      break;
    }
  }

  console.log(`\nDone. ${applied} applied, ${skipped} already applied, ${failed} failed.`);
  await pool.end();
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('Migration runner crashed:', err);
  process.exit(1);
});
