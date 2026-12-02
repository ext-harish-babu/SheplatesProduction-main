#!/usr/bin/env bash
# Nightly backup of the self-hosted database and uploaded files. The hosted Supabase kept backups for you; now this does.
# Install:  cp backup.sh /opt/sheplates/backup.sh && crontab -e   ->   30 2 * * *  /opt/sheplates/backup.sh >> /var/log/sheplates-backup.log 2>&1
# Copy /var/backups/sheplates somewhere OFF this server as well (a second server or object storage), or one failure loses everything.
set -euo pipefail
DEST="${BACKUP_DIR:-/var/backups/sheplates}"; KEEP_DAYS="${KEEP_DAYS:-14}"
SB="${SUPABASE_DIR:-/opt/sheplates/supabase}"
mkdir -p "$DEST"; chmod 700 "$DEST"; ts=$(date +%F-%H%M)
docker exec supabase-db pg_dump -U supabase_admin -d postgres -Fc --exclude-schema=_realtime --exclude-schema=_analytics --exclude-schema=supabase_functions > "$DEST/db-$ts.dump"
if [ -d "$SB/volumes/storage" ]; then tar -C "$SB/volumes" -czf "$DEST/storage-$ts.tar.gz" storage; fi
cp "$SB/.env" "$DEST/supabase-env-$ts.bak"; chmod 600 "$DEST"/*
find "$DEST" -type f -mtime +"$KEEP_DAYS" -delete
echo "$(date -Is) backup ok: $(ls -1 "$DEST" | wc -l) files, $(du -sh "$DEST" | cut -f1)"
