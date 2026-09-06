#!/usr/bin/env bash
# Section 6: "Automated daily PostgreSQL backups (pg_dump cron to cloud storage)."
#
# Dumps the database to a timestamped, compressed file and keeps the last
# 30 days locally. Wire the upload step at the bottom to whatever object
# storage you're already using for uploads/ (S3-compatible bucket, etc.)
# so backups don't live only on the same disk as the database.
#
# Usage: ./scripts/backup.sh
# Cron (daily at 2am): 0 2 * * * /path/to/rental-system/scripts/backup.sh >> /var/log/rental-backup.log 2>&1

set -euo pipefail

# Load DATABASE_URL from .env if not already in the environment.
if [ -z "${DATABASE_URL:-}" ] && [ -f "$(dirname "$0")/../.env" ]; then
  export $(grep -v '^#' "$(dirname "$0")/../.env" | xargs)
fi

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is not set — aborting backup." >&2
  exit 1
fi

BACKUP_DIR="$(dirname "$0")/../backups"
mkdir -p "$BACKUP_DIR"

TIMESTAMP=$(date +%Y-%m-%d_%H%M%S)
BACKUP_FILE="$BACKUP_DIR/rental-system-$TIMESTAMP.sql.gz"

echo "Backing up database to $BACKUP_FILE ..."
pg_dump "$DATABASE_URL" | gzip > "$BACKUP_FILE"
echo "Backup complete: $(du -h "$BACKUP_FILE" | cut -f1)"

# Keep only the last 30 days of local backups.
find "$BACKUP_DIR" -name "rental-system-*.sql.gz" -mtime +30 -delete

# --- Optional: upload to S3-compatible object storage ---
# Uncomment and configure once you've chosen a provider (matches Section 6's
# recommendation to keep file storage off the database host):
#
# aws s3 cp "$BACKUP_FILE" "s3://your-bucket/backups/" --endpoint-url "$S3_ENDPOINT"

echo "Done."
