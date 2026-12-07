# 口径自检

三个脚本都只**断言、不落盘**，任意目录执行均可（路径按脚本自身位置解析），任何一项不符就以非零码退出。
改动相应口径后先跑这三个，再跑 `npm run build`。

| 脚本 | 校验什么 | 依赖 |
| --- | --- | --- |
| [`check-stocking.mjs`](./check-stocking.mjs) | 读 `src/stocking/config.json` 当前启用的方案，用固定样例 SKU 跑「模式判定 → 加权月销量 → 三档库存 → 预警灯 → 建议需安排」，与手算值逐项比对 | 只用仓库根 `node_modules` |
| [`check-ledger.mjs`](./check-ledger.mjs) | 销售明细湖：日期清单 / 忽略 / 并入幂等 / 数据日上限 / 存 16 算 13 / 种子灌入 / 补入更早历史 / 缺出码率 / 导出 / 快照往返 | `vite`（用 `ssrLoadModule` 直接跑 `src/**`，并给 IndexedDB 打内存替身） |
| [`check-production-diff.mjs`](./check-production-diff.mjs) | 生产中按行比对：停留 / 退出 / 新进入 / 部分到账 / 同日新进 + 老出 / 重复行待核实 / 少排 / 多排 | 只用仓库根 `node_modules` |

```bash
node tools/checks/check-stocking.mjs
node tools/checks/check-ledger.mjs
node tools/checks/check-production-diff.mjs
```

> 这里不放造数脚本：需要生成 xlsx 的仿真数据请去 [`../demo-data/`](../demo-data/README.md)。
