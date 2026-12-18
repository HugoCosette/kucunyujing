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
