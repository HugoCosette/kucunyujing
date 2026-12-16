# server —— 服务端

布料备货决策系统的服务端：Fastify 5 + Node 内置 `node:sqlite`（WAL）。**零原生依赖**，不需要 node-gyp / 编译 better-sqlite3。

- 只监听 `127.0.0.1:3000`，公网入口永远是 Nginx（见 [需求文档2.0 §8](../docs/需求文档/需求文档2.0服务器版本改造.md)）。
- 与前端同仓库、独立 npm 包：前端 `npm ci` 不受影响，服务器上只装这一份依赖。
- 表结构在 `migrations/*.sql`，启动时按文件名顺序增量执行，执行记录在 `schema_migrations`。

## 本地开发

```bash
cd server
npm install                       # 只有 fastify
npm run create-admin -- --username admin --name "管理员"   # 交互输入密码（≥12 位）
npm run dev                       # 127.0.0.1:3000，库在 server/data/dev.db
npm run check                     # 接口自检（node:test + fastify.inject，用临时目录）
```

前端联调（仓库根目录一条命令，前后端一起起）：

```bash
npm run dev          # 同时起服务端(3000) + 服务端模式前端(5173)，自动开浏览器
npm run dev:local    # 只起本机模式前端（IndexedDB，不连服务端）
```

也可以分开跑：`npm run dev:server` + `npm run dev:web`（两者等价于 `npm run dev` 的两半）。

Vite 会把 `/api` 反代到 `127.0.0.1:3000`。首次访问会跳登录页（`LoginView`，未登录只挂登录页），登录后整页重开；没有账号时用 `npm run create-admin -- --username admin --name "管理员"` 建。`local` 模式仍是默认（不加 `VITE_DATA_MODE` 时走本机 IndexedDB），服务端模式通过 `VITE_DATA_MODE=server` 切换。

## 配置（环境变量）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | 只监听本机 |
| `DATA_DIR` | `server/data` | 快照 / 明细湖 / 字典 / 上传 / 归档的根 |
| `DB_PATH` | `<DATA_DIR>/dev.db` | SQLite 文件 |
| `PUBLIC_ORIGIN` | 空 | 生产必填，非 GET 请求按它校验 Origin |
| `SESSION_DAYS` | `7` | 会话有效期（创建时固定到期，`last_seen_at` 只记在线） |
| `SECURE_COOKIES` | 生产为 true | HTTPS 下给 Cookie 加 `Secure` |
| `LOG_LEVEL` | `info` | 日志级别 |
| `WORKSPACE_ID` / `WORKSPACE_NAME` | `default` / 默认工作区 | 本期只有一个工作区 |
| `BODY_LIMIT` | 256 MB | 请求体上限（与 Nginx `client_max_body_size` 对齐） |

## 已实现

- **认证与会话**：`POST /api/v1/auth/login`、`POST /api/v1/auth/logout`、`GET /api/v1/auth/me`、`POST /api/v1/auth/password`；scrypt 加盐哈希、会话表只存 token 哈希、1 分钟 5 次限流 + 连续失败 10 次锁 15 分钟、非 GET 校验 Origin、登录 / 改密 / 失败都记审计。
- **账号管理**：`GET/POST /api/v1/users`、`PATCH /api/v1/users/:id`（改名 / 停用启用 / 重置密码）；停用或重置密码立即注销该账号全部会话，不能停用自己或最后一个可用账号；批量脚本 `scripts/ensure-users.mjs`。
- **读接口**：`GET /api/v1/bootstrap`（工作区 / 当前快照 / 文档含组装好的 `purchaseOrders` / 计划 / 草稿 / 明细湖索引 / 快照列表 / 手工层）、`GET /documents/:key`、`GET /plans?since=`、`GET /drafts`、`GET /orders`、`GET /snapshots`、`GET /snapshots/:id`（gzip 流）、`GET /ledger`、`GET /ledger/:month`、`GET /manual-skus`。
- **写接口**：`PATCH /plans`（按 SKU 合并 + 撤销栈）、`POST /plans/:skuId/undo`、`PUT/DELETE /drafts/:skuId`、`POST /order-batches`（服务端发号 `PO-YYYYMMDD-NN` + 幂等键）、`PATCH /orders/:id`、`POST /orders/:id/cancel`、`POST /orders/:id/receipts`、`PATCH /orders/:id/receipts/:receiptId`（void / restore / remove）、`DELETE /orders/:id`、`DELETE /order-batches/:batchId`、`PUT /documents/:key`（白名单）、`POST/DELETE /manual-skus`、`POST /snapshots/active`、`POST /workspace/active-snapshot`、`DELETE /snapshots/:id`、`POST /workspace/reset`；每次写都记 `audit_log` 并广播 SSE，危险操作走 `requireDangerPassword`。
- **导入（原子提交 + 导入锁）**：`GET/POST/DELETE /api/v1/imports/lock`（10 分钟 TTL，同工作区互斥）；`POST /api/v1/imports` 一次提交快照（base64 gzip）+ 明细湖分片 + 导入状态 + 分表快照 + 自动作废；文件先 `tmp → fsync → rename` 再进 SQLite 事务，失败整体回滚；同 hash 复用快照、同幂等键不重复建；`keepFrom` 裁剪 16 个月以外的分片；成功后 `fact_version + 1` 并广播 `fact`。前端已接入（`src/data/importCommit.js`）。
- **实时同步**：`GET /api/v1/events`（SSE），断线重连带 `Last-Event-ID`，落后超过 100 条发 `sync`；客户端 `src/data/serverSync.js` 整份重拉 bootstrap。
- **审计**：`GET /api/v1/audit`（分页 + 服务端筛选，默认 50 上限 200，动作选项随响应返回）；审计只读，不提供删除接口。
- **备份 / 恢复**：`GET /api/v1/admin/export`（与单机版「导出全部数据」同一格式 + 手工层）、`POST /api/v1/admin/restore-transfer`（需 danger password，先落文件再单事务替换，账号 / 会话 / 审计 / 内置种子快照保留）。
- **内置种子**：`server/seed/`（`seed.json` + 快照 + 16 个月湖）在空库启动和清空之后自动装入（`server/seed.js#installSeed`）；已有数据时绝不覆盖。重建方式见 [`seed/README.md`](./seed/README.md)。
- **健康检查**：`GET /api/v1/health`、`GET /api/v1/health/ready`。

除 `GET /health`、登录 / 退出与 `/auth/me` 外，其余接口都要求已登录（Cookie 会话）。接口与表结构的完整口径见 [docs/specs/服务端部署与多人协作.md](../docs/specs/服务端部署与多人协作.md) 与 [数据持久化方案.md](../docs/specs/数据持久化方案.md)。

## 前端怎么连

| 场景 | 命令 |
| --- | --- |
| 本机模式（单机版 / 只改 UI） | `npm run dev:local` |
| 服务端模式（登录 + 联调） | `npm run dev`（同时起 `dev:server` + `dev:web`；读 `.env.server`，`/api` 走 Vite 代理） |
| 服务器版构建 | `npm run build:server`（base `/`，`VITE_DATA_MODE=server`） |
| 接口自检 | `npm run test:server`（即 `cd server && npm run check`，node:test + fastify.inject，临时目录） |

## 部署

线上目标形态是 Nginx（静态 `dist/`）→ Node（只监听 `127.0.0.1:3000`）→ SQLite + 数据文件，完整步骤见 [deploy/README.md](../deploy/README.md)：`deploy/build.ps1` 打包、`deploy/install.sh` 幂等安装、`deploy/backup.sh` 备份、`deploy/kucun.service` / `deploy/nginx.conf` 运行配置。
