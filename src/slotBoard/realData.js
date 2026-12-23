import {
  createDataKeyResolver,
  kilogramForQuantity,
} from '../cleaning/engine.js'

function cleanText(value) {
  return String(value ?? '').trim()
}

function normalizeDay(value) {
  const text = cleanText(value)
  const matched = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(text)
  if (!matched) return text
  return `${matched[1]}-${String(matched[2]).padStart(2, '0')}-${String(matched[3]).padStart(2, '0')}`
}

function stockRollValues(row) {
  if (Array.isArray(row)) {
    return {
      product: cleanText(row[0]),
      color: cleanText(row[1]),
      rollsRaw: row[2],
    }
  }
  return {
    product: cleanText(row?.['品名'] ?? row?.['产品名'] ?? row?.product),
    color: cleanText(row?.['颜色'] ?? row?.['天鸿颜色'] ?? row?.color),
    rollsRaw: row?.['条数'] ?? row?.rolls ?? row?.rollCount,
  }
}

function ledgerRowValues(row) {
  if (Array.isArray(row)) {
    return {
      product: cleanText(row[0]),
      color: cleanText(row[1]),
      unit: cleanText(row[2]),
      quantityRaw: row[3],
      date: normalizeDay(row[4]),
    }
  }
  return {
    product: cleanText(row?.product ?? row?.['品名']),
    color: cleanText(row?.color ?? row?.['颜色']),
    unit: cleanText(row?.unit ?? row?.['单位']),
    quantityRaw: row?.quantity ?? row?.qty ?? row?.['出库数量'],
    date: normalizeDay(row?.date ?? row?.['做账日期']),
  }
}

function normalizeDurationDays(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const matched = String(value).match(/-?\d+(?:\.\d+)?/)
  return matched ? Number(matched[0]) : null
}

// 回货缓存行序：品名、颜色、回货日期、实际胚布用量、生产卡号、缸号、
// 染厂、供应商、跟单人、下单日期、时长、货期程度、排单备注。
function returnRowValues(row) {
  if (Array.isArray(row)) {
    return {
      product: cleanText(row[0]),
      color: cleanText(row[1]),
      returnDate: normalizeDay(row[2]),
      weightKg: Number(row[3]),
      cardNo: cleanText(row[4]),
      tankNo: cleanText(row[5]),
      factory: cleanText(row[6]),
      supplier: cleanText(row[7]),
      follower: cleanText(row[8]),
      orderDate: normalizeDay(row[9]),
      durationDays: normalizeDurationDays(row[10]),
      grade: cleanText(row[11]),
      note: cleanText(row[12]),
    }
  }
  return {
    product: cleanText(row?.product ?? row?.['品名']),
    color: cleanText(row?.color ?? row?.['天鸿颜色'] ?? row?.['颜色']),
    returnDate: normalizeDay(row?.returnDate ?? row?.['回货日期']),
    weightKg: Number(row?.weightKg ?? row?.qtyKg ?? row?.['实际胚布用量']),
    cardNo: cleanText(row?.cardNo ?? row?.['生产卡号']),
    tankNo: cleanText(row?.tankNo ?? row?.['缸号']),
    factory: cleanText(row?.factory ?? row?.['染厂名称']),
    supplier: cleanText(row?.supplier ?? row?.['供应商']),
    follower: cleanText(row?.follower ?? row?.['跟单人']),
    orderDate: normalizeDay(row?.orderDate ?? row?.['下单日期']),
    durationDays: normalizeDurationDays(row?.durationDays ?? row?.duration ?? row?.['时长']),
    grade: cleanText(row?.grade ?? row?.['货期程度']),
    note: cleanText(row?.note ?? row?.['排单备注'] ?? row?.memo),
  }
}

/**
 * 把库存结存原表的「品名 / 颜色 / 条数」汇总到当前可见 SKU。
 * 优先用与清洗引擎相同的键匹配规则，避免同义产品名、颜色尾部装饰被拆成两行。
 */
export function buildStockRollMap(rows = [], skuIds = []) {
  const resolve = createDataKeyResolver(skuIds)
  const totals = new Map()
  const stats = {
    sourceRows: 0,
    matchedRows: 0,
    unmatchedRows: 0,
    invalidRows: 0,
    negativeRows: 0,
  }

  for (const row of rows ?? []) {
    const { product, color, rollsRaw } = stockRollValues(row)
    if (!product || !color) continue
    const rolls = Number(rollsRaw)
    if (!Number.isFinite(rolls)) {
      stats.invalidRows += 1
      continue
    }
    stats.sourceRows += 1
    if (rolls < 0) stats.negativeRows += 1
    const skuId = resolve(`${product}|${color}`)
    if (!skuId) {
      stats.unmatchedRows += 1
      continue
    }
    stats.matchedRows += 1
    totals.set(skuId, (totals.get(skuId) ?? 0) + rolls)
  }

  return { bySku: totals, stats }
}

/**
 * 把销售明细湖的逐日出库行汇总到 SKU / 日期（公斤）。
 * 明细湖里的出库数量按来源单位的公斤系数换算；退货等没有出库数量的行不会计入。
 */
export function buildLedgerOutboundFlows(
  ledgerRows = [],
  rows = [],
  { dateFrom = '', dateTo = '' } = {},
) {
  const rowBySku = new Map((rows ?? []).map((row) => [row.skuId, row]))
  const resolve = createDataKeyResolver([...rowBySku.keys()])
  const totals = new Map()
  const stats = {
    sourceRows: 0,
    matchedRows: 0,
    unmatchedRows: 0,
    unconvertedRows: 0,
  }

  for (const raw of ledgerRows ?? []) {
    const { product, color, unit, quantityRaw, date } = ledgerRowValues(raw)
    const quantity = Number(quantityRaw)
    if (!product || !color || !(quantity > 0)) continue
    if (dateFrom && date < dateFrom) continue
    if (dateTo && date > dateTo) continue
    stats.sourceRows += 1

    const skuId = resolve(`${product}|${color}`)
    if (!skuId) {
      stats.unmatchedRows += 1
      continue
    }
    const target = rowBySku.get(skuId)
    const qtyKg = kilogramForQuantity(quantity, unit, target?.kgFactor)
    if (!(qtyKg > 0)) {
      stats.unconvertedRows += 1
      continue
    }
    stats.matchedRows += 1

    const bucketKey = `${skuId}\u0000${date}`
    const bucket = totals.get(bucketKey) ?? { skuId, date, qtyKg: 0 }
    bucket.qtyKg += qtyKg
    totals.set(bucketKey, bucket)
  }

  const flowsBySku = new Map()
  for (const bucket of totals.values()) {
    const events = flowsBySku.get(bucket.skuId) ?? []
    events.push({
      id: `ledger:out:${bucket.skuId}:${bucket.date}`,
      skuId: bucket.skuId,
      date: bucket.date,
      direction: 'out',
      qtyKg: Number(bucket.qtyKg.toFixed(2)),
      rolls: 0,
      source: 'sales-ledger',
      simulated: false,
    })
    flowsBySku.set(bucket.skuId, events)
  }
  for (const events of flowsBySku.values()) {
    events.sort((left, right) => left.date.localeCompare(right.date))
  }
  return { flowsBySku, stats }
}

/**
 * 把回货表按 SKU / 回货日期汇总为真实流入（公斤）。
 * 实际胚布用量按现有排期口径直接当重量使用，不再按单位换算。
 */
export function buildReturnInboundFlows(
  returnRows = [],
  rows = [],
  { dateFrom = '', dateTo = '' } = {},
) {
  const rowBySku = new Map((rows ?? []).map((row) => [row.skuId, row]))
  const resolve = createDataKeyResolver([...rowBySku.keys()])
  const totals = new Map()
  const stats = {
    sourceRows: 0,
    matchedRows: 0,
    unmatchedRows: 0,
    invalidRows: 0,
    outsideRangeRows: 0,
    aggregatedEvents: 0,
  }

  for (const raw of returnRows ?? []) {
    const { product, color, returnDate, weightKg } = returnRowValues(raw)
    if (!product || !color || !returnDate || !(weightKg > 0)) {
      stats.invalidRows += 1
      continue
    }
    if (dateFrom && returnDate < dateFrom) {
      stats.outsideRangeRows += 1
      continue
    }
    if (dateTo && returnDate > dateTo) {
      stats.outsideRangeRows += 1
      continue
    }
    stats.sourceRows += 1

    const skuId = resolve(`${product}|${color}`)
    if (!skuId) {
      stats.unmatchedRows += 1
      continue
    }
    stats.matchedRows += 1

    const bucketKey = `${skuId}\u0000${returnDate}`
    const bucket = totals.get(bucketKey) ?? { skuId, date: returnDate, qtyKg: 0 }
    bucket.qtyKg += weightKg
    totals.set(bucketKey, bucket)
  }

  const flowsBySku = new Map()
  for (const bucket of totals.values()) {
    const events = flowsBySku.get(bucket.skuId) ?? []
    events.push({
      id: `return:in:${bucket.skuId}:${bucket.date}`,
      skuId: bucket.skuId,
      date: bucket.date,
      direction: 'in',
      qtyKg: Number(bucket.qtyKg.toFixed(2)),
      rolls: 0,
      source: 'return-ledger',
      simulated: false,
    })
    flowsBySku.set(bucket.skuId, events)
  }
  for (const events of flowsBySku.values()) {
    events.sort((left, right) => left.date.localeCompare(right.date))
  }
  stats.aggregatedEvents = totals.size
  return { flowsBySku, stats }
}

/**
 * 把回货表整理成按 SKU 分组的真实回货记录（历史流水，不是当前在库批次）。
 * 同一 SKU 可有多条；按回货日期倒序排列。
 */
export function buildReturnRecordsBySku(returnRows = [], rows = []) {
  const resolve = createDataKeyResolver((rows ?? []).map((row) => row.skuId))
  const bySku = new Map()
  const stats = {
    sourceRows: 0,
    matchedRows: 0,
    unmatchedRows: 0,
    invalidRows: 0,
  }

  for (let index = 0; index < (returnRows ?? []).length; index += 1) {
    const values = returnRowValues(returnRows[index])
    if (!values.product || !values.color || !values.returnDate || !(values.weightKg > 0)) {
      stats.invalidRows += 1
      continue
    }
    stats.sourceRows += 1
    const skuId = resolve(`${values.product}|${values.color}`)
    if (!skuId) {
      stats.unmatchedRows += 1
      continue
    }
    stats.matchedRows += 1

    const record = {
      id: `return:${index}:${skuId}:${values.returnDate}`,
      recordKey: `return:${index}`,
      skuId,
      product: values.product,
      color: values.color,
      returnDate: values.returnDate,
      weightKg: values.weightKg,
      qtyKg: values.weightKg,
      cardNo: values.cardNo,
      tankNo: values.tankNo,
      factory: values.factory,
      supplier: values.supplier,
      follower: values.follower,
      orderDate: values.orderDate,
      durationDays: values.durationDays,
      grade: values.grade,
      note: values.note,
      batchNo: values.cardNo || values.tankNo || `回货-${values.returnDate}`,
      simulated: false,
      source: 'return-ledger',
    }
    const list = bySku.get(skuId) ?? []
    list.push(record)
    bySku.set(skuId, list)
  }

  for (const list of bySku.values()) {
    list.sort(
      (left, right) =>
        right.returnDate.localeCompare(left.returnDate) ||
        left.recordKey.localeCompare(right.recordKey),
    )
  }
  return { bySku, stats }
}

export function mergeFlowMaps(...maps) {
  const merged = new Map()
  for (const map of maps) {
    for (const [skuId, events] of map ?? []) {
      const bucket = merged.get(skuId) ?? []
      bucket.push(...(events ?? []))
      merged.set(skuId, bucket)
    }
  }
  for (const events of merged.values()) {
    events.sort(
      (left, right) =>
        String(left.date).localeCompare(String(right.date)) ||
        String(left.direction).localeCompare(String(right.direction)),
    )
  }
  return merged
}
