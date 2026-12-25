# tools/

仓库里的离线工具，全部只在开发期使用，**不参与网页构建**。
按职责分三个目录，互不混放：

| 目录 | 职责 | 会产出文件吗 | 依赖 |
| --- | --- | --- | --- |
| [`cleaning/`](./cleaning/README.md) | 清洗口径的唯一实现（`engine.mjs`）+ 命令行入口 + 内置明细湖种子构建 | 是，写 `cleaning/output/` | 自带 `package.json`（`xlsx` / `fflate`） |
| [`checks/`](./checks/) | 口径自检，不符即非零退出 | 否，只在内存里跑 | 无，直接用仓库根 `node_modules`（`check-ledger` 用到 `vite`） |
| [`demo-data/`](./demo-data/README.md) | 造数与演示数据生成器（`simulate-*` / `build-real-rolling-demo`） | 是，写 `demo-data/output/` 或 `docs/测试数据/` | 自带 `package.json`（`xlsx` / `fflate`） |

## 命令速查

```bash
# 清洗（命令行）
cd tools/cleaning && npm install && npm run clean     # 读 cleaning/data/，写 cleaning/output/

# 口径自检（任意目录执行）
node tools/checks/check-stocking.mjs
node tools/checks/check-ledger.mjs
node tools/checks/check-production-diff.mjs
node tools/checks/check-new-skus.mjs

# 造数
cd tools/demo-data && npm install
node simulate-ladder.mjs
node simulate-rolling.mjs --skus 1000 --days 7

# 库位看板只读缓存（从参考数据重新生成）
cd tools/demo-data
node build-slot-board-stock-cache.mjs
node build-slot-board-returns-cache.mjs
```

## 为什么这样分

- **`cleaning/` 必须自包含**：`src/cleaning/engine.js` 一行转发到 `cleaning/engine.mjs`，网页「导入分表」和命令行共用同一份口径；这个目录还要能整个复制到别处单独跑（见其 README「单独复制走使用」）。所以它只放「口径 + 入口 + 种子构建 + 字典 / 原料 / 产物」。
- **造数脚本不属于清洗**：它们反过来依赖清洗引擎和 `cleaning/data/` 的原始表，还依赖 `src/` 里的备货口径（模式、系数、缸规则），本来就不是自包含的，放在 `cleaning/` 里会让「清洗目录可以单独拷走」这句话失真。
- **自检脚本和造数脚本也不同**：自检只断言、不落盘，谁都能随时跑；造数会写几十 MB 的 xlsx，还要读真实导出。分开后 `checks/` 是「随时可跑」，`demo-data/` 是「按需生成」。

## 依赖与路径

- 三个目录的脚本都按**自身位置**解析路径，不依赖当前工作目录。
- `demo-data/` 与 `cleaning/` 各有一份 `package.json` / `node_modules`（都已 gitignore），互不影响；改依赖只动自己那一份。
- `cleaning/data/`（原始导出）和 `cleaning/cache/`（内置字典）是共享输入：`cleaning/` 自己用，`demo-data/` 通过 `../cleaning/` 读。
- 生成物 `cleaning/output/`、`demo-data/output/` 都已 gitignore；`docs/测试数据/` 下的演示数据是入库产物，由 `demo-data/` 的脚本生成。
