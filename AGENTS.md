# 协作说明（面向编程 Agent）

布料备货决策系统：Vue 3 + Vite + Element Plus + Pinia 前端 + Fastify 服务端（`server/`，Node ≥24 + 内置 `node:sqlite`），无 TypeScript。

本文件只写「必须遵守的硬约束 + 去哪找细节」。动手前按 §4 打开对应文档，不要凭这里的一行话推断实现。

## 0. 命令

| 目的 | 命令 |
| --- | --- |
| 开发服务器（服务端模式：同时起后端 + 前端 + 自动开浏览器） | `npm run dev` |
| 本机模式开发服务器（只前端，IndexedDB） | `npm run dev:local` |
| 构建（改完至少过这一步） | `npm run build` |
| 核心逻辑 + repo 契约单测（零依赖，CI 必跑） | `npm test` |
| 服务端接口自检（node:test，必跑） | `npm run test:server` |
| 只起本地服务端（127.0.0.1:3000） | `npm run dev:server` |
| 只起服务端模式前端（Vite + `/api` 代理） | `npm run dev:web` |
| 建 / 重置服务端账号 | `npm run server:admin -- --username admin --name "管理员"` |
| 导出服务端内置种子（导入基准数据后） | `cd server; node --disable-warning=ExperimentalWarning scripts/export-seed.mjs` |
| 预览构建产物 | `npm run preview` |
| 备货口径自检（校验当前方案 + 跑样例断言，不符即非零退出） | `node tools/checks/check-stocking.mjs` |
| 销售明细湖自检（清单 / 忽略 / 并入幂等 / 数据日上限 / 存 16 算 13 / 种子灌入 / 补入更早历史 / 缺出码率 / 导出 / 快照往返） | `node tools/checks/check-ledger.mjs` |
| 生成内置明细湖种子（读 `tools/cleaning/data/<目录>/出库明细表*.xlsx`，写 `cache/ledgerSeed.json.gz` + `ledgerSeedMeta.json`，16 个月） | `cd tools/cleaning; node --max-old-space-size=6144 build-ledger-seed.mjs --data-date YYYY-MM-DD` |
| 生成真实 11 月 10 天滚动演示（真实明细 + 反推结存 + 剧本排期，含自检） | `cd tools/demo-data; node --max-old-space-size=6144 build-real-rolling-demo.mjs` |
| 生产中按行比对自检（停留 / 退出 / 新进 / 分批 / 重复行待核实） | `node tools/checks/check-production-diff.mjs` |
| 导表新 SKU 自检（公斤 / 码+出码率进总表 / 缺出码率 / 无单位 / 同品名继承 / 明细湖回放不误报 / 字典缺率不误报） | `node tools/checks/check-new-skus.mjs` |
| 滚动导入回放（1000 SKU × 7 天，验在途口径） | `cd tools/demo-data; node simulate-rolling.mjs` |
| 日增量造数（N 天 × 每天只含当天的三张表，真实表当底座，验明细湖随导入日期变化） | `cd tools/demo-data; node --max-old-space-size=6144 simulate-daily.mjs --days 10` |
| 真实体量演示数据（2 万 SKU × 7 天，读 `tools/cleaning/data`） | `cd tools/demo-data; node --max-old-space-size=6144 simulate-real-rolling.mjs --skus 20000 --days 7` |
| 造数目录首次安装依赖（`xlsx` / `fflate`，与 `cleaning/` 各装一份） | `cd tools/demo-data; npm install` |
| 离线跑清洗（读 `tools/cleaning/data/`，写 `output/`） | `cd tools/cleaning; npm install; npm run clean` |

仓库没有 lint / 格式化配置；自动校验 = `npm run build`、`npm test`、`npm run test:server`，其余按 §4 的「手验」逐条走。

## 1. 硬约束（改了会出事，别改回去）

1. **面板范围**：四个业务面板 —— 主面板 `/`（导航名「需求表」）、采购下单 `/purchase`、销售表 `/sales`、设置 `/config`（导航名「配置板块」）；另有库位看板预览 `/slot-board-preview` + 辅助页屏蔽列表 `/hidden`。采购下单页内分两个子面板 `/purchase` 下单面板与 `/purchase/history` 下单历史（只读，共用 `PurchaseOrderView.vue` 靠 `.purchase-tabs` 与 `route.name` 切换）；销售表页内分两个子面板 `/sales/ledger` 销售明细湖与 `/sales/dict` 缺出码率（共用 `SalesTabs`）。服务端模式另有三个 serverOnly 页面：登录 `/login`、操作历史 `/audit`（只读可导出）、账号管理 `/users`。顶部主导航按 需求表 → 采购下单 → 销售表 → 库位看板 → 配置板块 排；导航入口只认 `src/data/panels.js`（`mainNavEntries` + `utilityNavEntries`，名称与路径在 `MAIN_PANEL` 定义），代码标识与路由不跟着改名；旧 `/purchase/settings`、旧 `/orders` 只保留跳转。
2. **一类口径只有一份实现**，改口径只改这一份，别在页面里再算一遍：

   | 口径 | 唯一实现 | 文档 |
   | --- | --- | --- |
   | 分表清洗 / 单位换算 / 汇总 | `tools/cleaning/engine.mjs` | [数据清洗规则.md](./docs/specs/数据清洗规则.md) |
   | 模式判定 / 系数 / 加权月销量 | `src/stocking/engine.js` | [模式与系数设置.md](./docs/specs/模式与系数设置.md) |
   | 健康度评分（含按量 2 项判定） | `src/stocking/scoring.js`；输入因子 `src/utils/skuHealth.js` | 同上，口径 9–10 |
   | 本次补货风险（净偏离合计） | `src/stocking/replenishRisk.js` | 同上，口径 11 |
   | SPU 分级 | `src/stocking/spuGrades.js` | 同上 |
   | 缸规则 | `src/purchase/vat.js` | [采购下单流程.md](./docs/specs/采购下单流程.md) |
   | 下单填量颜色（不足八成黄 / 八成~100% 绿 / 超一缸内绿 / 超过一缸红） | `src/purchase/fillTone.js` | 同上，口径 7 |
   | 分单选项（染厂 / 分类 / 人员） | `src/purchase/resolve.js` | 同上 |
   | 品名父行聚合 | `src/utils/productGroups.js` | [前端视图与交互.md](./docs/specs/前端视图与交互.md) |
   | 在途（生产中 + 今日已下单） | `src/purchase/inTransit.js`（生产中来自排期快照；业务日来自导入数据） | [滚动备货策略.md](./docs/specs/滚动备货策略.md) 口径 1–4 |
   | 销售明细湖（累积 / 回放 / 只收数据日及以前 / 存 16 算 13 / 销售日历与忽略 / 数据日回退防护） | `src/data/salesLedger.js`、`src/data/salesCoverage.js`、`src/data/debugMode.js`（引擎侧是 `engine.mjs` 的 `ledger` 适配器 + `resolveLedgerCutoff` / `resolveActiveWindow`） | [销售明细湖.md](./docs/specs/销售明细湖.md) |
   | 内置明细湖种子 + 缺出码率面板（四档分类 / 面板只列缺系数 / 导出可回导 / 增量补字典 / 出码率写入后重算） | `src/data/salesLedgerSeed.js`、`src/utils/dictDiff.js`、`src/utils/dictionaryPatch.js`、`src/composables/useDictionaryRateWrite.js` | [销售明细湖.md](./docs/specs/销售明细湖.md) 口径 17–18 |
   | 导入后「SKU 数据变动」（生产中 → 进仓 / 昨日已下单 → 生产中 / →作废） | `src/data/importDiff.js`、`src/data/productionDiff.js` | [前端视图与交互.md](./docs/specs/前端视图与交互.md) 口径 11 |
   | 操作历史（审计读写） | `server/audit.js` + `src/views/AuditLogView.vue` | [需求文档2.0](./docs/需求文档/需求文档2.0服务器版本改造.md) §3.13 |
   | 危险操作二次确认 | `server/danger.js` + `src/utils/dangerConfirm.js` | 同上 §3.7 |

3. **主面板只有「需安排」可编辑**（另有采购下单页的分订单数量）。品名 / 颜色 / 库存 / 销量这类导入值一律纯文本只读，不要改回 `ElInput` / `ElInputNumber`；要改数据就重新导入或改源表。
4. **缸只在采购下单生效**：主面板「需安排」与批量补货的默认量始终是 `getSuggestedPlanned()` 的精准公斤数，不做缸取整；一张分订单只用一种缸型，不拼缸。分订单一律按缸规则**先带值再让人改**：进 SKU 面板（`/purchase` 选中行，含主面板采纳 / 确认补货跳转后自动选中的那条）若还没有分订单，自动带出一张按缸规则换算的建议单（同一 SKU 只自动带一次，删掉不再补；只有人点选的行才自动带，筛选导致的自动回落不预填，否则一开「未填单」筛选会把整张清单连锁填满），点「添加分订单」也带默认值。破坏性动作不在弹窗里问：左列表 SKU 行、树形分类行、SPU 行的「撤销」与分订单末列的「删除」都是**就地两段确认**（首点变「确认撤销」/「确认删除」，再点才执行，点别处自动取消）；分类 / SPU 撤销只作用于搜索与筛选后当前可见的下级 SKU，`⋯` 菜单里的入口才用 `ElMessageBox`。
5. **同一批货只能算一次**：预计库存的「在途」只来自 `src/purchase/inTransit.js`（`在途 = 生产中（排期快照未回货） + 今日已下单（当前业务日确认、未登记到货）`）。排期表是当日快照，回仓当天就从导出里消失、同时进库存结存表，**不要再恢复回货明细分表或「排单累计 − 回货累计」的流水相消，也不要恢复切换日基线**；但允许保留上一份排期明细（快照里的 `productionRows`）做按行比对，它不是回货流水。业务日 = 导入数据日 + 1（排期「下单日期」最大值，缺列退回明细「做账日期」），不读系统时间；累计下单只留在订单流水（已到仓判据 / 订单详情入口），主面板不展示；数据日确认的分订单没进下个数据日的排期即自动作废。**在仓只来自库存结存表，不与出入库明细勾稽**（调拨 / 领用 / 盘亏 / 线下发货不在明细里），所以预计库存会「无缘无故」跳一下——这是口径本身，不许加对账、基线或补偿去"修"它（见 [滚动备货策略.md](./docs/specs/滚动备货策略.md) 口径 5 与边界）。
6. **「删除」是屏蔽**：写屏蔽清单 `hiddenSkus`（经 `repo.settings`，本机存 localStorage、服务端存文档），源表与销售数据不动，解除在 `/hidden`。
7. **跨导入一律按 `skuId` 关联**：需安排 / 撤销快照存 `meta.workspace`，分订单以唯一标识为键；不要用行 `id`（导入后会重排）。
8. **业务数据只经 `src/data/` 一层**：页面与 store 不直连 IndexedDB 或 `/api`；`repo.js` 是七段契约（meta / documents / snapshots / ledger / settings / storage / events），只有 `indexedDbRepo.js` 可以 import `db.js`。设置类（下单设置 / 备货方案 / 手动清单 / 屏蔽清单）在本机模式存 localStorage、服务端模式映射为服务端 documents，一律走 `repo.settings`，**不要再加开发态写回 `src/*.json`**，也不要挪进 IndexedDB。
9. **不重复造第二份**：列表页不新增第二套表头（下单历史是单表头 + 批次分组带）；待下单列表直接由需安排（`planned > 0`）派生、采购状态组「下单中 / 今日已下单」由在途判据得出；SKU 弹窗主面板与销售表共用；新页面导出用 `src/utils/xlsxWrite.js` 的 `saveWorkbook()`。
10. **改口径必须同步文档**：改清洗字段 / 单位 → 数据清洗规则.md；改模式 / 系数 / 评分 → 模式与系数设置.md；改下单 / 缸 / 到货 → 采购下单流程.md；改导入 / 持久化 / 种子 → 数据持久化方案.md；改面板交互 → 前端视图与交互.md。改清洗或模式口径时**提醒用户核对模式区间、系数与预警**。
11. **服务端模式是正式形态**：线上 `8.166.117.48` 跑 `server` 分支（Fastify + SQLite + 文件，见 [服务端部署与多人协作.md](./docs/specs/服务端部署与多人协作.md) 与 [需求文档2.0](./docs/需求文档/需求文档2.0服务器版本改造.md)）。只有 `local`（单机 / 降级）与 `server` 两种模式，**不要给同一件事写两套口径**：业务计算永远在浏览器（`tools/cleaning` + `src/stocking`），服务端只做存储 / 鉴权 / 发号 / 原子提交 / 广播。危险操作（清空、删快照、删单、删批次、恢复备份）必须 `requireDangerPassword` + 前端 `confirmDanger`，写操作一律过 `audit()`；「操作历史」页只读可导出，**不许加删除入口**。服务端模式添加 SKU 走手工层（`/manual-skus`，导入 / 切快照不丢），本机模式写当前快照。

## 2. 目录地图

| 路径 | 管什么 |
| --- | --- |
| `src/views/` | 页面：`InventoryPanelView` 主面板、`SalesPanelView` 销售表、`SalesLedgerView` 销售明细湖、`SalesDictDiffView` 缺出码率、`PurchaseOrderView` 采购下单（含「下单面板 / 下单历史」两个子面板）、`ConfigView` 配置板块壳、`HiddenSkusView` 屏蔽列表；服务端模式：`LoginView` 登录、`AuditLogView` 操作历史、`UsersView` 账号管理 |
| `src/components/` | 弹窗与设置块：导入（`ImportSplitTablesDialog`）、`SkuDetailDialog` + `SkuDetailTrigger`、补货与订单（`SkuOrderEditor` / `PurchaseOrderRecordsDialog`）、`OrderHistoryPanel`（下单历史子面板）、设置页各块（`PurchaseSettingsPanel` / `ScoringSettings` / `SpuGradeSettings` / `VatRuleSettings` / `HiddenSkusPanel` / `DataStoragePanel`） |
| `src/stores/` | `inventory`（四页共用的库存与销售表状态）、`inventoryView`（主面板视图状态，只留内存）、`stocking`（方案配置）、`purchase`（设置、草稿与分订单） |
| `src/data/` | 持久化唯一层：`repo.js` 契约（七段 + `VITE_DATA_MODE` 选适配器）、`indexedDbRepo.js` 本机实现、`httpRepo.js` 服务端实现、`memoryRepo.js` 契约测试用、`repoKeys.js` 键名、`db.js` 封装、`serialize.js` 序列化、`persistence.js` 快照与计划层、`salesLedger.js` 销售明细湖、`salesLedgerSeed.js` 内置明细种子、`salesCoverage.js` 销售日历（覆盖日历）、`splitSourceSnapshot.js` 分表快照、`importDiff.js` 导入变动报表、`productionDiff.js` 排期按行比对、`bootstrap.js` 启动编排、`transfer.js` 全量导出导入、`panels.js` 导航、`inventoryItems.js` 种子、`session.js` 登录态、`serverSync.js` SSE 同步、`adminApi.js` 账号 / 审计 / 备份接口、`importCommit.js` 导入原子提交、`manualSku.js` 手工层、`debugMode.js` 数据日回退开关 |
| `server/` | 服务端唯一实现（独立 npm 包，不参与前端构建）：`index.js` / `app.js` 入口与装配、`db.js` + `migrations/*.sql`（Node 内置 `node:sqlite`）、`env.js` 配置、`auth.js` 登录会话、`clock.js` 业务日时间戳、`store.js` 工作区与文档读写、`orders.js` / `plans.js` 领域逻辑、`imports.js` 原子导入与导入锁、`manualSkus.js` 手工层、`snapshots.js` 快照写接口、`seed.js` 内置种子、`audit.js` 审计、`users.js` 账号管理、`danger.js` 危险操作密码、`transfer.js` 备份恢复、`events.js` SSE 广播、`routes/` 接口、`scripts/*` 管理脚本、`test/` 接口自检、`seed/` 种子数据。只监听 `127.0.0.1`，公网入口为 Nginx；部署见 [deploy/README.md](./deploy/README.md) |
| `src/stocking/` | 备货自包含模块，`config.json` 是唯一配置来源（v4 多方案） |
| `src/purchase/` | 下单自包含模块：`settings.json` / `orders.json` / `validate.js` / `resolve.js` / `vat.js` / `history.js` |
| `src/cleaning/engine.js` | 一行转发到 `tools/cleaning/engine.mjs`（网页与命令行共用同一份清洗口径） |
| `src/utils/` | 解析与计算适配：导入（`inventoryImport` / `salesImport` / `splitTableImport` / `inventoryApply` / `applySourceImport`）、`inventory.js`、`productGroups.js`、`skuHealth.js`、`skuCreate.js`、`xlsx*`、`dictDiff.js`（产品资料差异四档）、`dictionaryPatch.js`（差异增量写字典） |
| `src/composables/` | 导入流程：`useSplitImport`（选表 → 清洗 → 解析）、`useSourceImport`（确认后写 store） |
| `src/workers/` | `cleanMergeWorker`（清洗）、`persistWorker`（快照 gzip） |
| `tools/` | 离线工具总目录（不参与构建），[README.md](./tools/README.md) 是索引；分 `cleaning/`（清洗口径）、`checks/`（口径自检）、`demo-data/`（造数），三者不要混放 |
| `tools/cleaning/` | 清洗引擎 `engine.mjs` + 命令行 `clean-merge.js` + 种子构建 `build-ledger-seed.mjs` + `cache/` 字典 + `data/` 原始表；自包含目录，可单独复制走，不参与网页构建但**不要删除或改名** |
| `tools/checks/` | 口径自检：`check-stocking.mjs`（备货）、`check-ledger.mjs`（销售明细湖）、`check-production-diff.mjs`（生产中按行比对）、`check-new-skus.mjs`（导表新 SKU 自动进总表）；只断言不落盘，任意目录可跑 |
| `tools/demo-data/` | 造数与演示数据生成器（`simulate-*` / `build-real-rolling-demo`），读 `../cleaning/data` 与 `src/` 口径，写 `demo-data/output/` 或 `docs/测试数据/`；自带 `package.json` |
| `tests/` | `unit/core-logic.test.mjs`：核心逻辑断言；`unit/repo-contract.test.mjs`：repo 契约（结构 + 行为 + 只有 `indexedDbRepo` 可碰 `db.js`）。两套都零依赖，`npm test` 一起跑，CI 必跑；改口径后先跑它，再跑 `tools/checks/*` |
| `docs/` | 入口见 [`docs/README.md`](./docs/README.md)：`specs/` 是各域口径（**以它为准**）、`guides/` 是给人读的功能指南（业务与数据流，不含公式，**不是事实源**）、`架构图.md` 是模块全景、`需求文档/` 是现行与近期需求（状态见其 README，**不是事实源**）、`reports/` 是一次性汇报与版本对比、`archive/需求文档/` 是已被取代的原文（1.1~1.6，**不要当现状读**）。演示数据的 Excel **一律不入库**，用 `tools/demo-data/` 生成剧本：`滚动导入演示2.0/` 是 16 个纯模拟 SKU × 9 天的教学数据（场景 A/B 阶梯、场景 C 六色覆盖外单 / 没下成 / 少排 / 多排 / 分批 / 新老交替），`滚动导入-真实11月/` 是真实 12 个月销售 + 反推结存 + 剧本排期的 10 天（数据日 11-23 → 12-02，12 个演员 SKU） |

## 3. 最容易被改错的几件事

- 四个主面板共用同一个 `inventory` store；销售表是独立视图，行为以主面板为准。
- 导入只有一个流程、一个入口：主面板「导入分表」→ 3 张必选分表（出入库明细 / 库存结存 / 生产排期；产品资料与出码率默认走系统字典，字典为空时退回必选；欠货可选，不导则全 0）→ Worker 清洗出总表 + 销售表 → 直接写入（无预览确认弹窗）。销售表页**没有**自己的导入入口，空态也指向主面板。服务端模式同一时间只允许一人导入，提交走原子接口并写操作历史。
- 客户CR5率只在销售表展示，是比例列（父行按累积条数加权平均，不求和），不写回主面板、不进备货配置。
- 设置页是一个壳三个域：备货配置（SPU 分级 / SKU模式 / SKU弹窗 / 加权月销量 / 主面板显示过滤）、下单配置（缸型 / 染厂 / 树形分类与人员）与数据（字典与出码率 / 存储与备份）。草稿只在点「确定」时落盘，未确定前切页要提示。
- `SkuDetailDialog` 只传 `:item` + `v-model:visible`；行内入口是 24px 方形按钮 `SkuDetailTrigger`，别改回小圆点。
- 「添加SKU」是唯一手动录入入口：唯一标识按 `MANUAL-0001` 递增并跳过屏蔽清单用过的标识，库存与销量按公斤录入（公斤系数 = 1）；服务端模式落 `manual_skus` 手工层（导入 / 切快照不丢），本机模式写当前快照。
- 计划层的写入口（批量补货 / 行内采纳 / 撤销 / 下单页撤销）统一调 `schedulePlanPersist()`；到货由排期快照里那一行消失来体现（订单弹窗「补登记到货」只在导入没跟上时兜底），`receivedQty` 由 receipts 求和派生，不要直接写。

## 4. 文档索引与手验清单

| 域 | 文档 | 改完手验 |
| --- | --- | --- |
| **滚动备货总纲（先读这一篇）** | [滚动备货策略.md](./docs/specs/滚动备货策略.md) | 先 `cd tools/demo-data; node simulate-ladder.mjs` 生成 `docs/测试数据/滚动导入演示2.0/`，再连续导入 day-01 → day-02 → day-03：同一批货按「今日已下单 → 生产中 → 进仓」迁移时预计库存不跳；每次导入后自动弹出「SKU 数据变动」（只看生产中，含作废）；页头「销售表」胶囊随导入更新，`node tools/checks/check-ledger.mjs` 全绿 |
| 面板 / 表格 / 导入 / 弹窗 | [前端视图与交互.md](./docs/specs/前端视图与交互.md) | 主面板 ↔ 采购下单 / 销售表来回切，筛选、展开、勾选与「需安排」草稿都在；导入一次 3 张必选分表（出入库明细 / 库存结存 / 生产排期）+ 系统字典（产品资料 / 出码率；为空时退回必选）+ 欠货可选能直接写入 |
| 分表清洗与单位换算 | [数据清洗规则.md](./docs/specs/数据清洗规则.md) | 导出的总表 / 销售表行数与列名对得上；缺出码率的码单位 SKU 被剔除 |
| 模式 / 系数 / 评分 / 分级 | [模式与系数设置.md](./docs/specs/模式与系数设置.md) | 设置页改系数点「确定」后主面板模式、系数、预警随之变化；SKU 弹窗评分与「评分」列一致 |
| 采购下单 / 缸规则 / 到货 | [采购下单流程.md](./docs/specs/采购下单流程.md) | 需安排（= 待下单列表）→ 拆单 → 确认下单 → 到货；缸数与公斤单向换算；下单历史能看到批次；生成并导入 `docs/测试数据/滚动导入演示2.0` 的 day-01→03（`cd tools/demo-data; node simulate-ladder.mjs`），看 `今日已下单 → 生产中 → 进仓`（或作废）迁移时预计库存不跳 |
| 持久化 / 种子 / 快照 | [数据持久化方案.md](./docs/specs/数据持久化方案.md) | 刷新页面数据还在；「配置板块 → 数据 → 存储与备份」有快照与占用；本机清空后回到演示种子，服务端清空后回到内置种子快照 + 种子湖 |
| 服务端部署与多人协作 | [服务端部署与多人协作.md](./docs/specs/服务端部署与多人协作.md) | 本地 `npm run dev`（服务端模式一条命令）登录后主面板有数据；`npm run test:server` 全绿；导入锁、审计、危险操作重输密码、备份恢复与部署脚本按 [deploy/README.md](./deploy/README.md) 手验 |
| 主面板大表性能 | [主面板性能优化.md](./docs/specs/主面板性能优化.md) | 3 万行级筛选与滚动不卡；虚拟列表滚动位置切页回来不变 |
| 改了什么 | [开发迭代记录.md](./docs/specs/开发迭代记录.md) | 迭代归档，详细历史以 `git log` 为准；过程写 commit message（成文材料放 `docs/reports/`） |
| 文档怎么写 / 怎么维护 | [文档规范.md](./docs/specs/文档规范.md) | 改任何文档或发现口径漂移时读它；平时不用读 |
| **想理解功能（人读）** | [guides/README.md](./docs/guides/README.md) → 按域选篇 | 读完能不看代码讲清数据从哪来到哪去；specs 读不懂意图时来这里 |

`需求文档/需求文档1.X.md` 是需求原文，与实现冲突时**以实现和 `specs/` 为准**。

## 5. 维护本文件

- 新增约束先判断归属：能落进 §4 某个域的文档就写文档，本文件只留跨域、容易被反复改错的硬约束。
- 单条约 1–2 行；写长了说明细节该进文档。目标 ≤ 150 行。

## 6. 文档维护

改文档、或发现文档与代码不一致时，读 [`docs/specs/文档规范.md`](./docs/specs/文档规范.md)：里面有 specs / guides 的分工、头部三行模板、按变更类型分流的同步规则、漂移修正的四态判定、关键词扫描清单。平时改代码不用读。
