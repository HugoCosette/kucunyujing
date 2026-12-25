#!/usr/bin/env bash
# 服务器端一键更新脚本 —— 只操作我们自己的 /opt/kucun 和 kucun-* 容器
# 用法：bash /opt/kucun/update.sh [--code|--data|--all]
#   --code  只更新前后端代码（默认），保留服务器现有数据与账号
#   --data  用刚上传的 /tmp/kucun-data.tar.gz 覆盖 /opt/kucun/data
#   --all   代码和数据一起更新（只停机一次）
set -euo pipefail

APP_DIR=/opt/kucun/app
DATA_DIR=/opt/kucun/data
BK_DIR=/opt/kucun/backups
NET=kucun-net
API_IMAGE=kucun-api:2.1
ORIGIN=http://8.166.117.48:8088
CODE_PKG=/tmp/kucun-code.tar.gz
DATA_PKG=/tmp/kucun-data.tar.gz
MODE="${1:---code}"

case "$MODE" in
  --code|--data|--all) ;;
  *) echo "用法: bash /opt/kucun/update.sh [--code|--data|--all]" >&2; exit 1 ;;
esac

log() { echo "[$(date +%F\ %T)] $*"; }
LAST_BACKUP=""

backup_data() {
  mkdir -p "$BK_DIR"
  LAST_BACKUP="$BK_DIR/data-$(date +%Y%m%d-%H%M)"
  cp -a "$DATA_DIR/." "$LAST_BACKUP/"
  log "已备份服务器数据到 $LAST_BACKUP"
}

restore_data() {
  log "回滚：从 $LAST_BACKUP 恢复数据"
  docker stop kucun-api kucun-web >/dev/null 2>&1 || true
  rm -rf "$DATA_DIR"/* "$DATA_DIR"/.[!.]* 2>/dev/null || true
  cp -a "$LAST_BACKUP/." "$DATA_DIR/"
  chmod -R a+rwX "$DATA_DIR"
  docker start kucun-api kucun-web >/dev/null
}

prepare_code() {
  [ -f "$CODE_PKG" ] || { log "缺少 $CODE_PKG" >&2; exit 1; }
  mkdir -p "$APP_DIR"
  rm -rf "$APP_DIR/dist" "$APP_DIR/server" "$APP_DIR/deploy"
  tar -xzf "$CODE_PKG" -C "$APP_DIR" dist server deploy
  chmod -R a+rX "$APP_DIR/dist"
  cp /opt/kucun/kucun-api.Dockerfile "$APP_DIR/server/Dockerfile"
  cp /opt/kucun/kucun-api.dockerignore "$APP_DIR/server/.dockerignore"
  (cd "$APP_DIR/server" && docker build -t "$API_IMAGE" .)
  log "后端镜像 $API_IMAGE 构建完成"
}

replace_data() {
  [ -f "$DATA_PKG" ] || { log "缺少 $DATA_PKG" >&2; exit 1; }
  tar -tzf "$DATA_PKG" | grep -qx './dev.db' || {
    log "数据包内没有 dev.db，拒绝覆盖" >&2; exit 1;
  }
  backup_data
  docker stop kucun-api kucun-web >/dev/null 2>&1 || true
  # 只清空目录内容，保留目录 inode，避免 Docker bind mount 指向旧 inode
  rm -rf "$DATA_DIR"/* "$DATA_DIR"/.[!.]* 2>/dev/null || true
  tar -xzf "$DATA_PKG" -C "$DATA_DIR"
  mv "$DATA_DIR/dev.db" "$DATA_DIR/kucun.db"
  chmod -R a+rwX "$DATA_DIR"
  # Windows 本地库存反斜杠路径，Linux 下会被孤儿清理逻辑误删文件，必须规范化
  cat > /tmp/kucun-fix-paths.mjs <<'EOF'
import { db } from '/app/db.js'
for (const t of ['snapshots', 'ledger_shards']) {
  const r = db.prepare('UPDATE ' + t + " SET file_path = replace(file_path, char(92), '/')").run()
  console.log(t, 'normalized', r.changes)
}
db.close()
EOF
  docker run --rm --network none \
    -v "$DATA_DIR:/opt/kucun/data" \
    -v /tmp/kucun-fix-paths.mjs:/tmp/kucun-fix-paths.mjs:ro \
    -e DATA_DIR=/opt/kucun/data -e DB_PATH=/opt/kucun/data/kucun.db \
    -w /app "$API_IMAGE" node --disable-warning=ExperimentalWarning /tmp/kucun-fix-paths.mjs
  log "数据已替换，Windows 路径分隔符已规范化"
}

recreate_containers() {
  docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
  docker rm -f kucun-api kucun-web >/dev/null 2>&1 || true
  # 后端绝不映射宿主机端口，只在 kucun-net 内监听
  docker run -d --name kucun-api \
    --network "$NET" --restart unless-stopped \
    -v "$DATA_DIR:/opt/kucun/data" \
    -e NODE_ENV=production -e HOST=0.0.0.0 -e PORT=3000 \
    -e DATA_DIR=/opt/kucun/data -e DB_PATH=/opt/kucun/data/kucun.db \
    -e PUBLIC_ORIGIN="$ORIGIN" -e SECURE_COOKIES=false \
    -e SESSION_DAYS=7 -e WORKSPACE_ID=default -e WORKSPACE_NAME=默认工作区 \
    -e LOG_LEVEL=info "$API_IMAGE" >/dev/null
  docker run -d --name kucun-web \
    --network "$NET" --restart unless-stopped \
    -p 8088:80 \
    -v "$APP_DIR/dist:/usr/share/nginx/html:ro" \
    -v /opt/kucun/nginx.conf:/etc/nginx/conf.d/default.conf:ro \
    nginx:1.24-alpine >/dev/null
  sleep 3
  log "容器已重建：$(docker ps --filter name=kucun --format '{{.Names}}:{{.Status}}' | tr '\n' ' ')"
}

verify() {
  local orphans health original80
  orphans=$(docker logs kucun-api 2>&1 | tail -8 | grep -o '"orphanFilesRemoved":[0-9]*' | tail -1 | cut -d: -f2 || true)
  if [ -n "$orphans" ] && [ "$orphans" != "0" ]; then
    log "错误：orphanFilesRemoved=$orphans，快照/明细文件可能被清理，正在回滚数据" >&2
    [ -n "$LAST_BACKUP" ] && restore_data
    exit 1
  fi
  health=$(curl -fsS -m 10 http://127.0.0.1:8088/api/v1/health)
  original80=$(curl -s -o /dev/null -w '%{http_code}' -m 5 http://127.0.0.1/ || true)
  log "健康检查：$health"
  log "负责人 80 端口原系统：$original80（应为 200，未受影响）"
  log "完成。访问 $ORIGIN"
}

log "模式：$MODE"
case "$MODE" in
  --code)
    prepare_code
    recreate_containers
    ;;
  --data)
    replace_data
    recreate_containers
    ;;
  --all)
    prepare_code
    replace_data
    recreate_containers
    ;;
esac
verify
