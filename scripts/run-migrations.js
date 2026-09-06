// scripts/run-migrations.js
//
// Runs db/migrations/*.sql files directly against DATABASE_URL, reusing the
// same pg pool config as the rest of the app (db/pool.js), which already
// loads DATABASE_URL from .env via dotenv. This exists specifically to avoid
// psql + shell env-var quoting issues (e.g. PowerShell's $env: syntax vs
// bash's $VAR, multi-line paste concatenation, etc.) — this script only
// needs `node`, nothing else.
//
// Usage:
//   node scripts/run-migrations.js                 -> runs ALL migrations in db/migrations, in filename order
//   node scripts/run-migrations.js 028 034          -> runs only migrations numbered 028 through 034 (inclusive)
//   node scripts/run-migrations.js 034              -> runs only migration 034
//
// Safe to re-run: most migrations in this project use IF NOT EXISTS guards,
// so re-applying an already-applied migration is a no-op. For the few older
// migration files that DON'T use IF NOT EXISTS, this script recognizes
// Postgres "already exists" error codes (duplicate_table, duplicate_column,
// duplicate_object) and treats them as "already applied — skipping" instead
// of a hard failure, so one already-applied file won't block the rest.

const fs = require('fs');
const path = require('path');
const pool = require('../db/pool');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'db', 'migrations');

// Postgres error codes that mean "this thing already exists" — safe to skip.
const ALREADY_EXISTS_CODES = new Set([
  '42710', // duplicate_object
  '42P07', // duplicate_table
  '42701', // duplicate_column
  '42P16', // invalid_table_definition (some duplicate-constraint cases)
]);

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
    process.stdout.write(`-> ${file} ... `);
    try {
      await pool.query(sql);
      console.log('OK');
      applied++;
    } catch (err) {
      if (ALREADY_EXISTS_CODES.has(err.code)) {
        console.log(`already applied, skipping (${err.code})`);
        skipped++;
      } else {
        console.log('FAILED');
        console.error(`   ${err.message}`);
        failed++;
        // Stop on a real, unexpected error rather than silently continuing
        // through the rest of the migrations in an unknown schema state.
        break;
      }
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
