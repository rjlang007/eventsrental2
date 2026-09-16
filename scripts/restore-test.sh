#!/usr/bin/env bash
# Section 6: "Test restoring a backup at least once before going live."
#
# Restores the most recent backup into a throwaway database so you can
# confirm the backup is actually valid, WITHOUT touching production data.
# Run this periodically (e.g. monthly) - a backup you've never restored
# is not a verified backup.
#
# Usage: ./scripts/restore-test.sh [path_to_backup.sql.gz]
# Requires a TEST_DATABASE_URL pointing at a scratch database, separate
# from DATABASE_URL.

set -euo pipefail

if [ -z "${TEST_DATABASE_URL:-}" ]; then
  echo "Set TEST_DATABASE_URL to a scratch database before running this (never point it at production)." >&2
  exit 1
fi

BACKUP_DIR="$(dirname "$0")/../backups"
BACKUP_FILE="${1:-$(ls -t "$BACKUP_DIR"/rental-system-*.sql.gz 2>/dev/null | head -1)}"

if [ -z "$BACKUP_FILE" ] || [ ! -f "$BACKUP_FILE" ]; then
  echo "No backup file found. Run scripts/backup.sh first, or pass a path explicitly." >&2
  exit 1
fi

echo "Restoring $BACKUP_FILE into TEST_DATABASE_URL ..."
gunzip -c "$BACKUP_FILE" | psql "$TEST_DATABASE_URL"

echo "Restore complete. Spot-check a few tables, e.g.:"
echo "  psql \"\$TEST_DATABASE_URL\" -c 'SELECT count(*) FROM bookings;'"
echo "  psql \"\$TEST_DATABASE_URL\" -c 'SELECT count(*) FROM earnings;'"
