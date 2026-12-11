import { gunzipSync, gzipSync, strFromU8, strToU8 } from 'fflate'
import { SALES_LEDGER_FIELDS, cellText } from '@/cleaning/engine'
import {
  DOC_KEY_SALES_LEDGER_IGNORE,
  DOC_KEY_SALES_LEDGER_INDEX,
  clearLedgerShards,
  deleteDocument,
  deleteLedgerShard,
  isServerMode,
  listLedgerShards,
  readDocument,
  readLedgerShard,
  writeDocument,
  writeLedgerShard,
} from './repo.js'

// 销售明细湖：把「出入库明细」的原样行按月分片存下来，清洗时回放，等价于「当天导了一整年」。
// 只存 SALES_LEDGER_FIELDS 这几列，出码率由引擎按品名现注入，不入湖。
//
// 分片结构（keyPath: month）：
//   { month: '2026-11', rows: gzip(行数组), rowCount, days, minDay, maxDay, bytes, updatedAt }
// 行是数组（列顺序 = SALES_LEDGER_FIELDS），日期统一存成 YYYY-MM-DD 文本，回放时再解析。

/** 存多少个月：锚点月往前 15 个月。
 *  计算只需要 13 个（见下），多留的 3 个月是「数据日回退 / 补历史」的容差：
 *  数据日往回退一个多月时，需要的月份还在湖里，不用重新导。 */
export const LEDGER_STORE_MONTHS = 16

/** 参与计算多少个月：当前不完整月 + 12 个完整月。
 *  加权月销量要基准月往前 12 个月，基准月又是数据月的上一个月，环比还要当前不完整月，正好 13。
 *  「累积销量 / 订单 / 客户 / CR5」也只统计这段（启用窗口），不是湖里的全部月份。 */
export const LEDGER_ACTIVE_MONTHS = 13

const DAY_FIELD = '做账日期'
const DAY_INDEX = SALES_LEDGER_FIELDS.indexOf(DAY_FIELD)

/** `2026-11-05` → `2026-11` */
export function monthOfDay(day) {
  const text = String(day ?? '')
  return /^\d{4}-\d{2}/.test(text) ? text.slice(0, 7) : ''
}

/** 月份加减：`monthShift('2026-01', -1)` → `'2025-12'` */
export function monthShift(monthKey, delta) {
  const [year, month] = String(monthKey ?? '')
    .split('-')
    .map(Number)
  if (!Number.isFinite(year) || !Number.isFinite(month)) return ''
  const total = year * 12 + (month - 1) + delta
  const nextYear = Math.floor(total / 12)
  const nextMonth = total - nextYear * 12 + 1
  return `${nextYear}-${String(nextMonth).padStart(2, '0')}`
}

function toEntry(record) {
  return {
    month: record.month,
    rowCount: record.rowCount ?? 0,
    days: Array.isArray(record.days) ? record.days : [],
    minDay: record.minDay ?? '',
    maxDay: record.maxDay ?? '',
    bytes: record.bytes ?? 0,
    updatedAt: record.updatedAt ?? '',
  }
}

function sortEntries(entries) {
  return [...entries].sort((left, right) => String(left.month).localeCompare(String(right.month)))
}

/** 索引缺失或损坏时以分片为准重建：分片头部就带 days / minDay / maxDay，不用解压正文。 */
async function rebuildIndex() {
  const records = await listLedgerShards()
  const entries = sortEntries((records ?? []).map(toEntry))
  if (entries.length) {
    try {
      await writeDocument(DOC_KEY_SALES_LEDGER_INDEX, {
        entries,
        updatedAt: new Date().toISOString(),
      })
    } catch (error) {
      // 回写失败不影响本次读取：索引是派生数据，下次再补写
      console.warn('销售明细湖索引回写失败，本次先用内存里的清单', error)
    }
  }
  return entries
}

/** 分片索引：`[{ month, rowCount, days, minDay, maxDay, bytes, updatedAt }]`，按月份升序 */
export async function readSalesLedgerIndex() {
  try {
    const document = await readDocument(DOC_KEY_SALES_LEDGER_INDEX)
    if (Array.isArray(document?.entries)) return sortEntries(document.entries)
    return await rebuildIndex()
  } catch (error) {
    // IndexedDB 不可用（隐私模式 / 老浏览器）时按「湖是空的」处理：导入照常，只是不累积。
    console.warn('读取销售明细湖索引失败，按空湖处理', error)
    return []
  }
}

/** 读一个月分片（含解压后的行）；没有该月返回 null */
export async function readSalesLedgerShard(month) {
  if (!month) return null
  try {
    const record = await readLedgerShard(month)
    if (!record) return null
    let rows = []
    if (Array.isArray(record.rows)) {
      // 服务端适配器直接返回解析好的行数组
      rows = record.rows
    } else if (record.rows) {
      try {
        rows = JSON.parse(strFromU8(gunzipSync(record.rows)))
      } catch (error) {
        console.warn(`明细湖分片「${month}」解压失败，按空分片处理`, error)
        rows = []
      }
    }
    return { ...toEntry(record), rows: Array.isArray(rows) ? rows : [] }
  } catch (error) {
    console.warn(`读取明细湖分片「${month}」失败`, error)
    return null
  }
}

async function writeSalesLedgerShard(month, rows) {
  const ordered = [...rows].sort((left, right) => {
    const a = left[DAY_INDEX] ?? ''
    const b = right[DAY_INDEX] ?? ''
    return a < b ? -1 : a > b ? 1 : 0
  })
  const days = [...new Set(ordered.map((values) => values[DAY_INDEX]).filter(Boolean))].sort()
  const bytes = gzipSync(strToU8(JSON.stringify(ordered)), { level: 6 })
  const record = {
    month,
    rows: bytes,
    rowCount: ordered.length,
    days,
    minDay: days[0] ?? '',
    maxDay: days[days.length - 1] ?? '',
    bytes: bytes.length,
    updatedAt: new Date().toISOString(),
  }
  await writeLedgerShard(record)
  return toEntry(record)
}

async function writeIndex(entries) {
  const next = sortEntries(entries)
  await writeDocument(DOC_KEY_SALES_LEDGER_INDEX, {
    entries: next,
    updatedAt: new Date().toISOString(),
  })
  return next
}

/** 明细湖总览：覆盖区间、总行数、月分片数、体积 */
export async function readSalesLedgerSummary() {
  const entries = await readSalesLedgerIndex()
  const days = new Set()
  for (const entry of entries) for (const day of entry.days ?? []) days.add(day)
  const sortedDays = [...days].sort()
  return {
    entries,
    months: entries.length,
    rowCount: entries.reduce((sum, entry) => sum + (entry.rowCount ?? 0), 0),
    bytes: entries.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0),
    from: sortedDays[0] ?? '',
    to: sortedDays[sortedDays.length - 1] ?? '',
    days: sortedDays,
  }
}

export async function clearSalesLedger() {
  await clearLedgerShards()
  // 索引是 documents 里的一份文档，不能拿它当 store 名删（dbDelete 第一个参数是 store）。
  await deleteDocument(DOC_KEY_SALES_LEDGER_INDEX)
}

/** 删掉一个月的分片（明细湖子面板的「删单月」）。
 *  只影响之后的回放，页面上的数字要等下次重算才变。 */
export async function removeSalesLedgerMonth(month) {
  if (!month) return null
  await deleteLedgerShard(month)
  const entries = await readSalesLedgerIndex()
  return writeIndex(entries.filter((entry) => entry.month !== month))
}

/**
 * 灌内置种子：只在湖为空（或主动恢复）时调用，分片结构与正常落湖完全一致。
 * 只写分片与索引，不动业务日 / 快照 / 导入态 —— 它只是把「过去一年」的原料搬进湖里。
 */
export async function importSalesLedgerShards({ shards = [], keepFrom = '' } = {}) {
  const written = []
  let rowCount = 0
  for (const shard of shards) {
    const month = shard?.month
    const rows = Array.isArray(shard?.rows) ? shard.rows : []
    if (!month || !rows.length) continue
    if (keepFrom && month < keepFrom) continue
    written.push(await writeSalesLedgerShard(month, rows))
    rowCount += rows.length
  }
  if (!written.length) return { months: 0, rowCount: 0, entries: [] }
  const entries = await writeIndex(written)
  return { months: entries.length, rowCount, entries }
}

/**
 * 补入更早的历史（老库升级用）：逐分片读种子，**只写湖里该天不存在的行**。
 * 已有天整段跳过，绝不覆盖用户导入过的天；写完重建索引。
 * 与「恢复内置明细」的区别：那个是清空后重灌，这个是纯增量。
 */
export async function importMissingLedgerDays({ shards = [], keepFrom = '' } = {}) {
  const entries = await readSalesLedgerIndex()
  const existingDays = new Set()
  for (const entry of entries) for (const day of entry.days ?? []) existingDays.add(day)

  const seedDays = new Set()
  const skipped = new Set()
  const byMonth = new Map()
  let addedRows = 0
  for (const shard of shards) {
    const month = shard?.month
    const rows = Array.isArray(shard?.rows) ? shard.rows : []
    if (!month || !rows.length) continue
    if (keepFrom && month < keepFrom) continue
    const keep = []
    for (const values of rows) {
      const day = values[DAY_INDEX]
      if (!day) continue
      seedDays.add(day)
      if (existingDays.has(day)) {
        skipped.add(day)
        continue
      }
      keep.push(values)
      addedRows += 1
    }
    if (keep.length) byMonth.set(month, keep)
  }

  const next = new Map(entries.map((entry) => [entry.month, entry]))
  for (const [month, added] of byMonth) {
    const shard = await readSalesLedgerShard(month)
    const rows = [...(shard?.rows ?? []), ...added]
    next.set(month, await writeSalesLedgerShard(month, rows))
  }
  const addedDays = [...seedDays].filter((day) => !skipped.has(day)).sort()
  if (byMonth.size) await writeIndex([...next.values()])
  return {
    addedDays: addedDays.length,
    addedRows,
    skippedDays: skipped.size,
    months: byMonth.size,
  }
}

// ---- 缺天忽略清单 ----
// 忽略 = 承认这天没有出库（春节等连续休假），只压「日期监测清单」的告警：
// 不进清洗引擎、不从统计窗口或分母里剔除，有数据的天自动失效。

function normalizeDays(days) {
  const valid = (Array.isArray(days) ? days : []).filter((day) =>
    /^\d{4}-\d{2}-\d{2}$/.test(String(day ?? '')),
  )
  return [...new Set(valid)].sort()
}

export async function readSalesLedgerIgnore() {
  try {
    const document = await readDocument(DOC_KEY_SALES_LEDGER_IGNORE)
    return normalizeDays(document?.days)
  } catch (error) {
    console.warn('读取明细湖忽略清单失败，按空清单处理', error)
    return []
  }
}

export async function writeSalesLedgerIgnore(days) {
  const next = normalizeDays(days)
  await writeDocument(DOC_KEY_SALES_LEDGER_IGNORE, {
    days: next,
    updatedAt: new Date().toISOString(),
  })
  return next
}

export async function addSalesLedgerIgnore(days) {
  const current = await readSalesLedgerIgnore()
  return writeSalesLedgerIgnore([...current, ...normalizeDays(days)])
}

export async function removeSalesLedgerIgnore(days) {
  const drop = new Set(normalizeDays(days))
  const current = await readSalesLedgerIgnore()
  return writeSalesLedgerIgnore(current.filter((day) => !drop.has(day)))
}

function toRecord(values) {
  const record = {}
  SALES_LEDGER_FIELDS.forEach((field, index) => {
    record[field] = values[index] ?? null
  })
  return record
}

/**
 * 一次清洗用的湖会话：引擎先 `collect` 本次文件的行，再 `replay` 湖里其余天；
 * 清洗成功后调 `commit()` 落盘（按日覆盖 + 裁剪 + 重建索引）。
 */
export function createSalesLedgerSession() {
  const byDay = new Map() // day → 行数组
  const newDays = new Set()
  const existingDayCounts = new Map() // day → 湖里原有行数
  let cachedIndex = null

  async function index() {
    if (!cachedIndex) cachedIndex = await readSalesLedgerIndex()
    return cachedIndex
  }

  return {
    /** 收一行：row 是已注入出码率的原样行，day 是规范化的 YYYY-MM-DD */
    collect(row, day) {
      if (!day) return
      const values = SALES_LEDGER_FIELDS.map((field) =>
        field === DAY_FIELD ? day : cellText(row[field]),
      )
      const bucket = byDay.get(day)
      if (bucket) bucket.push(values)
      else byDay.set(day, [values])
      newDays.add(day)
    },

    /** 回放湖里其余天：跳过本次文件已覆盖的日期，避免同一天算两遍；
     *  `maxDay` 是数据日上限，湖里多出来的半成品天（旧口径写进去的当天）同样不回放；
     *  `minDay` 是启用窗口起点，更早的存档天（湖留 16 个月、只算 13 个月）不回放给聚合器。 */
    async replay({ skipDays = new Set(), maxDay = '', minDay = '', handle, onProgress } = {}) {
      const entries = await index()
      const total = Math.max(1, entries.length)
      let done = 0
      for (const entry of entries) {
        const shard = await readSalesLedgerShard(entry.month)
        if (shard) {
          for (const values of shard.rows) {
            const day = values[DAY_INDEX]
            existingDayCounts.set(day, (existingDayCounts.get(day) ?? 0) + 1)
            if (skipDays.has(day)) continue
            if (maxDay && day > maxDay) continue
            if (minDay && day < minDay) continue
            handle?.(toRecord(values))
          }
        }
        done += 1
        onProgress?.(done / total)
      }
    },

    /** 本次文件覆盖的业务日（升序） */
    get collectedDays() {
      return [...newDays].sort()
    },

    /** 补入 / 覆盖核对：湖里原本没有的天、被替换的天、以及行数骤减的可疑日 */
    summary() {
      const added = []
      const replaced = []
      const shrink = []
      for (const day of [...newDays].sort()) {
        const before = existingDayCounts.get(day) ?? 0
        if (before === 0) {
          added.push(day)
          continue
        }
        replaced.push(day)
        const after = (byDay.get(day) ?? []).length
        if (after * 2 < before) shrink.push({ day, before, after })
      }
      const monthsOf = (days) => [...new Set(days.map(monthOfDay))].filter(Boolean).sort()
      return {
        from: added[0] ?? replaced[0] ?? '',
        to: [...added, ...replaced].sort().at(-1) ?? '',
        addedDays: added.length,
        replacedDays: replaced.length,
        addedMonths: monthsOf(added),
        replacedMonths: monthsOf(replaced),
        shrink,
      }
    },

    /** 落盘：按日覆盖 + 裁剪过期月 + 重建索引。清洗失败时不要调用。
     *  写失败（空间不足 / IndexedDB 不可用）返回 null，不抛：湖是缓存，不该拖垮这次导入。 */
    async commit() {
      const days = [...newDays].sort()
      if (!days.length) return null
      let keepFrom = ''
      let next = new Map()
      const staged = []
      try {
        const entries = await index()
        const lakeMax = entries.reduce((max, entry) => (entry.maxDay > max ? entry.maxDay : max), '')
        const fileMax = days[days.length - 1]
        const anchor = lakeMax > fileMax ? lakeMax : fileMax
        keepFrom = monthShift(monthOfDay(anchor), -(LEDGER_STORE_MONTHS - 1))

        const touched = new Map()
        for (const day of days) {
          const month = monthOfDay(day)
          if (!month || month < keepFrom) continue
          const rows = byDay.get(day) ?? []
          if (!touched.has(month)) touched.set(month, [])
          touched.get(month).push(...rows)
        }

        next = new Map(entries.map((entry) => [entry.month, entry]))
        for (const [month, addedRows] of touched) {
          const shard = await readSalesLedgerShard(month)
          // 索引说这个月有数据、却一行都没读回来：宁可整次导入失败，也不能用「只剩今天」
          // 的分片覆盖过去（会把整月历史悄悄抹掉）。
          const indexed = entries.find((entry) => entry.month === month)
          if (indexed && (indexed.rowCount ?? 0) > 0 && !(shard?.rows?.length)) {
            throw new Error(`明细湖分片「${month}」读取异常，已中止导入以免覆盖丢失历史`)
          }
          const kept = (shard?.rows ?? []).filter((values) => !newDays.has(values[DAY_INDEX]))
          const rows = [...kept, ...addedRows]
          if (!rows.length) {
            if (!isServerMode) await deleteLedgerShard(month)
            next.delete(month)
            continue
          }
          if (isServerMode) {
            // 服务端模式：不在这里落盘，把最终行数组交给主线程，随导入一起原子提交
            staged.push({ month, rows })
            next.set(month, { month, rows })
            continue
          }
          next.set(month, await writeSalesLedgerShard(month, rows))
        }

        for (const month of [...next.keys()]) {
          if (month >= keepFrom) continue
          if (!isServerMode) await deleteLedgerShard(month)
          next.delete(month)
        }

        if (!isServerMode) cachedIndex = await writeIndex([...next.values()])
      } catch (error) {
        console.warn('写入销售明细湖失败，本次导入照常但湖未更新', error)
        return null
      }
      // 湖里已经有这几天了，忽略清单里对应的天自动失效（有数据的天优先）。
      // 单独兜一层：清 ignore 失败不该让调用方以为湖没写进去。
      try {
        const ignore = await readSalesLedgerIgnore()
        const remaining = ignore.filter((day) => !newDays.has(day))
        if (remaining.length !== ignore.length) await writeSalesLedgerIgnore(remaining)
      } catch (error) {
        console.warn('清理明细湖忽略清单失败', error)
      }
      // 服务端模式：把本次要写的分片与裁剪边界交回主线程（导入提交时一起上传）
      if (isServerMode) {
        return { staged: true, shards: staged, keepFrom, months: [...next.keys()] }
      }
      return { entries: cachedIndex, keepFrom }
    },
  }
}
