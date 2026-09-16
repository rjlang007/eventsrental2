// Directory: scripts/restore-test.js
//
// Windows-friendly counterpart to scripts/restore-test.sh (which needs
// bash/WSL/Git Bash and won't run in plain PowerShell). Restores the most
// recent backup produced by scripts/backup.js into a scratch database, so
// you can confirm a backup is actually valid WITHOUT touching production
// data. Requires pg_restore... actually backup.js uses plain-text pg_dump
// (-f, no -Fc), so this uses psql to replay it, same as the .sh version.
//
// Requires a TEST_DATABASE_URL pointing at a throwaway database, separate
// from DATABASE_URL - e.g. create one once with:
//   psql $env:DATABASE_URL -c "CREATE DATABASE rental_system_test;"
// then set TEST_DATABASE_URL to that database's connection string.
//
// Usage:
//   $env:TEST_DATABASE_URL = "postgresql://postgres:PASSWORD@localhost:5432/rental_system_test"
//   node scripts/restore-test.js
//   node scripts/restore-test.js backups\rental_system_2026-08-22T10-00-00.sql   (explicit file)

require('dotenv').config();
const { exec } = require('child_process');
const path = require('path');
const fs = require('fs');

const BACKUP_DIR = path.join(__dirname, '..', 'backups');

function parseDbUrl(url) {
  const match = url.match(/postgresql:\/\/([^:]+):([^@]+)@([^:]+):(\d+)\/(.+)/);
  if (!match) throw new Error('Could not parse TEST_DATABASE_URL');
  const [, user, password, host, port, database] = match;
  return { user, password, host, port, database };
}

function latestBackupFile() {
  if (!fs.existsSync(BACKUP_DIR)) return null;
  const files = fs
    .readdirSync(BACKUP_DIR)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => ({ f, time: fs.statSync(path.join(BACKUP_DIR, f)).mtime }))
    .sort((a, b) => b.time - a.time);
  return files[0] ? path.join(BACKUP_DIR, files[0].f) : null;
}

async function main() {
  if (!process.env.TEST_DATABASE_URL) {
    console.error('Set TEST_DATABASE_URL to a scratch database before running this (never point it at production).');
    process.exitCode = 1;
    return;
  }
  if (process.env.TEST_DATABASE_URL === process.env.DATABASE_URL) {
    console.error('TEST_DATABASE_URL is identical to DATABASE_URL - refusing to run (this would restore over production).');
    process.exitCode = 1;
    return;
  }

  const backupFile = process.argv[2] || latestBackupFile();
  if (!backupFile || !fs.existsSync(backupFile)) {
    console.error('No backup file found. Run "node scripts/backup.js" first, or pass a path explicitly.');
    process.exitCode = 1;
    return;
  }

  const { user, password, host, port, database } = parseDbUrl(process.env.TEST_DATABASE_URL);
  const env = { ...process.env, PGPASSWORD: password };
  const cmd = `psql -U ${user} -h ${host} -p ${port} -d ${database} -f "${backupFile}"`;

  console.log(`[restore-test] Restoring ${backupFile} into ${database} ...`);
  exec(cmd, { env }, (err, stdout, stderr) => {
    if (stdout) console.log(stdout);
    if (stderr) console.error(stderr);
    if (err) {
      console.error('[restore-test] FAILED:', err.message);
      process.exitCode = 1;
      return;
    }
    console.log('[restore-test] Restore complete. Spot-check a few tables, e.g.:');
    console.log(`  psql $env:TEST_DATABASE_URL -c "SELECT count(*) FROM bookings;"`);
    console.log(`  psql $env:TEST_DATABASE_URL -c "SELECT count(*) FROM earnings;"`);
  });
}

main();
