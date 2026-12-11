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

前端联调（另开一个终端，仓库根目录）：

```bash
$env:VITE_DATA_MODE='server'; $env:BROWSER='none'; npm run dev
```

Vite 会把 `/api` 反代到 `127.0.0.1:3000`。首次访问需要登录（`POST /api/v1/auth/login`）；步骤 3 之前前端还没有登录页，界面仍默认 `local` 模式。

## 配置（环境变量）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | 只监听本机 |
| `DATA_DIR` | `server/data` | 快照 / 明细湖 / 字典 / 上传 / 归档的根 |
| `DB_PATH` | `<DATA_DIR>/dev.db` | SQLite 文件 |
| `PUBLIC_ORIGIN` | 空 | 生产必填，非 GET 请求按它校验 Origin |
| `SESSION_DAYS` | `7` | 会话有效期（滑动续期） |
| `SECURE_COOKIES` | 生产为 true | HTTPS 下才有意义 |
| `WORKSPACE_ID` / `WORKSPACE_NAME` | `default` / 默认工作区 | 本期只有一个工作区 |

## 已实现（步骤 2 + 3）

- `POST /api/v1/auth/login`、`POST /auth/logout`、`GET /auth/me`：scrypt 加盐哈希、会话表只存 token 哈希、1 分钟 5 次限流 + 连续失败 10 次锁 15 分钟、Origin 校验、登录审计
- `GET /api/v1/bootstrap`：工作区 / 当前快照 / 文档（含组装好的 `purchaseOrders`）/ 计划 / 草稿 / 明细湖索引 / 快照列表
- `GET /api/v1/documents/:key`、`GET /api/v1/plans?since=`、`GET /api/v1/drafts`、`GET /api/v1/orders`
- `GET /api/v1/snapshots`、`GET /api/v1/snapshots/:id`（gzip 流）、`GET /api/v1/ledger`、`GET /api/v1/ledger/:month`
- **写接口（步骤 3）**：`PATCH /plans`（按 SKU 合并 + 撤销栈）、`PUT/DELETE /drafts/:skuId`、`POST /order-batches`（服务端发号 `PO-YYYYMMDD-NN` + 幂等键）、`PATCH /orders/:id`、`POST /orders/:id/cancel`、`POST /orders/:id/receipts`、`PATCH /orders/:id/receipts/:receiptId`（void / restore / remove）、`DELETE /orders/:id`、`DELETE /order-batches/:batchId`、`PUT /documents/:key`（白名单）；每次写都记 `audit_log` 并广播 SSE
- **实时同步（步骤 3）**：`GET /api/v1/events`，断线重连带 `Last-Event-ID`，落后超过 100 条发 `sync`
- **导入提交（步骤 4，服务端已完成）**：`POST /api/v1/imports` 一次提交快照（base64 gzip）+ 明细湖分片 + 导入状态 + 分表快照 + 自动作废；`GET /imports/lock` 查「谁在导入」；文件先 `tmp → fsync → rename` 再进 SQLite 事务，失败整体回滚；同 hash 复用快照、同幂等键不重复建；`keepFrom` 裁剪 16 个月以外的分片；成功后 `fact_version + 1` 并广播 `fact`。
- **内置种子（步骤 5A）**：`server/seed/`（快照 2.8 MB + 16 个月湖 6.5 MB）在**空库启动**和**清空之后**自动装入，于是「清空 = 回到数据日 2026-12-02 的真实状态」，两端重载后看到同一份；已有数据时绝不覆盖。重建方式见 [`seed/README.md`](./seed/README.md)。
- `GET /api/v1/health`

**客户端接线（步骤 4 剩余部分）**：Worker 目前仍在本机写分片，`importCommit` 尚未接上；接完后 `POST /imports` 才会被前端调用，导入才算真正搬到服务端。

写接口（计划 / 草稿 / 订单 / 设置）见上一节，均已接入前端。

## 前端怎么连

| 场景 | 命令 |
| --- | --- |
| 本机模式（单机版 / 只改 UI） | `npm run dev` |
| 服务端模式（登录 + 联调） | `npm run dev:server` + `npm run dev:web`（读 `.env.server`，`/api` 走 Vite 代理） |
| 服务器版构建 | `npm run build:server`（base `/`，`VITE_DATA_MODE=server`） |
