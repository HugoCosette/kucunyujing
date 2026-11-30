import { applyImportedInventory } from '@/utils/inventoryApply'
import { findBaselineMonth } from '@/stocking'
import { persistFactLayer, writeInTransitBaseline } from '@/data/persistence'
import { buildImportDiff, captureImportBaseline, saveImportDiff } from '@/data/importDiff'

// 导入确认后的统一写回：总表整表替换主面板库存行，销售表的动销指标、客户CR5率与 1-12 月数据写入 store。
// 回货明细是清洗的第 7 张分表，它的「累计回货」列已经在总表里，跟着整表一起替换 ——
// 到仓信号没有独立的台账，全部由总表快照承载（回货表每次都导全量历史，天然幂等）。
// 手动导入（useSourceImport）与分表清洗导入（useSplitImport）共用这一段。
export function applySourceImport(inventoryStore, { inventory, sales }) {
  // 「SKU 数据变动」只能在整表替换之前抓旧值：替换之后旧行就没了。
  // 每行只留排单 / 回货两个订单信号（在仓库存不参与下单生命周期）。
  const beforeSnapshot = captureImportBaseline(inventoryStore.inventoryItems)
  // 演示种子不算「上一份导入」：第一次导入只记「建立基线」，不把整表铺成「新增」。
  const firstImport = Boolean(inventoryStore.factIsDemo)

  const items = applyImportedInventory(inventoryStore, inventory.items, {
    salesBySku: sales.merge.bySku,
  })
  inventoryStore.salesSheet = {
    fileName: sales.fileName,
    sheetName: sales.sheetName,
    months: sales.months,
    metricFields: sales.metricFields,
    bySku: sales.merge.bySku,
    // 「近 N 个月」的基准月：数据里最后一个有销量的月份。
    baselineMonth: findBaselineMonth(items),
  }

  // 在途对账基线：第一次导入时按当次的排单 / 回货累计建一份并落盘，
  // 之后每次导入只算增量（历史产量不进在途）。基线跨快照保留，与快照分开存。
  const { baseline, created } = inventoryStore.ensureInTransitBaseline(items)
  if (created) void writeInTransitBaseline(baseline)

  // 导入的终点从「只写内存」改成「内存 + 快照」：刷新或重开浏览器后不用再导入一次。
  // 快照落库在后台进行，不阻塞确认按钮；需安排按 skuId 单独存，不随快照回滚。
  // 返回 Promise<snapshotId|null>，null 表示没存住，调用方要提示用户刷新会丢数据。
  const persisted = persistFactLayer(inventoryStore, {
    createSnapshot: true,
    source: 'import',
    meta: { inventoryFileName: inventory.fileName, salesFileName: sales.fileName },
  })

  // 「SKU 数据变动」：跟这次导入前的值比一次，落一份报表（丢了也不影响导入）。
  const diff = buildImportDiff(beforeSnapshot, items, {
    initial: firstImport,
    files: { inventory: inventory.fileName, sales: sales.fileName },
  })
  void saveImportDiff(diff)

  return { persisted, diff }
}
