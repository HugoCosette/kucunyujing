// 「SKU 数据变动」的唯一实现：每次导入前抓一份旧值，导入后按唯一标识比一次「生产中」，
// 把变化写成一条「从哪个状态 → 到哪个状态、搬了多少公斤」的记录。
//
// 只看生产排期快照的「生产中」一个信号（口径见 docs/specs/滚动备货策略.md）：
//   生产中减少 = 这批货在排期里消失 = 进仓；
//   生产中增加 = 这批货进了排期 = 生产（昨日已下单 / 外部）；
//   昨天登记、今天没进排期 = 没下成 = 作废。
// 在仓库存、周销量、派生库存都不进这里：在仓是库存结存表的当日结果（混着出库），
// 对不上「我们的单到没到」，所以只按排期口径归到「进仓」，不拿在仓实值做核对。
//
// 每行只留：kind（去向 / 来源）、from / to（状态键）、amount（公斤）；
// 作废行由导入流程再落成真正的订单取消，并把没覆盖上的零头写在 manualKg 上。

import { DOC_KEY_IMPORT_DIFF, isIndexedDbAvailable, readDocument, writeDocument } from './repo.js'

// v6 起是「状态迁移 + 作废」结构；v5 及更早的字段级 / 旧迁移结构读取时整份丢弃。
export const IMPORT_DIFF_VERSION = 6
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

function rowOf(snapshot, kind, from, to, amount) {
  return {
    skuId: snapshot.skuId,
    product: snapshot.product,
    color: snapshot.color,
    kind,
    from,
    to,
    amount: numberOrNull(amount) ?? 0,
  }
}

/**
 * 进导入前抓一份旧值（只留要比的生产中，以及导入前的「昨日已下单」）。
 * @param {{skuId?: string}[]} items
 * @param {Map<string, number>|null} [pendingTotals] 昨日已下单（skuId → 公斤）
 */
export function captureImportBaseline(items, pendingTotals = null) {
  const baseline = new Map()
  for (const item of items ?? []) {
    const snapshot = snapshotOf(item, pendingTotals)
    if (snapshot.skuId) baseline.set(snapshot.skuId, snapshot)
  }
  return baseline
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

/**
 * 新旧两批库存行比一次，返回可以直接渲染 / 导出的迁移记录。
 * 第一次导入（还没有旧值）只记一份「基线」，不把整表铺成「新增」。
 * @param {Map<string, object>} baseline captureImportBaseline 的结果
 * @param {object[]} items 导入后的库存行
 * @param {{at?: string, files?: {inventory?: string, sales?: string}, initial?: boolean}} [options]
 *   initial: 用种子启动后的第一次导入，只记基线
 */
export function buildImportDiff(
  baseline,
  items,
  {
    at = new Date().toISOString(),
    files = {},
    initial = false,
    dataDate = '',
    businessDate = '',
  } = {},
) {
  const previous = baseline instanceof Map ? baseline : new Map()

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
