import { gunzipSync, gzipSync, strFromU8, strToU8 } from 'fflate'
import { SALES_LEDGER_FIELDS, cellText } from '@/cleaning/engine'
import {
  flushNow,
  isSuppressingPush,
  pushClearShards,
  pushShard,
  pushShardDelete,
} from '../cloud/sync.js'
import { STORE_SALES_LEDGER, dbClear, dbDelete, dbGet, dbGetAll, dbPut } from './db.js'
import {
  LEDGER_ORIGIN_IMPORT,
  LEDGER_ORIGIN_SEED,
  addLedgerQueueMonths,
  ledgerEntryOf as toEntry,
  ledgerOriginOf,
  readLedgerQueue,
  rebuildLedgerIndexLocal,
  removeLedgerQueueMonths,
  sortLedgerEntries as sortEntries,
  writeLedgerQueue,
} from './ledgerIndex.js'
import {
  DOC_KEY_SALES_LEDGER_IGNORE,
  DOC_KEY_SALES_LEDGER_INDEX,
  deleteDocument,
  readDocument,
  writeDocument,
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

/** 索引缺失时以分片为准重建：分片头部就带 days / minDay / maxDay，不用解压正文。 */
async function rebuildIndex({ push = false } = {}) {
  const entries = await rebuildLedgerIndexLocal()
  // 只写本机：索引是分片的派生物，各端自己去重建就行，不该靠它抬云端版本号。
  // 需要上云的只有「导入方」一条路 —— pushLedgerToCloud 显式推一次。
  if (push) {
    await writeDocument(DOC_KEY_SALES_LEDGER_INDEX, {
      entries,
      updatedAt: new Date().toISOString(),
    })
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
    const record = await dbGet(STORE_SALES_LEDGER, month)
    if (!record) return null
    let rows = []
    if (record.rows) {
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

/**
 * 写一个月分片。
 * origin：`import` = 真实数据（要上云、要计入缺天）；`seed` = 内置演示（不上云、不计缺口）。
 * dirty：本机已写、云端还没有 —— 待上传队列按这个标记续传。
 */
async function writeSalesLedgerShard(month, rows, { origin = LEDGER_ORIGIN_IMPORT, dirty = true } = {}) {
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
    origin,
    dirty: Boolean(dirty),
    updatedAt: new Date().toISOString(),
  }
  await dbPut(STORE_SALES_LEDGER, record)
  // 只有真实数据才上云：种子是每台设备各自灌的演示原料，推上去会把团队数据换成假数据。
  if (origin === LEDGER_ORIGIN_IMPORT) {
    // 队列落本机（IDB）：Worker 里也能写，主线程读得到，关页面/断网后下次接着推。
    await addLedgerQueueMonths([month])
    pushShard(record)
  }
  return toEntry(record)
}

/** 推送成功后清 dirty：本机这几个月已经和云端一致了 */
async function markShardsClean(months) {
  const wanted = new Set((months ?? []).filter(Boolean))
  if (!wanted.size) return
  for (const month of wanted) {
    try {
      const record = await dbGet(STORE_SALES_LEDGER, month)
      if (!record) continue
      await dbPut(STORE_SALES_LEDGER, { ...record, dirty: false, syncedAt: new Date().toISOString() })
    } catch (error) {
      console.warn(`标记分片「${month}」已上传失败`, error)
    }
  }
  await removeLedgerQueueMonths([...wanted])
  await rebuildLedgerIndexLocal()
}

async function writeIndex(entries) {
  const next = sortEntries(entries)
  await writeDocument(DOC_KEY_SALES_LEDGER_INDEX, {
    entries: next,
    updatedAt: new Date().toISOString(),
  })
  return next
}

/**
 * 明细湖总览：覆盖区间、总行数、月分片数、体积。
 * 同时给出「真实数据」与「待上传」两组口径 —— 多端一致性全靠它们：
 *   realEntries  判缺 / 报完备只看它（种子里那些天不算这个团队有数据）
 *   pendingMonths 本机有、云端还没收到的月份（>0 说明别的端现在还看不到）
 *   seedMonths   只用来提示「当前是演示原料」
 */
export async function readSalesLedgerSummary() {
  const entries = await readSalesLedgerIndex()
  const daysOf = (list) => {
    const days = new Set()
    for (const entry of list) for (const day of entry.days ?? []) if (day) days.add(day)
    return [...days].sort()
  }
  const realEntries = entries.filter((entry) => ledgerOriginOf(entry) === LEDGER_ORIGIN_IMPORT)
  const pending = await readLedgerQueue()
  // from / to / days 仍按湖内全量给（引擎、数据日回退基准都按「湖里有什么」看），
  // 判缺另用 realEntries —— 两者混在一起正是两端缺天数各说各话的来源。
  const days = daysOf(entries)
  const realDays = daysOf(realEntries)
  return {
    entries,
    realEntries,
    months: entries.length,
    realMonths: realEntries.length,
    seedMonths: entries.length - realEntries.length,
    pendingMonths: pending,
    rowCount: entries.reduce((sum, entry) => sum + (entry.rowCount ?? 0), 0),
    realRowCount: realEntries.reduce((sum, entry) => sum + (entry.rowCount ?? 0), 0),
    bytes: entries.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0),
    from: days[0] ?? '',
    to: days[days.length - 1] ?? '',
    days,
    realFrom: realDays[0] ?? '',
    realTo: realDays[realDays.length - 1] ?? '',
    realDays,
  }
}

export async function clearSalesLedger() {
  await dbClear(STORE_SALES_LEDGER)
  pushClearShards()
  await writeLedgerQueue([])
  // 索引是 documents 里的一份文档，不能拿它当 store 名删（dbDelete 第一个参数是 store）。
  await deleteDocument(DOC_KEY_SALES_LEDGER_INDEX)
}

/**
 * 旧版本记录没有 origin / dirty 字段时的一次性归一。
 *
 * 判据用「本机有没有真实数据痕迹」（调用方给）：导入态 OR 有导入快照。
 * 种子从设计上既不写 importState 也不建快照（见 销售明细湖.md 口径 17），
 * 所以两者都没有的设备，它湖里的东西只能是内置种子 —— 标成 seed，从此不上云、不算缺口；
 * 有痕迹的设备，湖里就是它自己导过的真实数据，标成 import。
 *
 * 为什么不能只看 importState：云端被清空后，一次拉取就会把本机 importState 抹掉，
 * 而本机湖与快照还在 —— 只看导入态会把真实数据误判成种子。
 *
 * 只打标记，**不入队**：入队等于「把本机这份推上云端」，而本机可能已经落后；
 * 真正该补推的场景由 sync.js 的 healLedgerQueue 判（云端湖为空时才入队）。
 */
export async function normalizeLegacyOrigins({ hasImportState = false } = {}) {
  const records = await dbGetAll(STORE_SALES_LEDGER)
  const legacy = (records ?? []).filter((record) => !record?.origin)
  if (!legacy.length) return 0
  const origin = hasImportState ? LEDGER_ORIGIN_IMPORT : LEDGER_ORIGIN_SEED
  for (const record of legacy) {
    await dbPut(STORE_SALES_LEDGER, {
      ...record,
      origin,
      dirty: false,
      legacyAt: new Date().toISOString(),
    })
  }
  await rebuildLedgerIndexLocal()
  // 注意：这里**只打标记、不入队**。
  // 入队等于「把本机这份推上云端」，而本机可能已经落后（另一台导过更新的数据）。
  // 真正该补推的场景由 sync.js 的 healLedgerQueue 判：云端湖为空 + 本机有导入态，才入队。
  return legacy.length
}

/** 删掉一个月的分片（明细湖子面板的「删单月」）。
 *  只影响之后的回放，页面上的数字要等下次重算才变。 */
export async function removeSalesLedgerMonth(month) {
  if (!month) return null
  await dbDelete(STORE_SALES_LEDGER, month)
  pushShardDelete(month)
  await removeLedgerQueueMonths([month])
  const entries = await readSalesLedgerIndex()
  return writeIndex(entries.filter((entry) => entry.month !== month))
}

/**
 * 灌内置种子：只在湖为空（或主动恢复）时调用，分片结构与正常落湖完全一致。
 * 只写分片与索引，不动业务日 / 快照 / 导入态 —— 它只是把「过去一年」的原料搬进湖里。
 * 一律标 `origin: 'seed'`：**种子永远不上云、也不计入缺天**，否则每台设备各灌一份，
 * 云端会被演示数据污染，两端缺天数就会各说各话。
 */
export async function importSalesLedgerShards({ shards = [], keepFrom = '' } = {}) {
  const written = []
  let rowCount = 0
  for (const shard of shards) {
    const month = shard?.month
    const rows = Array.isArray(shard?.rows) ? shard.rows : []
    if (!month || !rows.length) continue
    if (keepFrom && month < keepFrom) continue
    written.push(await writeSalesLedgerShard(month, rows, { origin: LEDGER_ORIGIN_SEED, dirty: false }))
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
    // 补历史不动来源：本来只有种子就还是种子（不上云），真实导入过的月份补完还是要推。
    const origin = shard ? ledgerOriginOf(shard) : LEDGER_ORIGIN_IMPORT
    next.set(month, await writeSalesLedgerShard(month, rows, { origin, dirty: origin === LEDGER_ORIGIN_IMPORT }))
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

/**
 * 把本机明细湖推到云端（分片 + 索引）。
 *
 * 为什么必须有这一步：分表清洗跑在 Worker 里（workers/cleanMergeWorker.js），
 * 而 cloud/sync.js 的 cloudEnabled 依赖 window —— Worker 里没有 window，
 * pushShard / writeDocument 一律是空操作。结果就是「导入的人自己看得到、别人永远没有」。
 * 所以推送统一由主线程做：Worker 只负责把月份记进本机队列（ledgerSyncQueue），
 * 主线程按队列补推，推成功才把 dirty 清掉。断网 / 关页面都不会丢，下次开页面接着推。
 *
 * @param {{ months?: string[]|null, deleted?: string[] }} [options]
 *   months：只推这几个月（导入通常只动一两个分片）；省略或空 = 队列里所有待推月份
 *   deleted：本次被删掉的月份（裁出窗口 / 整天被覆盖后分片已不存在）
 */
export async function pushLedgerToCloud({ months = null, deleted = [], all = false, includeSeed = false } = {}) {
  const records = await dbGetAll(STORE_SALES_LEDGER)
  let wanted = null
  if (Array.isArray(months) && months.length) wanted = new Set(months.filter(Boolean))
  else if (!all) wanted = new Set(await readLedgerQueue())
  // 全量推（months 为空且非 all）只推真实导入的分片；指定月份 / includeSeed 时也允许种子：
  // 种子是云端湖的底稿，不上云的话每台设备各灌一份，销售日历永远对不上
  // （端2 缺 21 天、端3 缺 23 天就是这么来的）。
  const allowSeed = includeSeed || Boolean(wanted && wanted.size)
  const mine = (records ?? []).filter((record) => {
    if (!record?.month) return false
    const origin = ledgerOriginOf(record)
    return origin === LEDGER_ORIGIN_IMPORT || (allowSeed && origin === LEDGER_ORIGIN_SEED)
  })
  const list = wanted ? mine.filter((record) => wanted.has(record.month)) : mine
  const deletions = (deleted ?? []).filter((month) => month && (!wanted || wanted.has(month)))
  if (!list.length && !deletions.length) {
    // 没有要推的：顺手把队列清干净，别让界面一直挂着「待上传」
    await writeLedgerQueue([])
    return { months: 0, rows: 0, entries: 0, done: true, pending: 0 }
  }
  for (const record of list) pushShard(record)
  for (const month of deletions) pushShardDelete(month)
  // 索引必须跟着重推：别的端「缺 N 天」是按索引里的 days 数的，索引落后等于数据没到。
  const entries = await rebuildIndex({ push: true })
  const done = isSuppressingPush() ? true : await flushNow()
  if (done) await markShardsClean(list.map((record) => record.month))
  return {
    months: list.length,
    rows: list.reduce((sum, record) => sum + Number(record.rowCount ?? 0), 0),
    entries: entries.length,
    done,
    pending: done ? 0 : (await readLedgerQueue()).length,
  }
}

/** 队列里还有哪几个月没推上去（界面用；读本机小文档，很便宜） */
export async function pendingLedgerMonths() {
  return readLedgerQueue()
}

/**
 * 补推入口：只要有队里月份就推一次。启动、轮询、导入完成后都能安全重复调用
 * （队列空时直接返回，不会打网络）。
 */
let flushingLedger = null
export async function flushLedgerQueue({ force = false } = {}) {
  if (flushingLedger) return flushingLedger
  flushingLedger = (async () => {
    try {
      const queue = await readLedgerQueue()
      if (!queue.length && !force) return { months: 0, rows: 0, entries: 0, done: true }
      return await pushLedgerToCloud(force ? { all: true, includeSeed: true } : { months: queue })
    } finally {
      flushingLedger = null
    }
  })()
  return flushingLedger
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
     *  写失败（空间不足 / IndexedDB 不可用）返回 null，不抛：湖是缓存，不该拖垮这次导入。
     *  返回的 months / deleted 给主线程补推云端用（Worker 里推不出去，见 pushLedgerToCloud）。 */
    async commit() {
      const days = [...newDays].sort()
      if (!days.length) return null
      let keepFrom = ''
      // 被删掉的月份要单独记：分片没了，云端那条也得删，否则别的端还在回放它
      const deletedMonths = []
      // 动过的月份（分片最终存在的那些）：主线程只补推这几个
      let touchedMonths = []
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

        const next = new Map(entries.map((entry) => [entry.month, entry]))
        for (const [month, addedRows] of touched) {
          const shard = await readSalesLedgerShard(month)
          const kept = (shard?.rows ?? []).filter((values) => !newDays.has(values[DAY_INDEX]))
          const rows = [...kept, ...addedRows]
          if (!rows.length) {
            await dbDelete(STORE_SALES_LEDGER, month)
            pushShardDelete(month)
            deletedMonths.push(month)
            next.delete(month)
            continue
          }
          next.set(month, await writeSalesLedgerShard(month, rows))
        }

        for (const month of [...next.keys()]) {
          if (month >= keepFrom) continue
          await dbDelete(STORE_SALES_LEDGER, month)
          pushShardDelete(month)
          deletedMonths.push(month)
          next.delete(month)
        }

        cachedIndex = await writeIndex([...next.values()])
        touchedMonths = [...touched.keys()].filter((month) => next.has(month))
        // 删掉的月份不该留在待上传队列里（删除走 pushShardDelete，由主线程按 done 带回的 deleted 推）
        if (deletedMonths.length) await removeLedgerQueueMonths(deletedMonths)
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
      return {
        entries: cachedIndex,
        keepFrom,
        months: [...new Set(touchedMonths)].sort(),
        deleted: deletedMonths,
      }
    },
  }
}
