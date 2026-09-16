// Directory: scripts/backup.js
//
// Automated PostgreSQL backup via pg_dump, with rotation (keeps the last
// N backups, deletes older ones automatically so disk doesn't fill up).
// Requires pg_dump to be on your PATH - you already confirmed this works
// (psql --version succeeded), so pg_dump should be right next to it.
//
// Run manually:
//   node scripts/backup.js
// Automate on Windows via Task Scheduler (daily, e.g. 2 AM):
//   Program: node
//   Arguments: scripts/backup.js
//   Start in: C:\Users\randa\OneDrive\Documents\Systems\TablesChairs

require('dotenv').config();
const { exec } = require('child_process');
const path = require('path');
const fs = require('fs');

const BACKUP_DIR = path.join(__dirname, '..', 'backups');
const KEEP_LAST_N = 14; // ~2 weeks of daily backups

function parseDbUrl(url) {
  const match = url.match(/postgresql:\/\/([^:]+):([^@]+)@([^:]+):(\d+)\/(.+)/);
  if (!match) throw new Error('Could not parse DATABASE_URL');
  const [, user, password, host, port, database] = match;
  return { user, password, host, port, database };
}

function runBackup() {
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });

  const { user, password, host, port, database } = parseDbUrl(process.env.DATABASE_URL);
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(BACKUP_DIR, `${database}_${timestamp}.sql`);

  // Password passed via env var (PGPASSWORD) rather than the command line,
  // so it doesn't show up in process listings or shell history.
  const env = { ...process.env, PGPASSWORD: password };
  const cmd = `pg_dump -U ${user} -h ${host} -p ${port} -d ${database} -f "${outFile}"`;

  console.log(`[backup] Starting backup to ${outFile}`);
  exec(cmd, { env }, (err, stdout, stderr) => {
    if (err) {
      console.error('[backup] FAILED:', err.message);
      process.exitCode = 1;
      return;
    }
    console.log('[backup] Success.');
    rotateOldBackups();
  });
}

function rotateOldBackups() {
  const files = fs
    .readdirSync(BACKUP_DIR)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => ({ f, time: fs.statSync(path.join(BACKUP_DIR, f)).mtime }))
    .sort((a, b) => b.time - a.time);

  const toDelete = files.slice(KEEP_LAST_N);
  for (const { f } of toDelete) {
    fs.unlinkSync(path.join(BACKUP_DIR, f));
    console.log(`[backup] Rotated out old backup: ${f}`);
  }
}

runBackup();