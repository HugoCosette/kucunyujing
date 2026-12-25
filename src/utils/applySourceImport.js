import { applyImportedInventory } from '@/utils/inventoryApply'
import { resolveBaseMonthIndex } from '@/stocking'
import { buildFactSnapshot, persistFactLayer, writeImportState } from '@/data/persistence'
import { commitImportBundle } from '@/data/importCommit'
import { isServerMode } from '@/data/repo'
import { refreshSalesCoverage } from '@/data/salesCoverage'
import { buildImportDiff, captureImportBaseline, saveImportDiff } from '@/data/importDiff'
import { pendingOrderTotalsOf } from '@/purchase/resolve'
import { applyAutoVoid } from '@/purchase/autoVoid'
import { businessDate } from '@/utils/businessClock'
import { addDaysToDateKey, dayRangeOf } from '@/utils/dayRange'

// 导入确认后的统一写回：总表整表替换主面板库存行，销售表的动销指标、客户CR5率与滚动月桶写入 store。
// 生产排期是「当日快照」，它的「生产中」列已经在总表里，跟着整表一起替换；
// 在途的另一半「今日已下单」由订单流水按自然日现算，不需要任何累计台账。
// 手动导入（useSourceImport）与分表清洗导入（useSplitImport）共用这一段。
//
// recompute = 补导兜底的重算：只换了出入库明细（明细湖补了历史），
// 所以不结算、不新建快照、不生成「SKU 数据变动」、不推进任何日期，只把当前快照原地更新。
export function applySourceImport(
  inventoryStore,
  {
    inventory,
    sales,
    dataDate: incomingDataDate = '',
    salesDataDate = '',
    productionRows = [],
    salesRange = null,
    newSkus = null,
  },
  { purchaseStore, recompute = false, ledgerShards = null, ledgerKeepFrom = '', splitSource = undefined } = {},
) {
  // 数据日来自清洗结果（排期「下单日期」最大 = 快照覆盖到的那天，缺列时退回明细「做账日期」最大）。
  // 业务日 = 数据日 + 1；订单、待排期、结算全部按业务日，不再看系统时间。
  const currentSettled = String(inventoryStore.settledDataDate ?? '')
  const dataDate = String(incomingDataDate ?? '') || String(inventoryStore.dataDate ?? '')
  const nextBusinessDate = dataDate ? addDaysToDateKey(dataDate, 1) : businessDate.value
  const firstImport = Boolean(inventoryStore.factIsDemo)
  // 同一天（或更旧）的数据不再结算，避免把已经进排期的单再判一次作废。
  const shouldSettle = recompute
    ? false
    : Boolean(!firstImport && dataDate && dataDate > currentSettled)
  // 结算区间是整段：上次已结算日期的次日 00:00 → 本次数据日的次日 00:00。
  // 漏导一天/几天时，中间那几天的待排期订单会一起补结算，不会永远卡在「已下单」。
  const settlementFrom = shouldSettle
    ? currentSettled
      ? addDaysToDateKey(currentSettled, 1)
      : dataDate
    : ''
  const settlementRange = shouldSettle
    ? { from: dayRangeOf(settlementFrom).from, to: dayRangeOf(dataDate).to }
    : null
  const skippedDays =
    shouldSettle && currentSettled
      ? Math.max(
          0,
          Math.round(
            (new Date(dataDate).getTime() - new Date(currentSettled).getTime()) / 86400000,
          ) - 1,
        )
      : 0
  const pendingOrderTotals = settlementRange
    ? pendingOrderTotalsOf(purchaseStore?.orderIndex, settlementRange)
    : new Map()

  // 「SKU 数据变动」只能在整表替换之前抓旧值：替换之后旧行就没了。
  // productionRows 是上一份排期明细；按行比对「停留 / 新进入 / 退出」时用。
  // 补导重算不生成这份报表（用户要的是数字变，不是又弹一次变动），连基线都不用抓。
  const beforeSnapshot = recompute
    ? null
    : captureImportBaseline(
        inventoryStore.inventoryItems,
        pendingOrderTotals,
        inventoryStore.productionRows,
      )

  const items = applyImportedInventory(inventoryStore, inventory.items, {
    salesBySku: sales.merge.bySku,
  })
  const monthKeys = Array.isArray(sales.monthKeys) ? [...sales.monthKeys] : []
  inventoryStore.salesSheet = {
    fileName: sales.fileName,
    sheetName: sales.sheetName,
    monthKeys,
    metricFields: sales.metricFields,
    bySku: sales.merge.bySku,
    // 「近 N 个月」的基准月：最近一个完整自然月。按销售数据截止日判断
    // （排期的「下单日期」可能比最后一笔销售晚，不能当销售窗口的锚点）。
    baseIndex: resolveBaseMonthIndex(monthKeys, salesDataDate || dataDate),
    salesRange: salesRange ?? sales.salesRange ?? null,
  }

  // 「SKU 数据变动」：跟这次导入前的值比一次，落一份报表（丢了也不影响导入）。
  // 排期明细按行比对：新出现的批次算进入生产，消失 / 变小的批次算进仓；
  // 老批次退出不再污染「昨日已下单」的作废判定。
  const diff = recompute
    ? null
    : buildImportDiff(beforeSnapshot, items, {
        initial: firstImport,
        files: { inventory: inventory.fileName, sales: sales.fileName },
        dataDate,
        businessDate: nextBusinessDate,
        productionRows,
        settlement: shouldSettle
          ? { from: settlementFrom, to: dataDate, skippedDays }
          : null,
        // 本次导入缺出码率的新 SKU 名单：弹窗「新增缺出码率」卡片据此列出待补的 SPU
        missingRateSkus: newSkus?.missingRate ?? [],
      })

  // 把新一份排期明细写回 store，随下面的快照一起落盘；切历史快照时同步回滚。
  inventoryStore.productionRows = Array.isArray(productionRows) ? productionRows : []

  // 导入的终点从「只写内存」改成「内存 + 快照」：刷新或重开浏览器后不用再导入一次。
  // 快照落库在后台进行，不阻塞确认按钮；需安排按 skuId 单独存，不随快照回滚。
  // 返回 Promise<snapshotId|null>，null 表示没存住，调用方要提示用户刷新会丢数据。
  // 补导重算不新建快照，只把当前这份原地更新（数据日没变，历史快照也不该多一份）。
  const importState = recompute
    ? null
    : {
        dataDate: dataDate || String(inventoryStore.dataDate ?? ''),
        businessDate: nextBusinessDate,
        settledDataDate: dataDate > currentSettled ? dataDate : currentSettled,
      }
  // 记录数据日 / 业务日 / 已结算到哪一天；同一份数据再导入不会重复结算。
  // 先切业务日，自动作废的取消时间才会落在“今天”这个业务日上。
  // 补导重算不碰这三个日期：数据日没变，业务日就不该跟着动。
  if (importState) inventoryStore.setImportState(importState)

  // 昨天登记、今天排期里没出现的分订单：自动整单作废（覆盖不上的零头留在流水里）。
  // server 模式只收集 id，交给导入事务一起落库；本地模式直接改 store。
  const autoVoidOrderIds = []
  if (shouldSettle && purchaseStore && diff.rows.length) {
    applyAutoVoid(diff, {
      orders: purchaseStore.orders?.orders ?? [],
      from: settlementRange.from,
      to: settlementRange.to,
      cancelOrders: isServerMode
        ? (ids) => autoVoidOrderIds.push(...ids)
        : purchaseStore.cancelOrders,
    })
  }

  // 落库：server 模式把「快照 + 分片 + 导入状态 + 自动作废」合成一次请求；本地模式照旧分次写。
  let persisted
  if (isServerMode) {
    persisted = (async () => {
      try {
        const snapshot = recompute
          ? null
          : await buildFactSnapshot(inventoryStore, {
              source: 'import',
              meta: { inventoryFileName: inventory.fileName, salesFileName: sales.fileName },
            })
        const result = await commitImportBundle({
          snapshot,
          ledgerShards: ledgerShards ?? [],
          keepFrom: ledgerKeepFrom,
          splitSource,
          importState: importState ?? undefined,
          autoVoidOrderIds,
        })
        // 本端也要重算日历：否则「缺 N 天」停在导入前的数字，和对端（重载过）对不上
        try {
          await refreshSalesCoverage()
        } catch (error) {
          console.warn('导入后重算销售日历失败', error)
        }
        return result.snapshotId || result.snapshotHash || ''
      } catch (error) {
        console.error('导入写入服务端失败', error)
        return null
      }
    })()
  } else {
    if (importState) void writeImportState(importState)
    persisted = persistFactLayer(inventoryStore, {
      createSnapshot: !recompute,
      source: recompute ? 'recompute' : 'import',
      meta: recompute
        ? {}
        : { inventoryFileName: inventory.fileName, salesFileName: sales.fileName },
    })
  }

  if (diff) void saveImportDiff(diff)

  return { persisted, diff }
}
