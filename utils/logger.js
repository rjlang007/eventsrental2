// Directory: utils/logger.js
//
// Lightweight structured logger — no new dependency required. Replaces
// scattered console.error() calls with consistent, timestamped, greppable
// log lines, and writes errors to a rotating daily file so failures are
// traceable after the fact (not just lost in a terminal that's since closed).
//
// Usage:
//   const logger = require('../utils/logger');
//   logger.info('Booking created', { bookingId: 42 });
//   logger.error('Payment webhook failed', { bookingId: 42, error: err.message });

const fs = require('fs');
const path = require('path');

const LOG_DIR = path.join(__dirname, '..', 'logs');
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

function currentLogFile() {
  const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  return path.join(LOG_DIR, `${date}.log`);
}

function write(level, message, meta = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...meta,
  };
  const line = JSON.stringify(entry);

  // Still print to console for local dev visibility.
  (level === 'error' ? console.error : console.log)(line);

  // Persist errors and warnings to disk — info-level stays console-only
  // to avoid bloating log files with routine traffic.
  if (level === 'error' || level === 'warn') {
    fs.appendFile(currentLogFile(), line + '\n', (err) => {
      if (err) console.error('[logger] Failed to write to log file:', err.message);
    });
  }
}

module.exports = {
  info: (message, meta) => write('info', message, meta),
  warn: (message, meta) => write('warn', message, meta),
  error: (message, meta) => write('error', message, meta),
};