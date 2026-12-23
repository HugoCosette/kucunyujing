import { readSalesLedgerIndex, readSalesLedgerShard } from './salesLedger.js'
import { readSplitSourceSnapshot } from './splitSourceSnapshot.js'
import { PREVIEW_END_DATE, PREVIEW_START_DATE } from '../slotBoard/config.js'

// 库位看板只从这里读取真实工作区数据：
// - 在仓条数：优先读分表快照里的《库存结存表》原表列；旧快照缺条数时，用当前 12-09 只读缓存补齐。
// - 出库流水：直接复用销售明细湖；明细湖已覆盖到所选截止日时采用真实出库，否则退回模拟。
// 页面与组件不直接接触 IndexedDB、SQLite 或 /api。

const REFERENCE_STOCK_DATE = '2026-12-09'
let referenceStockPromise = null
let referenceReturnsPromise = null

function cleanText(value) {
  return String(value ?? '').trim()
}

function normalizeDay(value) {
  const text = cleanText(value)
  const matched = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(text)
  if (!matched) return text
  return `${matched[1]}-${String(matched[2]).padStart(2, '0')}-${String(matched[3]).padStart(2, '0')}`
}

function hasUsableStockRolls(rows) {
  return (rows ?? []).some((row) => {
    const raw = row?.['条数']
    return raw !== null && raw !== undefined && cleanText(raw) !== '' && Number.isFinite(Number(raw))
  })
}

async function loadReferenceStock() {
  if (!referenceStockPromise) {
    referenceStockPromise = import('./slotBoardReferenceStock.json')
      .then((module) => module.default ?? module)
      .catch((error) => {
        console.warn('读取 2026-12-09 库存条数缓存失败', error)
        return null
      })
  }
  return referenceStockPromise
}

async function loadReferenceReturns() {
  if (!referenceReturnsPromise) {
    referenceReturnsPromise = import('./slotBoardReferenceReturns.json')
      .then((module) => module.default ?? module)
      .catch((error) => {
        console.warn('读取回货表参考数据失败', error)
        return null
      })
  }
  return referenceReturnsPromise
}

async function loadReturns() {
  const reference = await loadReferenceReturns()
  if (!reference || !Array.isArray(reference.rows) || !reference.rows.length) {
    return {
      rows: [],
      fields: [],
      source: 'none',
      available: false,
      from: '',
      to: '',
      dataDate: '',
    }
  }
  return {
    rows: reference.rows,
    fields: Array.isArray(reference.fields) ? reference.fields : [],
    source: 'reference',
    available: true,
    from: normalizeDay(reference.from),
    to: normalizeDay(reference.to),
    dataDate: normalizeDay(reference.dataDate) || normalizeDay(reference.to),
  }
}

async function loadStockRolls({ sourceDataDate = '', targetEnd = PREVIEW_END_DATE } = {}) {
  let snapshot = null
  try {
    snapshot = await readSplitSourceSnapshot()
  } catch (error) {
    console.warn('读取库存结存分表快照失败，条数改用兜底来源', error)
  }
  const snapshotRows = snapshot?.sources?.['库存结存表'] ?? []
  if (hasUsableStockRolls(snapshotRows)) {
    return {
      rows: snapshotRows,
      source: 'snapshot',
      dataDate: normalizeDay(snapshot?.dataDate || sourceDataDate),
    }
  }

  // 当前工作区的库存快照是 2026-12-09，但这次导入时尚未保留条数列；
  // 仅在这个日期精确匹配时使用随代码发布的只读缓存，避免拿旧条数覆盖新库存。
  if (sourceDataDate === REFERENCE_STOCK_DATE && targetEnd === REFERENCE_STOCK_DATE) {
    const reference = await loadReferenceStock()
    if (reference?.dataDate === sourceDataDate && Array.isArray(reference.rows)) {
      return {
        rows: reference.rows,
        source: 'reference',
        dataDate: reference.dataDate,
      }
    }
  }

  return { rows: [], source: 'none', dataDate: '' }
}

async function loadLedgerOutbound({ dateFrom = PREVIEW_START_DATE, dateTo = PREVIEW_END_DATE } = {}) {
  let index = []
  try {
    index = await readSalesLedgerIndex()
  } catch (error) {
    console.warn('读取销售明细湖索引失败，出库改用模拟', error)
    return { rows: [], source: 'simulated', available: false, days: [] }
  }

  const entries = (index ?? []).filter((entry) => {
    const month = String(entry?.month ?? '')
    return month && month >= dateFrom.slice(0, 7) && month <= dateTo.slice(0, 7)
  })
  const availableMaxDay = entries.reduce(
    (max, entry) => {
      const day = normalizeDay(entry?.maxDay)
      return day && day > max ? day : max
    },
    '',
  )
  if (!entries.length || availableMaxDay < dateTo) {
    return { rows: [], source: 'simulated', available: false, days: [] }
  }

  const shards = await Promise.all(entries.map((entry) => readSalesLedgerShard(entry.month)))
  const rows = []
  const days = new Set()
  for (const shard of shards) {
    for (const values of shard?.rows ?? []) {
      // 销售明细湖固定列序：品名、颜色、单位、出库数量、做账日期、客户
      const date = normalizeDay(values?.[4])
      if (!date || date < dateFrom || date > dateTo) continue
      const quantity = Number(values?.[3])
      if (!(quantity > 0)) continue
      const product = cleanText(values?.[0])
      const color = cleanText(values?.[1])
      if (!product || !color) continue
      rows.push([product, color, cleanText(values?.[2]), quantity, date])
      days.add(date)
    }
  }

  if (!rows.length) {
    return { rows: [], source: 'simulated', available: false, days: [] }
  }
  return {
    rows,
    source: 'ledger',
    available: true,
    days: [...days].sort(),
  }
}

export async function loadSlotBoardSources({
  sourceDataDate = '',
  dateFrom = PREVIEW_START_DATE,
  dateTo = PREVIEW_END_DATE,
} = {}) {
  const normalizedSourceDate = normalizeDay(sourceDataDate)
  const normalizedTo = normalizeDay(dateTo) || normalizedSourceDate || PREVIEW_END_DATE
  const normalizedFrom = normalizeDay(dateFrom) || PREVIEW_START_DATE
  const [stockRolls, outbound, returns] = await Promise.all([
    loadStockRolls({
      sourceDataDate: normalizedSourceDate,
      targetEnd: normalizedTo,
    }),
    loadLedgerOutbound({
      dateFrom: normalizedFrom,
      dateTo: normalizedTo,
    }),
    loadReturns(),
  ])
  return {
    dateFrom: normalizedFrom,
    dateTo: normalizedTo,
    stockRolls,
    outbound,
    returns,
  }
}
