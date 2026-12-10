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

/** 索引文档在 documents store 里的 key（与 indexedDbRepo.DOC_KEY_SALES_LEDGER_INDEX 一致） */
export const LEDGER_INDEX_KEY = 'salesLedgerIndex'

/** 分片记录 → 索引条目：只留元信息，不含 gzip 正文 */
export function ledgerEntryOf(record) {
  return {
    month: record?.month ?? '',
    rowCount: record?.rowCount ?? 0,
    days: Array.isArray(record?.days) ? record.days : [],
    minDay: record?.minDay ?? '',
    maxDay: record?.maxDay ?? '',
    bytes: record?.bytes ?? 0,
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
