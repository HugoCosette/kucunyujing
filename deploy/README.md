# 部署到阿里云 ECS（服务器版）

> 目标：`dist` 静态资源 + Node 服务（127.0.0.1:3000）+ Nginx 反代，一条命令安装、重复执行即升级。
> 数据（SQLite / 快照 / 明细湖）都在 `/opt/kucun/data`，升级不会动它。

## 0. 一次性准备

**ECS**：2 vCPU / 3.5 GB（无 swap 也能跑，导入时内存峰值在浏览器端）。Alibaba Cloud Linux 3 或 CentOS Stream 8+。

```bash
# Node 24（服务端用 node:sqlite，必须 >= 24）
curl -fsSL https://rpm.nodesource.com/setup_24.x | bash -
dnf install -y nodejs nginx tar curl

# 安全组：只放 80 / 443；3000 只监听 127.0.0.1，不要对外开放
```

域名/备案可以稍后补：先用 `http://8.166.117.48/` 也能登录使用。

## 1. 本机打包

```powershell
cd D:\Ghaniyy\Code\Demo\网布表格\kucunyujing1.1
powershell -ExecutionPolicy Bypass -File deploy/build.ps1
```

产物：`deploy/out/kucun-<时间戳>.tar.gz`，包含：

```text
dist/          前端（server 模式构建，base=/）
server/        服务端代码 + node_modules（只有 fastify）+ seed/（内置种子 9.3 MB）
deploy/        install.sh / nginx.conf / kucun.service / backup.sh
```

> 打包脚本会排除 `server/data`，**不会**把你本机的开发库带上服务器。

## 2. 上传并安装

```bash
# 本机
scp deploy/out/kucun-20261211-2212.tar.gz root@8.166.117.48:/tmp/

# 服务器
ssh root@8.166.117.48
# 把仓库里的 deploy/install.sh 也传上去（或直接用 scp 传）
bash /tmp/install.sh /tmp/kucun-20261211-2212.tar.gz
```

`install.sh` 做 7 件事：检查 Node ≥ 24 → 建 `kucun` 用户和 `/opt/kucun/{app,data,backups}` → 解包 → 首次生成 `server/.env` → 装 systemd 并启动 → 装 Nginx 站点（含 SSE 关缓冲、SELinux 放行、firewalld 放行）→ 健康检查。

## 3. 建账号

**批量铺开（推荐）**：`ensure-users.mjs` 会自己读 `server/.env`，所以在 `/opt/kucun/app` 下直接跑就落到生产库（`/opt/kucun/data/kucun.db`）：

```bash
cd /opt/kucun/app
# admin1 … admin10，统一初始密码 beihuo；已存在的账号会重置密码并启用，可重复跑
sudo -u kucun node --disable-warning=ExperimentalWarning server/scripts/ensure-users.mjs \
  --range admin1-10 --password beihuo
# 顺手把名单以外的账号停用（踢下线）：加 --disable-others
# 只想看计划不写库：加 --dry-run
```

**单个账号 / 找回密码**：`create-admin.mjs` 不读 `.env`，必须显式给 `DATA_DIR`（否则会写到 `server/data` 里的另一份空库）：

```bash
cd /opt/kucun/app
sudo -u kucun env DATA_DIR=/opt/kucun/data DB_PATH=/opt/kucun/data/kucun.db \
  node --disable-warning=ExperimentalWarning server/scripts/create-admin.mjs --username admin --name 管理员
# 交互输入密码（≥12 位）
```

> 网页「账号管理」里新建 / 重置密码要求 ≥ 6 位；`ensure-users.mjs --password` 是按传入值直接写库，
> 所以可以用较短的统一初始密码，建议各人首次登录后在右上角账号菜单里改成自己的密码。

## 4. 首次访问

打开 `http://8.166.117.48/` → 登录 → 主面板应直接是 **22,328 个 SKU、数据日 2026-12-02、明细湖 16 个月**（空库启动时自动装入内置种子）。

> 想在服务器上「重来一次」：登录后 配置板块 → 数据 → 本机数据存储 → 清空。
> 清空会自动重新装回种子，两端都会重载。

## 5. 域名 + HTTPS

```bash
# 1) 把 PUBLIC_ORIGIN 改成正式地址
vi /opt/kucun/app/server/.env     # PUBLIC_ORIGIN=https://kucun.example.com
systemctl restart kucun

# 2) 证书（certbot 会自动改 nginx 配置）
dnf install -y certbot python3-certbot-nginx
certbot --nginx -d kucun.example.com
```

改完域名后 `server_name` 由 certbot 处理；非 GET 请求的 Origin 校验依赖 `PUBLIC_ORIGIN`，务必同步。

## 6. 备份

```bash
cp /opt/kucun/app/deploy/backup.sh /opt/kucun/backup.sh
chmod +x /opt/kucun/backup.sh
crontab -e   # 加一行：
# 30 2 * * * /opt/kucun/backup.sh >> /var/log/kucun-backup.log 2>&1
```

备份内容：数据库用 `VACUUM INTO` 生成一致副本（不用停服务）、`snapshots/ledger/dictionary/split-source` 打包，保留 14 天，放 `/opt/kucun/backups`。

## 7. 升级发版

```powershell
powershell -ExecutionPolicy Bypass -File deploy/build.ps1
scp deploy/out/kucun-<新版本>.tar.gz root@8.166.117.48:/tmp/
```

```bash
bash /tmp/install.sh /tmp/kucun-<新版本>.tar.gz   # 幂等：只换代码，不动 data 与 .env
```

回滚：服务器上留一份上一个包，`bash /tmp/install.sh /tmp/kucun-<旧版本>.tar.gz` 即可。

## 8. 停用 GitHub Pages

线上页面现在由 `main` 分支的 Pages 工作流发布（**只应发布单机版到步骤 1**）。服务器版上线后二选一：

- 仓库 Settings → Pages → Source 改成 None；或
- 改 `.github/workflows/deploy-pages.yml`，把 `on: push` 改成只能手动 `workflow_dispatch`。

## 9. 常见问题

| 现象 | 处理 |
| --- | --- |
| 打开页面 502 | `systemctl status kucun`；`journalctl -u kucun -n 100`；确认 3000 在监听：`ss -lntp \| grep 3000` |
| 登录报 403 来源不合法 | `.env` 里的 `PUBLIC_ORIGIN` 与浏览器地址不一致（含协议/端口），改完 `systemctl restart kucun` |
| 导入大文件 413 | `nginx.conf` 的 `client_max_body_size 300m` 没生效，`nginx -t && systemctl reload nginx` |
| 实时同步不动（别人改了看不到） | Nginx 没关缓冲：确认 `deploy/nginx.conf` 里 `/api/v1/events` 那段存在；浏览器 F12 看 EventSource 是否 200 且长连接 |
| 服务起不来，日志有 `node:sqlite` 相关错误 | Node 版本 < 24 |
| SELinux 拦反代 | `setsebool -P httpd_can_network_connect 1` |

## 10. 目录速查

```text
/opt/kucun/app/          代码（可整体替换）
/opt/kucun/app/server/.env   配置（首次生成，升级不动）
/opt/kucun/app/server/seed/  内置种子（随包发布）
/opt/kucun/data/         数据库 + 快照 + 明细湖 + 字典（必须备份）
/opt/kucun/backups/      备份产物
```
