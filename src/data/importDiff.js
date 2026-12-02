// 「SKU 数据变动」的唯一实现：每次导入前抓一份旧值（库存行 + 上一份排期明细），
// 导入后按唯一标识比一次「生产中」，把变化写成一条「从哪个状态 → 到哪个状态、搬了多少公斤」的记录。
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

// v7 起按排期明细行比对；v6 及更早的整表聚合口径读取时整份丢弃。
export const IMPORT_DIFF_VERSION = 7
// 留最近几份就够回看：每份只存变动的行，20 万级数据滚动导入时也不至于占满空间。
const MAX_IMPORT_DIFFS = 6

// 状态键：只用于落库和 UI 映射，改文案不用迁移数据。
export const DIFF_STATE = {
  PRODUCING: 'producing',
  PENDING_ORDER: 'pendingOrder',
  EXTERNAL: 'external',
  STOCK: 'stock',
  VOIDED: 'voided',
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
  return {
    skuId,
    product: String(item?.product ?? ''),
    color: String(item?.color ?? ''),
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
    amount: numberOrNull(amount) ?? 0,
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
  return {
    skuId: String(item?.skuId ?? '').trim(),
    product: String(item?.product ?? ''),
    color: String(item?.color ?? ''),
  }
}

/**
 * 有排期明细时的按行比对：
 *   进仓 = 消失 / 变小的旧批次；进入生产 = 新出现 / 变大的批次。
 *   「昨日已下单」用新进入批次重量结算，老批次退出不参与，避免聚合 delta 互相抵消。
 */
function buildProductionImportDiff(previousItems, items, previousRows, currentRows, options) {
  const { at, files, dataDate, businessDate } = options
  const currentItems = new Map()
  for (const item of items ?? []) {
    const snapshot = itemOf(item)
    if (snapshot.skuId) currentItems.set(snapshot.skuId, snapshot)
  }

  const compared = diffProductionRows(previousRows, currentRows)
  const rows = []
  let added = 0
  let removed = 0
  let unchanged = 0
  let toProducing = 0
  let toStock = 0
  let voided = 0
  let toProducingKg = 0
  let toStockKg = 0
  let voidedKg = 0

  for (const [skuId, result] of compared) {
    const beforeItem = previousItems.get(skuId)
    const afterItem = currentItems.get(skuId)
    const item = afterItem ?? beforeItem ?? { skuId, product: '', color: '' }
    const pending = Number(beforeItem?.pendingKg) || 0

    if (beforeItem && !afterItem) {
      if (result.exitedKg > EPSILON) {
        rows.push(rowOf(item, DIFF_KIND.REMOVED, DIFF_STATE.PRODUCING, DIFF_STATE.GONE, result.exitedKg))
        removed += 1
      }
      continue
    }

    if (!beforeItem && pending <= EPSILON) {
      if (result.enteredKg > EPSILON) {
        rows.push(rowOf(item, DIFF_KIND.ADDED, DIFF_STATE.NEW, DIFF_STATE.PRODUCING, result.enteredKg))
        added += 1
      }
      continue
    }

    if (result.exitedKg > EPSILON) {
      rows.push(rowOf(item, DIFF_KIND.TO_STOCK, DIFF_STATE.PRODUCING, DIFF_STATE.STOCK, result.exitedKg))
      toStock += 1
      toStockKg += result.exitedKg
    }

    const entered = Math.min(pending, result.enteredKg)
    const extra = Math.max(0, result.enteredKg - entered)
    const voidedAmount = Math.max(0, pending - entered)
    if (entered > EPSILON) {
      rows.push(
        rowOf(item, DIFF_KIND.TO_PRODUCING, DIFF_STATE.PENDING_ORDER, DIFF_STATE.PRODUCING, entered),
      )
      toProducing += 1
      toProducingKg += entered
    }
    if (extra > EPSILON) {
      rows.push(
        rowOf(item, DIFF_KIND.TO_PRODUCING, DIFF_STATE.EXTERNAL, DIFF_STATE.PRODUCING, extra),
      )
      toProducing += 1
      toProducingKg += extra
    }
    if (voidedAmount > EPSILON) {
      rows.push(
        rowOf(item, DIFF_KIND.VOIDED, DIFF_STATE.PENDING_ORDER, DIFF_STATE.VOIDED, voidedAmount, {
          review: Boolean(result.duplicate),
        }),
      )
      voided += 1
      voidedKg += voidedAmount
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
    files: { inventory: files.inventory ?? '', sales: files.sales ?? '' },
    initial: false,
    summary: {
      total: currentItems.size,
      added,
      removed,
      toProducing,
      toStock,
      voided,
      unchanged,
      toProducingKg: numberOrNull(toProducingKg) ?? 0,
      toStockKg: numberOrNull(toStockKg) ?? 0,
      voidedKg: numberOrNull(voidedKg) ?? 0,
    },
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
  } = options
  const normalized = normalizeBaseline(baseline)
  const previousItems = normalized.items
  const previousRows = normalized.productionRows
  const currentRows = Array.isArray(productionRows) ? productionRows : []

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
      files: { inventory: files.inventory ?? '', sales: files.sales ?? '' },
      initial: true,
      summary: emptySummary(total),
      rows: [],
    }
  }

  // 有上一份排期明细时走按行比对；首次升级到明细口径时（上一份还没有明细）先退回聚合口径。
  if (previousRows.length > 0) {
    return buildProductionImportDiff(previousItems, items, previousRows, currentRows, {
      at,
      files,
      dataDate,
      businessDate,
    })
  }
  return buildAggregateImportDiff(previousItems, items, {
    at,
    files,
    initial,
    dataDate,
    businessDate,
  })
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
  } = {},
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
      files: { inventory: files.inventory ?? '', sales: files.sales ?? '' },
      initial: true,
      summary: emptySummary(total),
      rows: [],
    }
  }

  const rows = []
  const seen = new Set()
  let unchanged = 0
  let toProducingKg = 0
  let toStockKg = 0
  let voidedKg = 0

  for (const item of items ?? []) {
    const after = snapshotOf(item)
    if (!after.skuId) continue
    seen.add(after.skuId)
    const before = previous.get(after.skuId)

    if (!before) {
      // 新 SKU 只有带排产量时才值得出现在这张「生产变动」报表里。
      if (after.producing > EPSILON) {
        rows.push(
          rowOf(after, DIFF_KIND.ADDED, DIFF_STATE.NEW, DIFF_STATE.PRODUCING, after.producing),
        )
        toProducingKg += after.producing
      }
      continue
    }

    const delta = after.producing - before.producing
    if (Math.abs(delta) < EPSILON) {
      if (before.pendingKg > EPSILON) {
        rows.push(
          rowOf(before, DIFF_KIND.VOIDED, DIFF_STATE.PENDING_ORDER, DIFF_STATE.VOIDED, before.pendingKg),
        )
        voidedKg += before.pendingKg
      } else {
        unchanged += 1
      }
      continue
    }

    if (delta < 0) {
      // 生产中的下降是回仓/进仓；昨天没进排期的订单同时作废，两件事都记。
      const amount = -delta
      rows.push(rowOf(after, DIFF_KIND.TO_STOCK, DIFF_STATE.PRODUCING, DIFF_STATE.STOCK, amount))
      toStockKg += amount
      if (before.pendingKg > EPSILON) {
        rows.push(
          rowOf(before, DIFF_KIND.VOIDED, DIFF_STATE.PENDING_ORDER, DIFF_STATE.VOIDED, before.pendingKg),
        )
        voidedKg += before.pendingKg
      }
      continue
    }

    // 生产中增加：先抵昨天的待排期，超出部分记「外部」（外单 / 提前备货）。
    const entered = Math.min(before.pendingKg, delta)
    const extra = delta - entered
    if (entered > EPSILON) {
      rows.push(
        rowOf(after, DIFF_KIND.TO_PRODUCING, DIFF_STATE.PENDING_ORDER, DIFF_STATE.PRODUCING, entered),
      )
      toProducingKg += entered
    }
    if (extra > EPSILON) {
      rows.push(
        rowOf(after, DIFF_KIND.TO_PRODUCING, DIFF_STATE.EXTERNAL, DIFF_STATE.PRODUCING, extra),
      )
      toProducingKg += extra
    }
    const voided = before.pendingKg - entered
    if (voided > EPSILON) {
      rows.push(
        rowOf(before, DIFF_KIND.VOIDED, DIFF_STATE.PENDING_ORDER, DIFF_STATE.VOIDED, voided),
      )
      voidedKg += voided
    }
  }

  let removed = 0
  for (const [skuId, before] of previous) {
    if (seen.has(skuId)) continue
    if (before.producing > EPSILON) {
      rows.push(
        rowOf(before, DIFF_KIND.REMOVED, DIFF_STATE.PRODUCING, DIFF_STATE.GONE, before.producing),
      )
      removed += 1
    }
  }

  const count = (kind) => rows.filter((row) => row.kind === kind).length

  return {
    version: IMPORT_DIFF_VERSION,
    at,
    dataDate,
    businessDate,
    files: { inventory: files.inventory ?? '', sales: files.sales ?? '' },
    initial: false,
    summary: {
      total: seen.size,
      added: count(DIFF_KIND.ADDED),
      removed,
      toProducing: count(DIFF_KIND.TO_PRODUCING),
      toStock: count(DIFF_KIND.TO_STOCK),
      voided: count(DIFF_KIND.VOIDED),
      unchanged,
      toProducingKg: numberOrNull(toProducingKg) ?? 0,
      toStockKg: numberOrNull(toStockKg) ?? 0,
      voidedKg: numberOrNull(voidedKg) ?? 0,
    },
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
