#!/bin/bash
# 服务端备份：SQLite 用 VACUUM INTO（在线、一致性快照）+ 快照/分片文件打包
# 安装：cp deploy/backup.sh /opt/kucun/backup.sh && chmod +x /opt/kucun/backup.sh
# 定时：crontab -e  →  30 2 * * * /opt/kucun/backup.sh >> /var/log/kucun-backup.log 2>&1
set -euo pipefail

APP_DIR=/opt/kucun/app/server
DATA_DIR=/opt/kucun/data
BACKUP_DIR=/opt/kucun/backups
KEEP_DAYS=14
STAMP=$(date +%Y%m%d-%H%M%S)
NODE=$(command -v node || echo /usr/bin/node)

mkdir -p "$BACKUP_DIR"

# 1) 数据库：VACUUM INTO 生成一致副本，不用停服务
DB_SRC="${DB_PATH:-$DATA_DIR/kucun.db}"
DB_OUT="$BACKUP_DIR/kucun-$STAMP.db"
DB_SRC="$DB_SRC" DB_OUT="$DB_OUT" "$NODE" --disable-warning=ExperimentalWarning -e '
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync(process.env.DB_SRC, { readOnly: true })
db.exec(`VACUUM INTO ${JSON.stringify(process.env.DB_OUT)}`)
db.close()
'

# 2) 文件：快照 / 明细湖分片 / 字典
FILES_OUT="$BACKUP_DIR/files-$STAMP.tar.gz"
tar -czf "$FILES_OUT" -C "$DATA_DIR" \
  --exclude='*.tmp' \
  snapshots ledger dictionary split-source 2>/dev/null || true

# 3) 清理过期备份
find "$BACKUP_DIR" -name 'kucun-*.db' -mtime +$KEEP_DAYS -delete
find "$BACKUP_DIR" -name 'files-*.tar.gz' -mtime +$KEEP_DAYS -delete

echo "$(date '+%F %T') backup ok: $(du -sh "$DB_OUT" "$FILES_OUT" 2>/dev/null | tr '\n' ' ')"
