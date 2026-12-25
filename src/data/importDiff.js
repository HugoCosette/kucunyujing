// 「SKU 数据变动」的唯一实现：每次导入前抓一份旧值（库存行 + 上一份排期明细），
// 导入后按唯一标识比一次「生产中」，把变化写成一条「从哪个状态 → 到哪个状态、搬了多少公斤」的记录。
//
// 新增 / 消失与生产口径无关：它是导入前后「主面板 SKU 集合」的差 ——
// 导入前没有、本次总表有的 = 新增；反过来 = 消失。只看 skuId 在不在，
// 不要求排期 / 生产中 / 库存有量；手工添加的 SKU（MANUAL-####）不是分表来的，两边都排除。
//
// 有排期明细时按行比对（src/data/productionDiff.js）：
//   新出现的行 = 进入生产；消失 / 变小的行 = 进仓；仍在的行 = 停留；
//   「昨日已下单」用「新进入批次重量」结算，不再用 SKU 聚合 delta 反推，
//   所以同一天新批次进入 + 老批次退出不会互相抵消。
// 没有排期明细（手动导入总表）时退回旧的聚合 delta 口径，保证兼容。
// 在仓库存、周销量、派生库存都不进这里：在仓是库存结存表的当日结果（混着出库），
// 对不上「我们的单到没到」，所以只按排期口径归到「进仓」，不拿在仓实值做核对。
//
// 每行只留：kind（去向 / 来源）、from / to（状态键）、amount（公斤）；
// 作废行由导入流程再落成真正的订单取消，并把没覆盖上的零头写在 manualKg 上。

import { diffProductionRows } from './productionDiff.js'
import { DOC_KEY_IMPORT_DIFF, isIndexedDbAvailable, readDocument, writeDocument } from './repo.js'
import { isManualSkuId, parseProductColorSkuId } from '../utils/inventory.js'

// v7 起按排期明细行比对；v8 起「上一份没有明细」时用排期行的下单日期认领昨日订单；
// v9 起「新增 / 消失」改为主面板 SKU 集合差；v10 起只记新增（不再记消失）并带本次缺出码率的新 SKU 名单。
// v6 及更早的整表聚合口径读取时整份丢弃。
export const IMPORT_DIFF_VERSION = 10
// 留最近几份就够回看：每份只存变动的行，20 万级数据滚动导入时也不至于占满空间。
const MAX_IMPORT_DIFFS = 6

// 状态键：只用于落库和 UI 映射，改文案不用迁移数据。
export const DIFF_STATE = {
  PRODUCING: 'producing',
  PENDING_ORDER: 'pendingOrder',
  EXTERNAL: 'external',
  STOCK: 'stock',
  VOIDED: 'voided',
  PANEL: 'panel',
  NEW: 'new',
  GONE: 'gone',
}

export const DIFF_KIND = {
  TO_PRODUCING: 'toProducing',
  TO_STOCK: 'toStock',
  VOIDED: 'voided',
  ADDED: 'added',
  REMOVED: 'removed',
}

// 公斤数可能带两位小数，比较时按 0.005 抹掉浮点噪声。
const EPSILON = 0.005

let cache = null

function numberOrNull(value) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number * 100) / 100 : null
}

function snapshotOf(item, pendingTotals) {
  const skuId = String(item?.skuId ?? '').trim()
  // 排期快照里还没回货的重量（公斤）；没有这一列时按 0，不是「未知」。
  const producing = numberOrNull(item?.producing) ?? 0
  // 导入前的「昨日已下单」公斤数；由订单流水按昨天自然日算好传进来。
  const pendingKg = numberOrNull(pendingTotals?.get?.(skuId)) ?? 0
  const parts = parseProductColorSkuId(skuId)
  return {
    skuId,
    product: String(item?.product ?? '').trim() || parts.product,
    color: String(item?.color ?? '').trim() || parts.color,
    producing,
    pendingKg,
  }
}

function rowOf(snapshot, kind, from, to, amount, extra = {}) {
  return {
    skuId: snapshot.skuId,
    product: snapshot.product,
    color: snapshot.color,
    kind,
    from,
    to,
    // 新增 / 消失是集合变化、没有公斤数，留 null 让界面 / 导出显示「—」。
    amount: amount === undefined || amount === null ? null : numberOrNull(amount) ?? 0,
    ...extra,
  }
}

/**
 * 进导入前抓一份旧值（库存行 + 上一份排期明细 + 导入前的「昨日已下单」）。
 * @param {{skuId?: string}[]} items
 * @param {Map<string, number>|null} [pendingTotals] 昨日已下单（skuId → 公斤）
 * @param {object[]} [productionRows] 上一份排期明细
 */
export function captureImportBaseline(items, pendingTotals = null, productionRows = []) {
  const baseline = new Map()
  for (const item of items ?? []) {
    const snapshot = snapshotOf(item, pendingTotals)
    if (snapshot.skuId) baseline.set(snapshot.skuId, snapshot)
  }
  return {
    items: baseline,
    productionRows: Array.isArray(productionRows) ? productionRows : [],
  }
}

function emptySummary(total) {
  return {
    total,
    added: 0,
    removed: 0,
    toProducing: 0,
    toStock: 0,
    voided: 0,
    unchanged: 0,
    toProducingKg: 0,
    toStockKg: 0,
    voidedKg: 0,
    shortKg: 0,
  }
}

function normalizeBaseline(baseline) {
  if (baseline instanceof Map) return { items: baseline, productionRows: [] }
  return {
    items: baseline?.items instanceof Map ? baseline.items : new Map(),
    productionRows: Array.isArray(baseline?.productionRows) ? baseline.productionRows : [],
  }
}

function itemOf(item) {
  const skuId = String(item?.skuId ?? '').trim()
  const parts = parseProductColorSkuId(skuId)
  return {
    skuId,
    product: String(item?.product ?? '').trim() || parts.product,
    color: String(item?.color ?? '').trim() || parts.color,
  }
}

// 主面板 SKU 集合差（新增的唯一口径）：只监控新增，不再产消失行——
//   新增 = 导入后总表里有、导入前主面板没有。只看 skuId 在不在，不要求排期 / 生产中 / 库存有量；
//   手工 SKU 不是三张分表带来的，排除。
function buildSkuSetDiff(previousItems, items) {
  const currentItems = new Map()
  for (const item of items ?? []) {
    const snapshot = itemOf(item)
    if (snapshot.skuId) currentItems.set(snapshot.skuId, snapshot)
  }
  const added = []
  for (const [skuId, snapshot] of currentItems) {
    if (!isManualSkuId(skuId) && !previousItems.has(skuId)) added.push(snapshot)
  }
  return { currentItems, added }
}

// 集合差 → 报表行：新增（— → 主面板），不带公斤数。
function skuSetRows(skuChanges) {
  const rows = []
  for (const snapshot of skuChanges.added) {
    rows.push(rowOf(snapshot, DIFF_KIND.ADDED, DIFF_STATE.NEW, DIFF_STATE.PANEL))
  }
  return rows
}

// 本次导入缺出码率的新 SKU 名单（按品名 / 颜色去重，给弹窗「新增缺出码率」用）。
function normalizeMissingRateSkus(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const result = []
  for (const item of list) {
    const product = String(item?.product ?? '').trim()
    const color = String(item?.color ?? '').trim()
    if (!product || !color) continue
    const key = `${product}|${color}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({
      product,
      color,
      treeCategory: String(item?.treeCategory ?? '').trim(),
    })
  }
  return result
}

/**
 * 有排期明细时的按行比对：
 *   进仓 = 消失 / 变小的旧批次；进入生产 = 新出现 / 变大的批次。
 *   「昨日已下单」用新进入批次重量结算，老批次退出不参与，避免聚合 delta 互相抵消。
 *   新增由主面板 SKU 集合差统一产出，这里只对导入前后都在主面板的 SKU 判生产迁移。
 */
function buildProductionImportDiff(previousItems, previousRows, currentRows, skuChanges, options) {
  const {
    at,
    files,
    dataDate,
    businessDate,
    settlement = null,
    missingRateSkus = [],
  } = options
  const { currentItems } = skuChanges

  const compared = diffProductionRows(previousRows, currentRows)
  const rows = skuSetRows(skuChanges)
  const added = skuChanges.added.length
  let unchanged = 0
  let toProducing = 0
  let toStock = 0
  let voided = 0
  let toProducingKg = 0
  let toStockKg = 0
  let voidedKg = 0
  let shortTotalKg = 0

  for (const [skuId, result] of compared) {
    const beforeItem = previousItems.get(skuId)
    const afterItem = currentItems.get(skuId)
    // 新增 / 消失已由集合差统一产出；排期里有、但导入前后主面板都没有的 SKU
    // （不在产品资料字典 / 不在总表）不属于主面板变化，也不在这里列「生产中」。
    if (!beforeItem || !afterItem) continue
    const item = afterItem
    const pending = Number(beforeItem?.pendingKg) || 0

    if (result.exitedKg > EPSILON) {
      rows.push(rowOf(item, DIFF_KIND.TO_STOCK, DIFF_STATE.PRODUCING, DIFF_STATE.STOCK, result.exitedKg))
      toStock += 1
      toStockKg += result.exitedKg
    }

    // 昨日已下单只判定一次：进排期多少就是多少（少下 / 多下都不回写订单）。
    // 多下的部分不再单列「外部」——那会让同一 SKU 出现两行、像是另一批货；
    // 把实际进排期量写在本行，多出的量挂在 extraKg 上标注「多下 X」。
    // 作废只留给「整单都没进排期」，由 applyAutoVoid 按整单取消后再单独成行。
    const shortKg = Math.max(0, pending - result.enteredKg)
    const extraKg = Math.max(0, result.enteredKg - pending)
    if (pending > EPSILON && result.enteredKg > EPSILON) {
      rows.push(
        rowOf(item, DIFF_KIND.TO_PRODUCING, DIFF_STATE.PENDING_ORDER, DIFF_STATE.PRODUCING, result.enteredKg, {
          shortKg: shortKg > EPSILON ? shortKg : 0,
          extraKg: extraKg > EPSILON ? extraKg : 0,
          review: Boolean(result.duplicate),
        }),
      )
      toProducing += 1
      toProducingKg += result.enteredKg
      shortTotalKg += shortKg
    } else if (result.enteredKg > EPSILON) {
      // 没有昨日订单、排期里却出现了：外单 / 提前备货，记「外部」。
      rows.push(
        rowOf(item, DIFF_KIND.TO_PRODUCING, DIFF_STATE.EXTERNAL, DIFF_STATE.PRODUCING, result.enteredKg),
      )
      toProducing += 1
      toProducingKg += result.enteredKg
    }
    if (result.enteredKg <= EPSILON && pending > EPSILON) {
      // 一根排期行都没进：可能是整单没下成，也可能是配不唯一 —— 标待核实时不自动取消。
      rows.push(
        rowOf(item, DIFF_KIND.VOIDED, DIFF_STATE.PENDING_ORDER, DIFF_STATE.VOIDED, pending, {
          review: Boolean(result.duplicate),
        }),
      )
      voided += 1
      voidedKg += pending
    }
    unchanged += result.unchangedRows.length
  }

  // 昨日已下单、但今天排期里完全没有这个 SKU 的生产行：仍然要提示作废。
  const processed = new Set(compared.keys())
  for (const [skuId, beforeItem] of previousItems) {
    if (processed.has(skuId)) continue
    const pending = Number(beforeItem?.pendingKg) || 0
    if (pending <= EPSILON) continue
    const item = currentItems.get(skuId) ?? beforeItem
    rows.push(
      rowOf(item, DIFF_KIND.VOIDED, DIFF_STATE.PENDING_ORDER, DIFF_STATE.VOIDED, pending),
    )
    voided += 1
    voidedKg += pending
  }

  return {
    version: IMPORT_DIFF_VERSION,
    at,
    dataDate,
    businessDate,
    settlement,
    files: { inventory: files.inventory ?? '', sales: files.sales ?? '' },
    initial: false,
    summary: {
      total: currentItems.size,
      added,
      removed: 0,
      toProducing,
      toStock,
      voided,
      unchanged,
      toProducingKg: numberOrNull(toProducingKg) ?? 0,
      toStockKg: numberOrNull(toStockKg) ?? 0,
      voidedKg: numberOrNull(voidedKg) ?? 0,
      shortKg: numberOrNull(shortTotalKg) ?? 0,
    },
    missingRateSkus,
    rows,
  }
}

/**
 * 新旧两批导入结果比一次，返回可以直接渲染 / 导出的迁移记录。
 * 第一次导入（还没有旧值）只记一份「基线」，不把整表铺成「新增」。
 * @param {{items: Map<string, object>, productionRows: object[]}|Map<string, object>} baseline
 *   captureImportBaseline 的结果；也兼容旧调用直接传 Map
 * @param {object[]} items 导入后的库存行
 * @param {{at?: string, files?: {inventory?: string, sales?: string}, initial?: boolean,
 *          dataDate?: string, businessDate?: string, productionRows?: object[]}} [options]
 */
export function buildImportDiff(baseline, items, options = {}) {
  const {
    at = new Date().toISOString(),
    files = {},
    initial = false,
    dataDate = '',
    businessDate = '',
    productionRows = [],
    settlement = null,
    missingRateSkus = [],
  } = options
  const normalized = normalizeBaseline(baseline)
  const previousItems = normalized.items
  const previousRows = normalized.productionRows
  const currentRows = Array.isArray(productionRows) ? productionRows : []
  const normalizedMissingRate = normalizeMissingRateSkus(missingRateSkus)

  if (initial || previousItems.size === 0) {
    let total = 0
    for (const item of items ?? []) {
      if (String(item?.skuId ?? '').trim()) total += 1
    }
    return {
      version: IMPORT_DIFF_VERSION,
      at,
      dataDate,
      businessDate,
      settlement,
      files: { inventory: files.inventory ?? '', sales: files.sales ?? '' },
      initial: true,
      summary: emptySummary(total),
      missingRateSkus: normalizedMissingRate,
      rows: [],
    }
  }

  // 主面板 SKU 集合差（只记新增）：两条比对路径共用这一份。
  const skuChanges = buildSkuSetDiff(previousItems, items)

  // 有上一份排期明细时走按行比对；首次升级到明细口径时（上一份还没有明细）先退回聚合口径。
  if (previousRows.length > 0) {
    return buildProductionImportDiff(previousItems, previousRows, currentRows, skuChanges, {
      at,
      files,
      dataDate,
      businessDate,
      settlement,
      missingRateSkus: normalizedMissingRate,
    })
  }
  return buildAggregateImportDiff(
    previousItems,
    items,
    {
      at,
      files,
      initial,
      dataDate,
      businessDate,
      currentRows,
      settlement,
      missingRateSkus: normalizedMissingRate,
    },
    skuChanges,
  )
}

/**
 * 旧口径：没有排期明细时按 SKU 聚合 delta 比对（手动导入总表）。
 */
function buildAggregateImportDiff(
  previous,
  items,
  {
    at = new Date().toISOString(),
    files = {},
    initial = false,
    dataDate = '',
    businessDate = '',
    currentRows = [],
    settlement = null,
    missingRateSkus = [],
  } = {},
  skuChanges,
) {
  if (initial || previous.size === 0) {
    let total = 0
    for (const item of items ?? []) {
      if (String(item?.skuId ?? '').trim()) total += 1
    }
    return {
      version: IMPORT_DIFF_VERSION,
      at,
      dataDate,
      businessDate,
      settlement,
      files: { inventory: files.inventory ?? '', sales: files.sales ?? '' },
      initial: true,
      summary: emptySummary(total),
      missingRateSkus,
      rows: [],
    }
  }

  const rows = skuSetRows(skuChanges)
  let unchanged = 0
  let toProducingKg = 0
  let toStockKg = 0
  let voidedKg = 0
  let shortTotalKg = 0

  // 没有上一份排期明细时，用本次排期行认领昨天下的单：
  //   优先「下单日期落在本次结算区间内」的行；对不上就退回该 SKU 今天的排期总量。
  // 口径：只要今天还能按 SKU 匹配到排期行，就算「进了排期」，量差标少下 / 多下；
  // 只有整个 SKU 一根排期行都没有，才是「未进排期」。
  const settleFrom = String(settlement?.from ?? dataDate ?? '')
  const settleTo = String(settlement?.to ?? dataDate ?? '')
  const arrivedBySku = new Map()
  const todayKgBySku = new Map()
  for (const row of Array.isArray(currentRows) ? currentRows : []) {
    const skuId = String(row?.skuId ?? '').trim()
    if (!skuId) continue
    const weightKg = Number(row?.weightKg)
    if (!(weightKg > EPSILON)) continue
    todayKgBySku.set(skuId, (todayKgBySku.get(skuId) ?? 0) + weightKg)
    const orderDate = String(row?.orderDate ?? '').trim()
    if (!settleFrom || !settleTo) continue
    if (orderDate < settleFrom || orderDate > settleTo) continue
    arrivedBySku.set(skuId, (arrivedBySku.get(skuId) ?? 0) + weightKg)
  }

  for (const item of items ?? []) {
    const after = snapshotOf(item)
    if (!after.skuId) continue
    const before = previous.get(after.skuId)
    if (!before) continue // 新增由主面板 SKU 集合差统一产出

    const delta = after.producing - before.producing
    const pending = before.pendingKg
    const arrived = arrivedBySku.get(after.skuId) ?? 0
    const todayKg = todayKgBySku.get(after.skuId) ?? 0

    if (pending > EPSILON) {
      // 只要今天还能按 SKU 匹配到排期行，就算进了排期：实际进多少按排期行算，
      // 与下单量的差额标「少下」或「多下」，订单不回写。
      const enteredKg = arrived > EPSILON ? arrived : todayKg
      if (enteredKg > EPSILON) {
        const shortKg = Math.max(0, pending - enteredKg)
        const extraKg = Math.max(0, enteredKg - pending)
        rows.push(
          rowOf(after, DIFF_KIND.TO_PRODUCING, DIFF_STATE.PENDING_ORDER, DIFF_STATE.PRODUCING, enteredKg, {
            shortKg: shortKg > EPSILON ? shortKg : 0,
            extraKg: extraKg > EPSILON ? extraKg : 0,
          }),
        )
        toProducingKg += enteredKg
        shortTotalKg += shortKg
        if (delta < -EPSILON) {
          rows.push(rowOf(after, DIFF_KIND.TO_STOCK, DIFF_STATE.PRODUCING, DIFF_STATE.STOCK, -delta))
          toStockKg += -delta
        }
        continue
      }
      // 一根排期行都没有：整单没进排期。上一份还有在产（老快照）时只标待核实，不自动取消。
      rows.push(
        rowOf(before, DIFF_KIND.VOIDED, DIFF_STATE.PENDING_ORDER, DIFF_STATE.VOIDED, pending, {
          review: before.producing > EPSILON,
        }),
      )
      voidedKg += pending
      continue
    }

    if (Math.abs(delta) < EPSILON) {
      unchanged += 1
      continue
    }

    if (delta < 0) {
      // 生产中的下降是回仓 / 进仓。
      rows.push(rowOf(after, DIFF_KIND.TO_STOCK, DIFF_STATE.PRODUCING, DIFF_STATE.STOCK, -delta))
      toStockKg += -delta
      continue
    }

    // 昨天没在本系统下单、今天排期里却冒出量：来源未知（外单 / 提前备货），记「外部」。
    rows.push(rowOf(after, DIFF_KIND.TO_PRODUCING, DIFF_STATE.EXTERNAL, DIFF_STATE.PRODUCING, delta))
    toProducingKg += delta
  }

  const count = (kind) => rows.filter((row) => row.kind === kind).length

  return {
    version: IMPORT_DIFF_VERSION,
    at,
    dataDate,
    businessDate,
    settlement,
    files: { inventory: files.inventory ?? '', sales: files.sales ?? '' },
    initial: false,
    summary: {
      total: skuChanges.currentItems.size,
      added: skuChanges.added.length,
      removed: 0,
      toProducing: count(DIFF_KIND.TO_PRODUCING),
      toStock: count(DIFF_KIND.TO_STOCK),
      voided: count(DIFF_KIND.VOIDED),
      unchanged,
      toProducingKg: numberOrNull(toProducingKg) ?? 0,
      toStockKg: numberOrNull(toStockKg) ?? 0,
      voidedKg: numberOrNull(voidedKg) ?? 0,
      shortKg: numberOrNull(shortTotalKg) ?? 0,
    },
    missingRateSkus,
    rows,
  }
}

/**
 * 落一份 diff：先更新内存（最新在前），再写文档。写失败不抛错 ——
 * 报表丢了不影响导入本身，下一次导入会重新算一份。
 */
export async function saveImportDiff(diff) {
  if (!diff) return cache ?? []
  cache = [diff, ...(cache ?? [])].slice(0, MAX_IMPORT_DIFFS)
  if (!isIndexedDbAvailable()) return cache
  try {
    await writeDocument(DOC_KEY_IMPORT_DIFF, { version: IMPORT_DIFF_VERSION, entries: cache })
  } catch (error) {
    console.warn('保存 SKU 数据变动失败', error)
  }
  return cache
}

/** 读最近几份变动记录；旧版本整份丢弃，没有数据或读失败时返回空数组。 */
export async function loadImportDiffs() {
  if (Array.isArray(cache)) return cache
  if (!isIndexedDbAvailable()) {
    cache = []
    return cache
  }
  try {
    const record = await readDocument(DOC_KEY_IMPORT_DIFF)
    const entries = Array.isArray(record?.entries) ? record.entries : []
    cache = entries.filter(
      (entry) =>
        entry?.version === IMPORT_DIFF_VERSION && entry.summary && Array.isArray(entry.rows),
    )
    return cache
  } catch (error) {
    console.warn('读取 SKU 数据变动失败', error)
    cache = []
    return cache
  }
}
