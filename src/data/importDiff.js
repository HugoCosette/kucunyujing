// 「SKU 数据变动」的唯一实现：每次导入前抓一份旧值，导入后逐字段比一次。
// 主面板是全量数据，看不出「今天我们的单动了没」；这份 diff 只回答那一个问题。
//
// 只比订单信号 —— 生产排单（排单累计）与回货（入仓累计）：
//   一张单的轨迹是 下单（本地订单流水）→ 排单 → 回货（清账，在途归零），
//   导入侧能看到的只有后两步。
// 在仓库存不参与：它是「库存结存表」的当日结果（混着出库），只用来算理论 / 预计库存，
// 不能拿来判断我们的单到没到 —— 到仓只认回货明细（出入库明细没有生产入库单据）。
// 周销量是滚动 7 天窗口，也不是订单信号。
// 派生值（理论库存、预计库存、预警灯、建议需安排）同理不进 diff：它们跟着配置变。

import { DOC_KEY_IMPORT_DIFF, isIndexedDbAvailable, readDocument, writeDocument } from './repo.js'

// v3 起「入仓」来自回货明细的入仓累计列；v2 存的是 producedIn，读取时整份丢弃。
export const IMPORT_DIFF_VERSION = 3
// 留最近几份就够回看：每份只存变动的行，20 万级数据滚动导入时也不至于占满空间。
const MAX_IMPORT_DIFFS = 6

// 字段顺序就是弹窗里的展示顺序；unit 只影响文案。
const IMPORT_DIFF_FIELDS = [
  { key: 'producing', label: '排单', unit: '公斤' },
  { key: 'arrivedIn', label: '入仓', unit: '公斤' },
]

const FIELD_KEYS = IMPORT_DIFF_FIELDS.map((field) => field.key)
// 公斤数可能带两位小数，比较时按 0.005 抹掉浮点噪声。
const EPSILON = 0.005

let cache = null

function numberOrNull(value) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number * 100) / 100 : null
}

function snapshotOf(item) {
  const skuId = String(item?.skuId ?? '').trim()
  return {
    skuId,
    product: String(item?.product ?? ''),
    color: String(item?.color ?? ''),
    producing: numberOrNull(item?.producing),
    // 回货明细的入仓累计（公斤）；没有这一列时按 0，不是「未知」
    arrivedIn: numberOrNull(item?.arrivedIn) ?? 0,
  }
}

function sameValue(left, right) {
  if (left === null && right === null) return true
  if (left === null || right === null) return false
  return Math.abs(left - right) < EPSILON
}

/**
 * 进导入前抓一份旧值（只留要比的字段）。用 Map<skuId, 快照>，导入后按唯一标识对齐。
 * @param {{skuId?: string}[]} items
 */
export function captureImportBaseline(items) {
  const baseline = new Map()
  for (const item of items ?? []) {
    const snapshot = snapshotOf(item)
    if (snapshot.skuId) baseline.set(snapshot.skuId, snapshot)
  }
  return baseline
}

/**
 * 新旧两批库存行逐字段比一次，返回可以直接渲染 / 导出的 diff。
 * 第一次导入（还没有旧值）只记一份「基线」，不把整表铺成「新增」——
 * 2 万个 SKU 全算新增没有信息量，真正的变化从第二次导入才开始。
 * @param {Map<string, object>} baseline captureImportBaseline 的结果
 * @param {object[]} items 导入后的库存行
 * @param {{at?: string, files?: {inventory?: string, sales?: string}, initial?: boolean}} [options]
 *   initial: 用种子启动后的第一次导入，只记基线
 */
export function buildImportDiff(baseline, items, { at = new Date().toISOString(), files = {}, initial = false } = {}) {
  const previous = baseline instanceof Map ? baseline : new Map()
  const fieldCounts = {}
  for (const key of FIELD_KEYS) fieldCounts[key] = 0

  if (initial || previous.size === 0) {
    let total = 0
    for (const item of items ?? []) {
      if (String(item?.skuId ?? '').trim()) total += 1
    }
    return {
      version: IMPORT_DIFF_VERSION,
      at,
      files: { inventory: files.inventory ?? '', sales: files.sales ?? '' },
      initial: true,
      summary: {
        total,
        added: 0,
        removed: 0,
        changed: 0,
        unchanged: 0,
        fieldCounts,
      },
      rows: [],
    }
  }

  const rows = []
  let unchanged = 0
  const seen = new Set()

  for (const item of items ?? []) {
    const after = snapshotOf(item)
    if (!after.skuId) continue
    seen.add(after.skuId)
    const before = previous.get(after.skuId)

    if (!before) {
      rows.push({ ...after, kind: 'added', changes: [] })
      continue
    }

    const changes = []
    for (const field of IMPORT_DIFF_FIELDS) {
      const from = before[field.key] ?? null
      const to = after[field.key] ?? null
      if (sameValue(from, to)) continue
      changes.push({
        key: field.key,
        label: field.label,
        unit: field.unit,
        from,
        to,
        delta: from === null || to === null ? null : numberOrNull(to - from),
      })
      fieldCounts[field.key] += 1
    }

    if (!changes.length) {
      unchanged += 1
      continue
    }
    rows.push({ ...after, kind: 'changed', changes })
  }

  let removed = 0
  for (const [skuId, before] of previous) {
    if (seen.has(skuId)) continue
    removed += 1
    rows.push({ ...before, kind: 'removed', changes: [] })
  }

  const added = rows.filter((row) => row.kind === 'added').length
  const changed = rows.filter((row) => row.kind === 'changed').length

  return {
    version: IMPORT_DIFF_VERSION,
    at,
    files: { inventory: files.inventory ?? '', sales: files.sales ?? '' },
    initial: false,
    summary: {
      total: seen.size,
      added,
      removed,
      changed,
      unchanged,
      fieldCounts,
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

/** 读最近几份变动记录；旧版本（v1 字段口径）整份丢弃，没有数据或读失败时返回空数组。 */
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
