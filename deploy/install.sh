#!/bin/bash
# 在 ECS 上执行（root）：安装 / 升级都跑这一个脚本，幂等。
#   sudo ./install.sh /tmp/kucun-20261211-2212.tar.gz
# 不会动 /opt/kucun/data（数据库、快照、分片、种子装出来的数据都在那里）。
set -euo pipefail

PKG="${1:-}"
if [[ -z "$PKG" || ! -f "$PKG" ]]; then
  echo "用法: sudo $0 /path/to/kucun-<版本>.tar.gz" >&2
  exit 1
fi

APP_DIR=/opt/kucun/app
DATA_DIR=/opt/kucun/data
BACKUP_DIR=/opt/kucun/backups
SERVICE=kucun

echo "== 1/7 检查 Node =="
if ! command -v node >/dev/null 2>&1; then
  echo "✗ 没找到 node。先装 Node 24："
  echo "  curl -fsSL https://rpm.nodesource.com/setup_24.x | bash - && dnf install -y nodejs"
  exit 1
fi
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [[ "$NODE_MAJOR" -lt 24 ]]; then
  echo "✗ Node 版本太低（当前 $(node -v)），服务端要用 node:sqlite，需要 >= 24"
  exit 1
fi
echo "  node $(node -v) ✓"

echo "== 2/7 用户与目录 =="
id -u kucun >/dev/null 2>&1 || useradd --system --home-dir /opt/kucun --shell /sbin/nologin kucun
mkdir -p "$APP_DIR" "$DATA_DIR" "$BACKUP_DIR"

echo "== 3/7 解包代码 =="
rm -rf "$APP_DIR/dist" "$APP_DIR/server/app.js" "$APP_DIR/server/routes" "$APP_DIR/server/migrations"
tar -xzf "$PKG" -C "$APP_DIR"
echo "  已解包到 $APP_DIR"

echo "== 4/7 首次配置 .env =="
ENV_FILE="$APP_DIR/server/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  cat > "$ENV_FILE" <<EOF
# 生产配置（首次安装生成，之后不会被覆盖）
NODE_ENV=production
HOST=127.0.0.1
PORT=3000
DATA_DIR=$DATA_DIR
DB_PATH=$DATA_DIR/kucun.db
LOG_LEVEL=info
SESSION_DAYS=7
WORKSPACE_ID=default
WORKSPACE_NAME=默认工作区
# 公网访问的地址（HTTPS 后改成 https://你的域名），用于校验非 GET 请求来源
PUBLIC_ORIGIN=http://8.166.117.48
EOF
  echo "  已生成 $ENV_FILE（记得改 PUBLIC_ORIGIN）"
else
  echo "  保留已有 $ENV_FILE"
fi

chown -R kucun:kucun /opt/kucun
chmod 750 "$DATA_DIR"

echo "== 5/7 安装 systemd 服务 =="
install -m 644 "$APP_DIR/deploy/kucun.service" /etc/systemd/system/kucun.service
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null
systemctl restart "$SERVICE"
sleep 2
if ! systemctl is-active --quiet "$SERVICE"; then
  echo "✗ 服务没起来，看日志：journalctl -u $SERVICE -n 50 --no-pager"
  exit 1
fi
echo "  服务已启动 ✓"

echo "== 6/7 安装 Nginx 站点 =="
if command -v nginx >/dev/null 2>&1; then
  install -m 644 "$APP_DIR/deploy/nginx.conf" /etc/nginx/conf.d/kucun.conf
  nginx -t && systemctl reload nginx
  # 阿里云/centos 系常见：SELinux 拦住 nginx 反代本地端口
  if command -v getenforce >/dev/null 2>&1 && [[ "$(getenforce)" != "Disabled" ]]; then
    setsebool -P httpd_can_network_connect 1 || true
  fi
  # 防火墙（firewalld 存在时）
  if systemctl is-active --quiet firewalld; then
    firewall-cmd --permanent --add-service=http >/dev/null
    firewall-cmd --permanent --add-service=https >/dev/null
    firewall-cmd --reload >/dev/null
  fi
  echo "  Nginx 已配置 ✓"
else
  echo "  ! 没装 nginx，跳过（dnf install -y nginx）"
fi

echo "== 7/7 健康检查 =="
curl -fsS http://127.0.0.1:3000/api/v1/health && echo
curl -fsS -o /dev/null -w "  nginx: HTTP %{http_code}\n" http://127.0.0.1/ || true

cat <<'TIP'

下一步（只做一次）：
  1. 建管理员账号：
     sudo -u kucun bash -c 'cd /opt/kucun/app/server && node --disable-warning=ExperimentalWarning scripts/create-admin.mjs --username admin --name 管理员'
  2. 浏览器打开 http://<公网IP>/ 用刚建的账号登录。
     空库首次启动会自动装入内置种子（22,328 个 SKU、湖 16 个月、数据日 2026-12-02）。
  3. 配好域名后：把 PUBLIC_ORIGIN 改成 https://域名，再 systemctl restart kucun；
     然后 certbot --nginx -d 域名 申请证书。
TIP
