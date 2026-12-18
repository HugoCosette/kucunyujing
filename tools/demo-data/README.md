# 造数与演示数据生成器

本目录只放**造测试数据**的脚本，和清洗口径无关。
清洗的唯一实现在 [`../cleaning/engine.mjs`](../cleaning/engine.mjs)，命令行入口是 [`../cleaning/clean-merge.js`](../cleaning/clean-merge.js)；
这里的脚本都会调用 `engine.mjs` 与 `src/` 里的备货口径做逐日自检，但不含任何口径，也不参与网页构建。

## 脚本一览

| 脚本 | 造什么 | 输出 | 需要 `cleaning/data/` 真实表 |
| --- | --- | --- | --- |
| [`simulate-ladder.mjs`](./simulate-ladder.mjs) | 16 个**纯模拟** SKU × 9 天：场景 A/B 阶梯补货，场景 C 六色覆盖「外部单 / 没下成 / 少排 / 多排 / 分批 / 新老交替」 | `docs/测试数据/滚动导入演示2.0/` | 否 |
| [`build-real-rolling-demo.mjs`](./build-real-rolling-demo.mjs) | 真实 12 个月销售 + 反推结存 + 剧本排期，10 天 × 3 张表，自动挑 12 个演员 SKU | `docs/测试数据/滚动导入-真实11月/` | 是，`data/1203/` |
| [`simulate-rolling.mjs`](./simulate-rolling.mjs) | 可调规模（默认 1000 SKU × 7 天）六张分表，逐日跑真实引擎 + 在途对账 | `demo-data/output/rolling-sim/` | 否 |
| [`simulate-real-rolling.mjs`](./simulate-real-rolling.mjs) | 在真实分表上裁 2 万 SKU × 7 天，**压性能**用（约 419 MB） | `docs/测试数据/滚动导入演示-2w/` | 是，`data/` |
| [`simulate-daily.mjs`](./simulate-daily.mjs) | 每天只放**当天一天**的流水（不是累计快照），验销售明细湖的累积 / 回放 / 裁剪 | `demo-data/output/daily-NN/` | 是，`data/1203/` |
| [`simulate-customers.cjs`](./simulate-customers.cjs) | 给明细表补一列 `客户`，让「累计客户 / 客户CR5率」有数可算 | 就地改写输入 xlsx | 自带 xlsx |
| [`build-slot-board-stock-cache.mjs`](./build-slot-board-stock-cache.mjs) | 从 12-10 导出的库存结存表抽取库位看板所需的品名 / 颜色 / 条数只读缓存 | `src/data/slotBoardReferenceStock.json` | 是，`docs/需求文档/需求1217库位表/参考数据/` |

名字相近但用途不同：

- `simulate-rolling` 每天的明细是**截止当天累计**（演在途迁移），`simulate-daily` 每天只有**当天**的流水（演明细湖并入）。
- `simulate-real-rolling` 是**性能压力**演示，`build-real-rolling-demo` 是**业务剧本**演示。
- `simulate-ladder` 是纯模拟教学数据，`build-real-rolling-demo` 用真实导出。

## 用法

本目录有自己的依赖（`xlsx` / `fflate`），首次先装：

```bash
cd tools/demo-data
npm install
```

再跑（`npm run <名字>` 等价于下面的 node 命令）：

```bash
node simulate-ladder.mjs
node --max-old-space-size=6144 build-real-rolling-demo.mjs
node simulate-rolling.mjs --skus 1000 --days 7
node --max-old-space-size=6144 simulate-real-rolling.mjs --skus 20000 --days 7
node --max-old-space-size=6144 simulate-daily.mjs --days 10
node simulate-customers.cjs --dry-run
node build-slot-board-stock-cache.mjs
```

## 模拟「客户」列

`simulate-customers.cjs` 给明细表补一列 `客户`，让销售表的 `累计客户` 有数据可算（真实业务表不需要跑这个脚本）：

```bash
node simulate-customers.cjs                          # 就地写回 docs/测试数据/演示数据 的出入库明细
node simulate-customers.cjs <输入.xlsx> [输出.xlsx]   # 指定文件；省略输出则覆盖输入
node simulate-customers.cjs --dry-run                # 只打印统计，不写文件
node simulate-customers.cjs --seed 20261109 --customers 3000
```

造数规律：

- 客户按**单号**赋值，一张销售单只有一个客户；同一单的多行 SKU 共用该客户；
- `加工出库` 填加工厂（染整/定型/印花…，因为 `订单总数` 把这些行也算作订单），`销售退货*` 留空；
- 去重客户数随订单数次线性增长：1~2 单只给 1 个客户，之后 ≈ `round(订单数 ^ 0.58)`，上限 200；
- 热销 SKU 由少数大客户反复下单（复购比可达 10~20 单/客户），冷门 SKU 多是一单一个散户；
- 固定随机种子，重跑结果一致；除新增的 `客户` 列外不改任何单元格（日期/数字格式、列宽都保留，写回后重新压包，体积与原始导出相当）。

## 路径约定

脚本按自身位置解析路径，**不依赖当前工作目录**：

| 常量 | 指向 | 用途 |
| --- | --- | --- |
| `HERE` | `tools/demo-data/` | 自己的 `output/`（已 gitignore） |
| `CLEANING` | `tools/cleaning/` | 清洗引擎、`data/` 原始表、`cache/` 字典 |
| `REPO` | 仓库根 | `docs/测试数据/` 下的演示产物 |

`cleaning/data/` 是造数原料，已在 `.gitignore` 里忽略，换机器要先把原始导出放回去。

## 已知问题

`simulate-ladder.mjs` 的自检里有 5 条「场景B · D6 无需补货」断言与实际不符（实际判为「降低库存」）：
1.6.5 数据湖重构改了 `cleaning/engine.mjs` 的聚合窗口，加权月销量 → 三档库存 → 预警灯随之变化，
剧本里的期望值还没跟着更新。是改期望值还是改剧本数据，需要按当前口径确认后再动。
