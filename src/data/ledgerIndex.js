// 明细湖索引：`documents/salesLedgerIndex` 只是「本机分片里有哪些天」的派生缓存。
//
// 为什么单独成一层：主面板胶囊、日期监测清单、清洗引擎都靠它算「缺 N 天」，
// 但它必须永远和分片一致。多端场景下很容易脱节 —— 导入方的分片由主线程补推、
// 索引晚一步才到，别的端拿到的是旧索引：数据日 / 业务日已经跟上（那是 importState），
// 缺天数却还按旧 days 数，于是报「销售表缺 N 天」。
//
// 所以规则是：**分片是真源，索引随时可以从分片重建**。
// 拉取完成后、补推云端前都调 rebuildLedgerIndexLocal()，索引不会自己漂。
// 这里只读写本机，不碰云端（推送在 salesLedger.js 里显式做，避免各端互相抬版本号）。
import { STORE_DOCUMENTS, STORE_SALES_LEDGER, dbGetAll, dbPut } from './db.js'
import { readDocument, writeDocument } from './indexedDbRepo.js'

/** 索引文档在 documents store 里的 key（与 indexedDbRepo.DOC_KEY_SALES_LEDGER_INDEX 一致） */
export const LEDGER_INDEX_KEY = 'salesLedgerIndex'

/** 待上传队列：本机有分片还没推到云端时记在这里（只写本机，不进云端）。 */
export const LEDGER_QUEUE_KEY = 'ledgerSyncQueue'

/**
 * 分片来源：
 *   import = 真实导入（含为了导而回放出来的历史）→ 团队共有的数据，必须上云
 *   seed   = 内置历史（真实数据、随包下发）→ 不进待上传队列，由种子层单独同步
 */
export const LEDGER_ORIGIN_IMPORT = 'import'
export const LEDGER_ORIGIN_SEED = 'seed'

/** 老记录没有 origin 时按真实导入算（迁移由 salesLedger.normalizeLegacyOrigins 负责） */
export function ledgerOriginOf(record) {
  return record?.origin === LEDGER_ORIGIN_SEED ? LEDGER_ORIGIN_SEED : LEDGER_ORIGIN_IMPORT
}

/** 分片记录 → 索引条目：只留元信息，不含 gzip 正文 */
export function ledgerEntryOf(record) {
  return {
    month: record?.month ?? '',
    rowCount: record?.rowCount ?? 0,
    days: Array.isArray(record?.days) ? record.days : [],
    minDay: record?.minDay ?? '',
    maxDay: record?.maxDay ?? '',
    bytes: record?.bytes ?? 0,
    origin: ledgerOriginOf(record),
    dirty: Boolean(record?.dirty),
    updatedAt: record?.updatedAt ?? '',
  }
}

/** 索引条目按月份升序（月份是 `YYYY-MM`，字符串序即时间序） */
export function sortLedgerEntries(entries) {
  return [...(entries ?? [])].sort((left, right) =>
    String(left?.month ?? '').localeCompare(String(right?.month ?? '')),
  )
}

/**
 * 索引是否已经和分片对不上（过期）。
 * 判「过期」只要有一个月不合：多一个月、少一个月、某月行数变了、某月天数清单变了。
 * 纯函数，单测直接喂两份条目。
 */
export function isLedgerIndexStale(saved, shards) {
  const left = sortLedgerEntries(saved)
  const right = sortLedgerEntries(shards)
  if (left.length !== right.length) return true
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (String(a?.month ?? '') !== String(b?.month ?? '')) return true
    if (Number(a?.rowCount ?? 0) !== Number(b?.rowCount ?? 0)) return true
    const aDays = Array.isArray(a?.days) ? a.days : []
    const bDays = Array.isArray(b?.days) ? b.days : []
    if (aDays.length !== bDays.length) return true
    for (let day = 0; day < aDays.length; day += 1) {
      if (aDays[day] !== bDays[day]) return true
    }
  }
  return false
}

/** 索引里所有天（升序去重）；缺天数、覆盖区间都从这算 */
export function ledgerDaysOf(entries) {
  const days = new Set()
  for (const entry of entries ?? []) {
    for (const day of entry?.days ?? []) if (day) days.add(day)
  }
  return [...days].sort()
}

/**
 * 拉取云端分片时的月份合并规则：返回**要从本机删掉**的月份。
 *   云端有的月 → 以云端为准（不删，随后被 upsert 覆盖）
 *   云端没有的月 → 内置历史的月留着（本地基线），导入的月跟随云端删除
 * 之前是无条件清空本机湖：云端只有几个月真实数据时，会把 16 个月种子一起抹掉。
 */
export function monthsToDrop(localEntries, cloudMonths) {
  const cloud = new Set(cloudMonths ?? [])
  return (localEntries ?? [])
    .filter(
      (entry) =>
        entry?.month &&
        !cloud.has(entry.month) &&
        ledgerOriginOf(entry) !== LEDGER_ORIGIN_SEED,
    )
    .map((entry) => entry.month)
}

/**
 * 按本机分片重建索引并落盘（**只写本机**，不推云端）。
 * 分片读不出来（IndexedDB 不可用）时抛错，由调用方决定怎么降级。
 */
export async function rebuildLedgerIndexLocal() {
  const records = await dbGetAll(STORE_SALES_LEDGER)
  const entries = sortLedgerEntries((records ?? []).map(ledgerEntryOf))
  const stamp = new Date().toISOString()
  await dbPut(STORE_DOCUMENTS, {
    key: LEDGER_INDEX_KEY,
    value: { entries, updatedAt: stamp },
    updatedAt: stamp,
  })
  return entries
}

// ---- 待上传队列（本机）----
// 分片动辄几 MB，塞不进 localStorage；但这个队列只有「哪几个月还没推」这一行信息，
// 落本机 IDB 就能跨刷新续传 —— 导入中途关页面 / 断网，下次开页面接着推。

function normalizeMonths(months) {
  return [...new Set((Array.isArray(months) ? months : []).filter(Boolean))].sort()
}

/** 读待上传月份 */
export async function readLedgerQueue() {
  try {
    const document = await readDocument(LEDGER_QUEUE_KEY)
    return normalizeMonths(document?.months)
  } catch {
    return []
  }
}

/** 覆盖写待上传月份（空数组 = 清空） */
export async function writeLedgerQueue(months) {
  const next = normalizeMonths(months)
  try {
    await writeDocument(LEDGER_QUEUE_KEY, {
      months: next,
      updatedAt: new Date().toISOString(),
    })
  } catch {
    // 队列落盘失败不该拖垮导入：本次会话里主线程仍会按 done 带回的月份补推一次
  }
  return next
}

/** 追加 / 移除若干月份 */
export async function addLedgerQueueMonths(months) {
  const current = await readLedgerQueue()
  return writeLedgerQueue([...current, ...(months ?? [])])
}

export async function removeLedgerQueueMonths(months) {
  const drop = new Set(normalizeMonths(months))
  const current = await readLedgerQueue()
  return writeLedgerQueue(current.filter((month) => !drop.has(month)))
}
