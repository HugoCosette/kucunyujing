import {
  HEAT_FACTOR_FIELDS,
  SKU_ID_FIELD,
  SKU_ID_LABEL,
} from '@/data/quantityFields'
import { LEGACY_METRIC_LABELS } from '@/stocking/constants'
import { normalizeProductName, normalizeSkuId } from './inventory'

// 销售表提供动销指标（模式判定的唯一来源）与按月条数/重量，统一按唯一标识匹配总表。
const PRODUCT_HEADERS = new Set(['品名', '产品名称'])
const COLOR_HEADERS = new Set(['颜色', '色号'])
const SKU_ID_HEADERS = new Set([SKU_ID_LABEL, '唯一编码'])
const METRIC_HEADERS = new Map([
  ...HEAT_FACTOR_FIELDS.map(({ label, field }) => [label, field]),
  // 旧销售表里的「动销客户」仍按累计客户解析
  ...LEGACY_METRIC_LABELS,
])
// 客户CR5率：比例列，与动销指标分开存（不进主面板、不参与评分）。
const CR5_HEADERS = new Set(['客户CR5率', '客户CR5'])
const CR5_LABEL = '客户CR5率'
const CUMULATIVE_SALES_LABEL = '累积销量'
// 按月列：新表头是「2025-12月销量」（清洗引擎输出的滚动月桶），旧表头是「1月销量」。
// 旧表头没有年份，由 fallbackYear（本次数据日的年份）补成 YYYY-MM。
const MONTH_COLUMN_PATTERN =
  /^(?:(\d{4}-\d{2})月?|(\d{1,2})月)(累计客户数|累计订单数|累计条数|累计销量|客户CR5率|客户数|订单数|条数|销量|重量)$/
const MONTH_SLOT_BY_LABEL = new Map([
  ['条数', 'count'],
  ['销量', 'sales'],
  ['重量', 'sales'], // v1.5 之前用「N月重量」，与当月销量同口径（公斤）
  ['订单数', 'orders'],
  ['客户数', 'customers'],
  ['累计客户数', 'cumulativeCustomers'],
  ['客户CR5率', 'cr5'],
  ['累计销量', 'cumulativeSales'],
  ['累计条数', 'cumulativeCount'],
  ['累计订单数', 'cumulativeOrders'],
])
const EMPTY_QUANTITY_TOKENS = new Set(['', '--', '-', '—', '缺省', 'null'])
const HEADER_SCAN_ROWS = 10

function normalizeHeader(value) {
  return String(value ?? '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[*＊]/g, '')
}

function isRowEmpty(cells) {
  return cells.every((cell) => String(cell ?? '').trim() === '')
}

// 旧表头（只有月份、没有年份）补齐成 YYYY-MM：
// 有带年份的新表头时，按「同月份、最近一年」并入；全是旧表头时用 fallbackYear。
function resolveMonthColumns(indexes, fallbackYear = '') {
  const keyed = []
  const legacy = []
  for (const [key, slots] of indexes) {
    if (/^\d{4}-\d{2}$/.test(key)) keyed.push({ key, slots })
    else legacy.push({ month: Number(key), slots })
  }
  keyed.sort((left, right) => left.key.localeCompare(right.key))
  if (keyed.length) {
    for (const entry of legacy) {
      const suffix = `-${String(entry.month).padStart(2, '0')}`
      const target = [...keyed].reverse().find((item) => item.key.endsWith(suffix))
      if (target) target.slots = { ...entry.slots, ...target.slots }
    }
    return keyed
  }
  const year = String(fallbackYear || '').slice(0, 4) || String(new Date().getFullYear())
  legacy.sort((left, right) => left.month - right.month)
  return legacy.map((entry) => ({
    key: `${year}-${String(entry.month).padStart(2, '0')}`,
    slots: entry.slots,
  }))
}

// 表头需包含唯一标识、品名、颜色，并至少有一列动销指标或月份数据。
function locateHeader(rows, fallbackYear = '') {
  for (let index = 0; index < Math.min(rows.length, HEADER_SCAN_ROWS); index += 1) {
    let skuIndex = -1
    let productIndex = -1
    let colorIndex = -1
    const monthIndexes = new Map() // 'YYYY-MM' | '1'..'12' → { count, sales, orders, ... }
    const metricIndexes = new Map()
    let cr5Index = -1
    let cumulativeSalesIndex = -1

    rows[index].cells.forEach((cell, cellIndex) => {
      const label = normalizeHeader(cell)
      if (skuIndex < 0 && SKU_ID_HEADERS.has(label)) {
        skuIndex = cellIndex
        return
      }
      if (productIndex < 0 && PRODUCT_HEADERS.has(label)) {
        productIndex = cellIndex
        return
      }
      if (colorIndex < 0 && COLOR_HEADERS.has(label)) {
        colorIndex = cellIndex
        return
      }

      if (cr5Index < 0 && CR5_HEADERS.has(label)) {
        cr5Index = cellIndex
        return
      }

      if (cumulativeSalesIndex < 0 && label === CUMULATIVE_SALES_LABEL) {
        cumulativeSalesIndex = cellIndex
        return
      }

      const metricField = METRIC_HEADERS.get(label)
      if (metricField && !metricIndexes.has(metricField)) {
        metricIndexes.set(metricField, cellIndex)
        return
      }

      const monthMatch = MONTH_COLUMN_PATTERN.exec(label)
      if (!monthMatch) return
      const monthKey = monthMatch[1] ?? String(Number(monthMatch[2]))
      const slot = MONTH_SLOT_BY_LABEL.get(monthMatch[3])
      if (!slot) return
      const slots = monthIndexes.get(monthKey) ?? {}
      if (slots[slot] === undefined) slots[slot] = cellIndex
      monthIndexes.set(monthKey, slots)
    })

    if (skuIndex >= 0 && productIndex >= 0 && colorIndex >= 0) {
      return {
        headerIndex: index,
        skuIndex,
        productIndex,
        colorIndex,
        monthColumns: resolveMonthColumns(monthIndexes, fallbackYear),
        metricIndexes,
        cr5Index,
        cumulativeSalesIndex,
      }
    }
  }
  return null
}

function parseQuantity(raw, label, rowNumber, errors) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null

  const text = String(raw ?? '').trim()
  if (EMPTY_QUANTITY_TOKENS.has(text.toLowerCase())) return null

  const number = Number(text.replace(/,/g, ''))
  if (!Number.isFinite(number)) {
    errors.push({ row: rowNumber, message: `${label}不是有效数字：${text}` })
    return null
  }
  return number
}

// 比例列统一存 0~1：0.9532 与 95.32 / 95.32% 都认（超过 1 一律按百分数理解）。
function parseRatio(raw, label, rowNumber, errors) {
  if (raw === null || raw === undefined) return null
  const text = String(raw).trim()
  if (EMPTY_QUANTITY_TOKENS.has(text.toLowerCase())) return null
  const isPercent = text.endsWith('%')
  const value = parseQuantity(isPercent ? text.slice(0, -1) : raw, label, rowNumber, errors)
  if (value === null) return null
  const ratio = isPercent || value > 1 ? value / 100 : value
  // 保留 4 位，避免 95.32 / 100 这类浮点尾数（0.9531999…）出现在单元格里
  return Number(Math.min(1, Math.max(0, ratio)).toFixed(4))
}

// 解析销售表：月份列与动销指标列都可缺省，缺列时该指标记为空（评分判为 Z）。
// fallbackYear 只给「没有年份的旧表头」补年份用。
export function parseSalesSheet(rows, { fallbackYear = '' } = {}) {
  const header = locateHeader(rows, fallbackYear)
  if (!header) {
    throw new Error('未找到表头：销售表需要包含“唯一标识”“品名”“颜色”三列')
  }

  const {
    headerIndex,
    skuIndex,
    productIndex,
    colorIndex,
    monthColumns,
    metricIndexes,
    cr5Index,
    cumulativeSalesIndex,
  } = header
  const hasMonthColumns = monthColumns.length > 0
  if (!hasMonthColumns && metricIndexes.size === 0 && cr5Index < 0) {
    throw new Error(
      '未找到销售数据列：需要“2025-12销量”“2025-12条数”“2025-12订单数”这类按月列（旧表的“1月销量”也认），或“客户CR5率”“累积销量”与动销指标列',
    )
  }

  const errors = []
  const seenKeys = new Map()
  const parsedRows = []
  let blankRows = 0

  for (const row of rows.slice(headerIndex + 1)) {
    if (isRowEmpty(row.cells)) {
      blankRows += 1
      continue
    }

    const skuId = normalizeSkuId(row.cells[skuIndex])
    const product = normalizeProductName(String(row.cells[productIndex] ?? ''))
    const color = String(row.cells[colorIndex] ?? '').trim()
    if (!skuId) {
      errors.push({ row: row.rowNumber, message: '唯一标识为空' })
      continue
    }
    if (!product || !color) {
      errors.push({ row: row.rowNumber, message: '品名或颜色为空' })
      continue
    }

    const duplicatedRow = seenKeys.get(skuId)
    if (duplicatedRow !== undefined) {
      errors.push({
        row: row.rowNumber,
        message: `唯一标识与第 ${duplicatedRow} 行重复：${skuId}`,
      })
      continue
    }

    const rowErrors = []
    const monthCount = monthColumns.length
    const counts = new Array(monthCount).fill(null)
    const sales = new Array(monthCount).fill(null)
    const orders = new Array(monthCount).fill(null)
    const customers = new Array(monthCount).fill(null)
    const cumulativeCustomers = new Array(monthCount).fill(null)
    const cr5ByMonth = new Array(monthCount).fill(null)
    const cumulativeSalesByMonth = new Array(monthCount).fill(null)
    const cumulativeCountByMonth = new Array(monthCount).fill(null)
    const cumulativeOrdersByMonth = new Array(monthCount).fill(null)
    monthColumns.forEach(({ key, slots }, index) => {
      if (slots.count !== undefined) {
        counts[index] = parseQuantity(row.cells[slots.count], `${key}条数`, row.rowNumber, rowErrors)
      }
      if (slots.sales !== undefined) {
        sales[index] = parseQuantity(row.cells[slots.sales], `${key}销量`, row.rowNumber, rowErrors)
      }
      if (slots.orders !== undefined) {
        orders[index] = parseQuantity(
          row.cells[slots.orders],
          `${key}订单数`,
          row.rowNumber,
          rowErrors,
        )
      }
      if (slots.cumulativeSales !== undefined) {
        cumulativeSalesByMonth[index] = parseQuantity(
          row.cells[slots.cumulativeSales],
          `${key}累计销量`,
          row.rowNumber,
          rowErrors,
        )
      }
      if (slots.cumulativeOrders !== undefined) {
        cumulativeOrdersByMonth[index] = parseQuantity(
          row.cells[slots.cumulativeOrders],
          `${key}累计订单数`,
          row.rowNumber,
          rowErrors,
        )
      }
      if (slots.cumulativeCount !== undefined) {
        cumulativeCountByMonth[index] = parseQuantity(
          row.cells[slots.cumulativeCount],
          `${key}累计条数`,
          row.rowNumber,
          rowErrors,
        )
      }
      if (slots.customers !== undefined) {
        customers[index] = parseQuantity(
          row.cells[slots.customers],
          `${key}客户数`,
          row.rowNumber,
          rowErrors,
        )
      }
      if (slots.cumulativeCustomers !== undefined) {
        cumulativeCustomers[index] = parseQuantity(
          row.cells[slots.cumulativeCustomers],
          `${key}累计客户数`,
          row.rowNumber,
          rowErrors,
        )
      }
      if (slots.cr5 !== undefined) {
        cr5ByMonth[index] = parseRatio(
          row.cells[slots.cr5],
          `${key}客户CR5率`,
          row.rowNumber,
          rowErrors,
        )
      }
    })

    const metrics = {}
    for (const { field, label } of HEAT_FACTOR_FIELDS) {
      const metricColumn = metricIndexes.get(field)
      metrics[field] =
        metricColumn === undefined
          ? null
          : parseQuantity(row.cells[metricColumn], label, row.rowNumber, rowErrors)
    }
    const cr5 =
      cr5Index < 0 ? null : parseRatio(row.cells[cr5Index], CR5_LABEL, row.rowNumber, rowErrors)
    const cumulativeSales =
      cumulativeSalesIndex < 0
        ? null
        : parseQuantity(row.cells[cumulativeSalesIndex], CUMULATIVE_SALES_LABEL, row.rowNumber, rowErrors)

    if (rowErrors.length > 0) {
      errors.push(...rowErrors)
      continue
    }

    seenKeys.set(skuId, row.rowNumber)
    parsedRows.push({
      skuId,
      product,
      color,
      counts,
      sales,
      orders,
      customers,
      cumulativeCustomers,
      cr5ByMonth,
      cumulativeSalesByMonth,
      cumulativeCountByMonth,
      cumulativeOrdersByMonth,
      metrics,
      cr5,
      cumulativeSales,
    })
  }

  if (!parsedRows.length) {
    throw new Error(
      errors.length ? '没有可导入的有效数据行，请修正提示的错误后重试' : '表格中没有数据行',
    )
  }

  const monthKeys = monthColumns.map((entry) => entry.key)
  const metricFields = HEAT_FACTOR_FIELDS.map(({ field }) => field).filter((field) =>
    metricIndexes.has(field),
  )

  return { rows: parsedRows, errors, blankRows, monthKeys, metricFields, hasCr5: cr5Index >= 0 }
}

// 销售表按唯一标识匹配总表：只保留总表已有的 SKU，其余行跳过并计数。
export function attachSalesToInventory(salesRows, inventoryItems) {
  const inventorySkuIds = new Set(inventoryItems.map((item) => item.skuId))
  const bySku = new Map()
  const unmatchedSamples = []
  let unmatched = 0

  for (const row of salesRows) {
    if (!inventorySkuIds.has(row.skuId)) {
      unmatched += 1
      if (unmatchedSamples.length < 5) {
        unmatchedSamples.push(`${row.skuId} ${row.product} / ${row.color}`)
      }
      continue
    }
    bySku.set(row.skuId, {
      counts: row.counts,
      sales: row.sales,
      orders: row.orders,
      customers: row.customers ?? null,
      cumulativeCustomers: row.cumulativeCustomers ?? null,
      cr5ByMonth: row.cr5ByMonth ?? null,
      cumulativeSalesByMonth: row.cumulativeSalesByMonth ?? null,
      cumulativeCountByMonth: row.cumulativeCountByMonth ?? null,
      cumulativeOrdersByMonth: row.cumulativeOrdersByMonth ?? null,
      metrics: row.metrics,
      cr5: row.cr5 ?? null,
      cumulativeSales: row.cumulativeSales ?? null,
    })
  }

  return { bySku, matched: bySku.size, unmatched, unmatchedSamples }
}
