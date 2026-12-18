# 布料备货决策系统（kucunyujing）

网布 / 布料的**备货与采购下单决策工具**：导入分表 → 判模式、算「需安排」→ 按缸规则拆单下单 → 追踪在途（生产中 + 今日已下单）与回仓。

Vue 3 + Vite + Element Plus + Pinia 前端 + Fastify 服务端（`server/`，Node ≥24 + 内置 `node:sqlite`），纯 JavaScript（无 TS）。两种运行形态：**服务端模式（正式形态，多人共享同一份数据）**与本机模式（单机 IndexedDB，适合单人或降级）。

## 快速开始

```bash
npm install
npm run dev          # 服务端模式：同时起后端(3000) + 前端(5173)，自动开浏览器
npm run dev:local    # 本机模式开发服务器（仅前端，http://localhost:5173）
npm run build        # 单机版生产构建
npm test             # 核心逻辑 + repo 契约单测（零依赖，node 直接跑）
npm run test:server  # 服务端接口自检（node:test + fastify.inject）
npm run preview      # 预览构建产物
```

服务端模式联调：

```bash
cd server; npm install; npm run create-admin -- --username admin --name "管理员"   # 首次建号（密码 ≥12 位）
cd ..; npm run dev                           # 一条命令：后端 127.0.0.1:3000 + 前端走 /api 代理（也可分终端 dev:server + dev:web）
npm run build:server                         # 服务端版构建（base=/）
```

## 面板

| 路由 | 导航名 | 干什么 |
| --- | --- | --- |
| `/` | 需求表 | 主面板：导入分表、看预警与「需安排」、采纳补货 |
| `/purchase` | 采购下单 | 下单面板 + 下单历史（`/purchase/history`，只读），缸规则拆单、确认下单、到货 |
| `/sales` | 销售表 | 销售表 + 销售明细湖（`/sales/ledger`）+ 缺出码率（`/sales/dict`） |
| `/config` | 配置板块 | 备货配置（模式 / 系数 / 评分 / 分级）、下单配置（缸规则 / 染厂 / 分单）与数据（SKU 字典与出码率 / 数据存储与备份） |

另有 `/hidden` 屏蔽列表（主面板「删除」的 SKU 在这里解除）。服务端模式另有登录页 `/login`、操作历史 `/audit`（只读可导出）与账号管理 `/users`。

## 目录结构

| 路径 | 内容 |
| --- | --- |
| `src/views/` `src/components/` | 页面与弹窗 |
| `src/stores/` | `inventory`（四页共用）、`stocking`（方案）、`purchase`（下单） |
| `src/data/` | 持久化唯一层（`repo.js` 契约 + 本机 IndexedDB / 服务端 HTTP 适配 / 快照 / 销售明细湖 / 导入变动 / SSE 同步） |
| `src/stocking/` `src/purchase/` | 备货与下单两个自包含模块（口径唯一实现在各自目录） |
| `src/utils/` `src/composables/` `src/workers/` | 解析计算、导入流程、清洗与压缩 |
| `tools/` | 离线工具：`cleaning/`（清洗引擎 + 命令行）、`checks/`（口径自检）、`demo-data/`（造数） |
| `tests/` | `unit/core-logic.test.mjs`、`unit/repo-contract.test.mjs`（`npm test`） |
| `server/` | 服务端（Fastify + 内置 `node:sqlite` + 数据文件；独立 npm 包），接口与本地联调见 [server/README.md](./server/README.md) |
| `deploy/` | 服务器部署脚本与说明，见 [deploy/README.md](./deploy/README.md) |
| `docs/` | 文档，见下 |

## 文档在哪

| 想做的事 | 去哪 |
| --- | --- |
| 理解业务与数据流 | [docs/guides/](./docs/guides/README.md)（人读） |
| 改口径 / 查不变量 | [docs/specs/](./docs/specs/README.md)（事实源，冲突时以其为准） |
| 看架构与模块关系 | [docs/架构图.md](./docs/架构图.md) |
| 查历史与迭代过程 | `git log`；成文材料见 [docs/reports/](./docs/reports/) |
| 拿演示数据练手 | [docs/测试数据/](./docs/测试数据/)（**Excel 不入库，本地生成**） |
| 给 AI 助手的硬约束 | [AGENTS.md](./AGENTS.md) |

## 质量门禁

```bash
npm test                                  # 核心逻辑 + repo 契约断言
npm run test:server                       # 服务端接口自检
node tools/checks/check-stocking.mjs      # 备货口径
node tools/checks/check-ledger.mjs        # 销售明细湖
node tools/checks/check-production-diff.mjs  # 生产中按行比对
npm run build                             # 单机版构建
npm run build:server                      # 服务端版构建
```

CI（`.github/workflows/deploy-pages.yml`）在每次 push 到 `main` 或 `server` 时依次跑：`npm ci` → `npm test` → 三个口径自检 → `npm run build` → 部署 GitHub Pages。两个分支发布到同一个站点，最近一次成功部署会替换站点内容；`server` 分支在 Pages 上也只是本机模式静态前端，不会发布服务端 API、服务器数据库或你的浏览器 IndexedDB 工作区。服务端正式版仍按 [deploy/README.md](./deploy/README.md) 单独构建部署。

## 数据与隐私

- **Excel / 压缩包一律不入库**（`*.xlsx` / `*.xls` / `*.rar` / `*.zip` / `*.7z` 已进 `.gitignore`），原始表放 `tools/cleaning/data/`，演示数据用 `tools/demo-data/` 的脚本在本地生成。
- 本机模式的数据存在这台电脑的浏览器 IndexedDB；服务端模式的数据存在服务器 SQLite + 数据文件（多人共享，需要登录，账号由管理员在「账号管理」创建）。
- 「配置板块 → 数据存储与备份」里可导出 / 导入整份备份（两种模式同一格式、可互相导入）；服务端备份与恢复需要重输当前账号密码。
- 仓库里的 `tools/cleaning/cache/` 是随版本发布的只读字典（产品资料 / 出码率 / 明细湖种子），不含业务流水；服务端种子在 `server/seed/`。

## 部署

- **服务端模式（正式形态）**：Nginx 托管 `dist/` + 反代 `/api` 到 `127.0.0.1:3000`，Node 服务使用 SQLite + 数据文件；按 [deploy/README.md](./deploy/README.md) 打包、安装、建账号、升级回滚。
- **单机模式 / 库位看板预览**：GitHub Pages 项目站点（`base = /kucunyujing/`），由上面的 workflow 自动发布；预览页路径为 `/slot-board-preview`，访客使用自己的浏览器数据。也可本机 `npm run build` + `npm run preview`。

