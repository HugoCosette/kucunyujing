import { gunzipSync, strFromU8 } from 'fflate'

// 事实层（导入的库存 + 销售表）与计划层（需安排 / 撤销快照）之间的序列化口径。
// 三层数据绝不互相覆盖：快照只留事实，需安排一律按 skuId 单独存、加载时重新挂回行上。

export const PAYLOAD_VERSION = 1

// 快照里不保存 planned：回滚到旧导入时不能把本周的备货决定一起回滚掉。
const ITEM_ARRAY_FIELDS = ['monthSales', 'monthCounts']

function plainItem(item) {
  const copy = { ...item, planned: null }
  // 数组字段是 Vue 的响应式代理，展开成普通数组后才好压缩与还原。
  for (const field of ITEM_ARRAY_FIELDS) {
    const value = copy[field]
    if (Array.isArray(value)) copy[field] = [...value]
  }
  return copy
}

export function serializeSalesSheet(sheet) {
  if (!sheet) return null
  return {
    fileName: sheet.fileName ?? '',
    sheetName: sheet.sheetName ?? '',
    // 滚动月桶（旧 → 新，YYYY-MM）：界面列头、环比取月和近 N 个月窗口都按它定位
    monthKeys: Array.isArray(sheet.monthKeys) ? [...sheet.monthKeys] : [],
    metricFields: Array.isArray(sheet.metricFields) ? [...sheet.metricFields] : [],
    baseIndex: Number.isFinite(sheet.baseIndex) ? sheet.baseIndex : null,
    salesRange: sheet.salesRange ?? null,
    // Map 直接 JSON.stringify 会变成 {}，必须转成二维数组。
    bySku: sheet.bySku instanceof Map ? [...sheet.bySku.entries()] : [],
  }
}

// 旧快照（v1）只存了 12 个数字月份 + baselineMonth：有数据日时按它反推 YYYY-MM，
// 反推不出来就留空（环比显示「未覆盖该月」，加权月销量退回按数组尾部取基准）。
function migrateLegacyMonthKeys(raw, dataDate) {
  const months = Array.isArray(raw?.months) ? raw.months : []
  if (!months.length) return []
  const matched = /^(\d{4})-\d{2}-\d{2}$/.exec(String(dataDate ?? ''))
  if (!matched) return []
  const dataYear = Number(matched[1])
  const baseline = Number.isFinite(raw?.baselineMonth) ? Number(raw.baselineMonth) : 12
  const dataMonth = Number(String(dataDate).slice(5, 7)) || 12
  const anchorYear = dataMonth < baseline ? dataYear - 1 : dataYear
  const keys = []
  for (let month = 1; month <= 12; month += 1) {
    if (!months.includes(month)) continue
    const year = month > baseline ? anchorYear - 1 : anchorYear
    keys.push(`${year}-${String(month).padStart(2, '0')}`)
  }
  return keys
}

export function reviveSalesSheet(raw, { dataDate = '' } = {}) {
  if (!raw) return null
  const monthKeys = Array.isArray(raw.monthKeys) && raw.monthKeys.length
    ? [...raw.monthKeys]
    : migrateLegacyMonthKeys(raw, dataDate)
  return {
    fileName: raw.fileName ?? '',
    sheetName: raw.sheetName ?? '',
    monthKeys,
    metricFields: Array.isArray(raw.metricFields) ? [...raw.metricFields] : [],
    baseIndex: Number.isFinite(raw.baseIndex) ? raw.baseIndex : null,
    salesRange: raw.salesRange ?? null,
    bySku: new Map(Array.isArray(raw.bySku) ? raw.bySku : []),
  }
}

// 快照正文：事实层整份 JSON 文本，压缩交给 Worker。
// 注意：正文里不放时间戳，否则同一份文件重复导入会算出不同的内容哈希，5 个名额会被同一份数据占满。
export function buildSnapshotText(store, meta = {}) {
  const payload = {
    version: PAYLOAD_VERSION,
    meta: {
      inventoryFileName: meta.inventoryFileName ?? '',
      salesFileName: meta.salesFileName ?? '',
    },
    items: store.inventoryItems.map(plainItem),
    // 生产排期明细：保留上一份快照的批次行，导入后按行比对「新进入 / 停留 / 退出」。
    productionRows: Array.isArray(store.productionRows)
      ? store.productionRows.map((row) => ({ ...row }))
      : [],
    sales: serializeSalesSheet(store.salesSheet),
  }
  return JSON.stringify(payload)
}

export function parseSnapshotText(text, options = {}) {
  const payload = JSON.parse(text)
  return {
    items: Array.isArray(payload.items) ? payload.items : [],
    productionRows: Array.isArray(payload.productionRows) ? payload.productionRows : [],
    salesSheet: reviveSalesSheet(payload.sales, options),
    meta: payload.meta ?? {},
  }
}

export function gunzipText(bytes) {
  return strFromU8(gunzipSync(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)))
}

function skuIdOf(item) {
  return String(item?.skuId ?? '').trim()
}

// 计划层：需安排以 skuId 为键（导入后行 id 会重排，用 id 会错位）。
// 已有但当前快照里没有的 SKU 保留在 plans 里，等它重新出现时自动挂回。
export function collectPlanLayer(store, previousPlans = {}) {
  const plans = { ...previousPlans }
  const skuIdById = new Map()

  for (const item of store.inventoryItems) {
    const skuId = skuIdOf(item)
    if (skuId) skuIdById.set(item.id, skuId)
    const planned = Number(item.planned)
    if (!skuId) continue
    if (Number.isFinite(planned) && planned > 0) plans[skuId] = planned
    else delete plans[skuId]
  }

  const undoHistory = {}
  for (const [id, undo] of Object.entries(store.plannedUndoHistory ?? {})) {
    const skuId = skuIdById.get(Number(id))
    if (!skuId || !undo) continue
    undoHistory[skuId] = {
      previousPlanned: Number.isFinite(undo.previousPlanned) ? undo.previousPlanned : null,
    }
  }

  return { plans, undoHistory }
}

// 把计划层按 skuId 挂回事实层；挂不上的（快照里已没有这个 SKU）跳过，plans 里仍然保留。
export function applyPlanLayer(items, layer = {}) {
  const itemBySkuId = new Map()
  for (const item of items) {
    item.planned = null
    const skuId = skuIdOf(item)
    if (skuId) itemBySkuId.set(skuId, item)
  }

  let unmatched = 0
  for (const [skuId, planned] of Object.entries(layer.plans ?? {})) {
    const item = itemBySkuId.get(skuId)
    if (!item) {
      unmatched += 1
      continue
    }
    item.planned = planned
  }

  const plannedUndoHistory = {}
  for (const [skuId, undo] of Object.entries(layer.undoHistory ?? {})) {
    const item = itemBySkuId.get(skuId)
    if (!item || !undo) continue
    plannedUndoHistory[item.id] = {
      previousPlanned: Number.isFinite(undo.previousPlanned) ? undo.previousPlanned : null,
    }
  }

  return { plannedUndoHistory, unmatched }
}

// 服务端只存计划量、不存客户端撤销栈：凡需安排 > 0 都按「已采纳、撤销即清零」补一份撤销快照。
// 启动 bootstrap 与 SSE 整份同步共用同一口径——否则刷新后已采纳的行会变成可编辑、撤销按钮消失。
export function undoHistoryForPlans(plans) {
  const undoHistory = {}
  for (const [skuId, qty] of Object.entries(plans ?? {})) {
    if (Number(qty) > 0) undoHistory[skuId] = { previousPlanned: 0 }
  }
  return undoHistory
}
