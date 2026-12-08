# 布料备货决策系统（kucunyujing）

网布 / 布料的**备货与采购下单决策工具**：导入分表 → 判模式、算「需安排」→ 按缸规则拆单下单 → 追踪在途（生产中 + 今日已下单）与回仓。

纯前端项目：Vue 3 + Vite + Element Plus + Pinia，纯 JavaScript（无 TS、无测试框架）。数据存在本机 IndexedDB，可打包成 Windows 离线桌面版。

## 快速开始

```bash
npm install
npm run dev          # 开发服务器（浏览器打开 http://localhost:5173）
npm run build        # 生产构建，改完至少过这一步
npm test             # 核心逻辑单测（零依赖，node 直接跑）
npm run preview      # 预览构建产物
```

桌面版：`npm run desktop:dev`（Electron + HMR）；打包 `npm run pack:win:dir`（免安装目录）或 `npm run pack:win`（NSIS 安装包），详见 [离线打包说明](./docs/specs/离线打包说明.md)。

## 四个面板

| 路由 | 导航名 | 干什么 |
| --- | --- | --- |
| `/` | 需求表 | 主面板：导入分表、看预警与「需安排」、采纳补货 |
| `/purchase` | 采购下单 | 下单面板 + 下单历史（只读），缸规则拆单、确认下单 |
| `/sales` | 销售表 | 销售明细湖、缺出码率、差异对照 |
| `/config` | 配置板块 | 备货方案（模式 / 系数 / 评分 / 分级）与下单配置（缸规则 / 染厂 / 分单） |

另有 `/hidden` 屏蔽列表（主面板「删除」的 SKU 在这里解除）。

## 目录结构

| 路径 | 内容 |
| --- | --- |
| `src/views/` `src/components/` | 页面与弹窗 |
| `src/stores/` | `inventory`（四页共用）、`stocking`（方案）、`purchase`（下单） |
| `src/data/` | 持久化唯一层（IndexedDB / 快照 / 销售明细湖 / 导入变动） |
| `src/stocking/` `src/purchase/` | 备货与下单两个自包含模块（口径唯一实现在各自目录） |
| `src/utils/` `src/composables/` `src/workers/` | 解析计算、导入流程、清洗与压缩 |
| `tools/` | 离线工具：`cleaning/`（清洗引擎 + 命令行）、`checks/`（口径自检）、`demo-data/`（造数） |
| `tests/` | `unit/core-logic.test.mjs`（`npm test`） |
| `electron/` | 桌面外壳与热更新包生成 |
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
npm test                                  # 76 例核心逻辑断言
node tools/checks/check-stocking.mjs      # 备货口径
node tools/checks/check-ledger.mjs        # 销售明细湖
node tools/checks/check-production-diff.mjs  # 生产中按行比对
npm run build                             # 唯一构建校验
```

CI（`.github/workflows/deploy-pages.yml`）在每次 push 到 `main` 时依次跑：`npm ci` → `npm test` → 三个口径自检 → `npm run build` → 部署 GitHub Pages。

## 数据与隐私

- **Excel / 压缩包一律不入库**（`*.xlsx` / `*.xls` / `*.rar` / `*.zip` / `*.7z` 已进 `.gitignore`），原始表放 `tools/cleaning/data/`，演示数据用 `tools/demo-data/` 的脚本在本地生成。
- 业务数据只存在本机浏览器 IndexedDB；「设置 → 数据」里可导出 / 导入整份快照。
- 仓库里的 `tools/cleaning/cache/` 是随版本发布的只读字典（产品资料 / 出码率 / 明细湖种子），不含业务流水。

## 部署

线上是 GitHub Pages 项目站点（`base = /kucunyujing/`），由上面的 workflow 自动发布。
桌面版产 `dist-desktop/`，用相对路径，由 electron-builder 打进 `release/`。


