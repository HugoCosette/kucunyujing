import {
  STORE_DOCUMENTS,
  STORE_META,
  STORE_SALES_LEDGER,
  STORE_SNAPSHOTS,
  dbClear,
  dbDelete,
  dbGet,
  dbGetAll,
  dbPut,
  isIndexedDbAvailable,
} from './db.js'
import {
  DOC_KEY_CLEANING_DICTIONARY,
  DOC_KEY_IMPORT_DIFF,
  DOC_KEY_IMPORT_STATE,
  DOC_KEY_ORDERS,
  DOC_KEY_SALES_LEDGER_IGNORE,
  DOC_KEY_SALES_LEDGER_INDEX,
  DOC_KEY_SPLIT_SOURCE_SNAPSHOT,
  META_KEY_SNAPSHOT_INDEX,
  META_KEY_WORKSPACE,
} from './repoKeys.js'

// 阶段一（本机 IndexedDB）的适配器：实现 repo 契约里的「元信息 / 文档 / 快照 / 明细湖分片 / 设置」几段。
// 页面与 store 一律通过 repo.js 调用，换成阶段二的 HTTP 实现时调用方不用改。

// 键名定义在 repoKeys.js（两个适配器共用），这里再导出一份，保持既有 import 路径可用。
export {
  DOC_KEY_CLEANING_DICTIONARY,
  DOC_KEY_IMPORT_DIFF,
  DOC_KEY_IMPORT_STATE,
  DOC_KEY_ORDERS,
  DOC_KEY_SALES_LEDGER_IGNORE,
  DOC_KEY_SALES_LEDGER_INDEX,
  DOC_KEY_SPLIT_SOURCE_SNAPSHOT,
  META_KEY_SNAPSHOT_INDEX,
  META_KEY_WORKSPACE,
}

export { isIndexedDbAvailable }

export async function readMeta(key) {
  const record = await dbGet(STORE_META, key)
  return record?.value ?? null
}

export async function writeMeta(key, value) {
  await dbPut(STORE_META, { key, value, updatedAt: new Date().toISOString() })
  return value
}

export async function readDocument(key) {
  const record = await dbGet(STORE_DOCUMENTS, key)
  return record?.value ?? null
}

export async function writeDocument(key, value) {
  await dbPut(STORE_DOCUMENTS, { key, value, updatedAt: new Date().toISOString() })
  return value
}

export async function deleteDocument(key) {
  await dbDelete(STORE_DOCUMENTS, key)
}

function byCreatedAtDesc(left, right) {
  return String(right?.createdAt ?? '').localeCompare(String(left?.createdAt ?? ''))
}

// 快照列表只读元信息索引，不把 5 份几 MB 的快照正文全读进来。
export async function listSnapshots() {
  const index = await readMeta(META_KEY_SNAPSHOT_INDEX)
  return Array.isArray(index) ? [...index].sort(byCreatedAtDesc) : []
}

export function readSnapshot(id) {
  return id ? dbGet(STORE_SNAPSHOTS, id) : Promise.resolve(null)
}

export async function writeSnapshot(record) {
  await dbPut(STORE_SNAPSHOTS, record)
  const index = (await listSnapshots()).filter((entry) => entry.id !== record.id)
  index.push({
    id: record.id,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    hash: record.hash,
    itemCount: record.itemCount ?? 0,
    skuCount: record.skuCount ?? 0,
    saleSkuCount: record.saleSkuCount ?? 0,
    size: record.size ?? 0,
    source: record.source ?? 'import',
  })
  await writeMeta(META_KEY_SNAPSHOT_INDEX, index.sort(byCreatedAtDesc))
  return record
}

export async function listManualSkus() {
  return []
}

export async function saveManualSku() {
  return false
}

export async function removeManualSku() {
  return false
}

export async function setActiveSnapshot() {
  // ????? flushWorkspace ? activeSnapshotId??????????
  return true
}

export async function deleteSnapshot(id) {
  await dbDelete(STORE_SNAPSHOTS, id)
  const index = (await listSnapshots()).filter((entry) => entry.id !== id)
  await writeMeta(META_KEY_SNAPSHOT_INDEX, index)
}

// ---- 明细湖分片：一片一个月，正文是 gzip 字节 ----
// 压缩、索引、裁剪这些口径都在 salesLedger.js；这里只做原样读写，好让服务端实现只换这一层。

export async function listLedgerShards() {
  return (await dbGetAll(STORE_SALES_LEDGER)) ?? []
}

export function readLedgerShard(month) {
  return month ? dbGet(STORE_SALES_LEDGER, month) : Promise.resolve(null)
}

export async function writeLedgerShard(record) {
  await dbPut(STORE_SALES_LEDGER, record)
  return record
}

export function deleteLedgerShard(month) {
  return month ? dbDelete(STORE_SALES_LEDGER, month) : Promise.resolve()
}

export function clearLedgerShards() {
  return dbClear(STORE_SALES_LEDGER)
}

// ---- 设置段 ----
// 本机实现就是 localStorage；服务端实现在 bootstrap 时把服务端文档预载成内存缓存，
// 所以读取保持同步，调用方（loadSettings / loadProfiles / loadManualSkus ...）不用改成 await。

export function readSettingText(key) {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

export function writeSettingText(key, text) {
  try {
    window.localStorage.setItem(key, text)
    return true
  } catch (error) {
    console.warn(`Failed to cache ${key}`, error)
    return false
  }
}

export function removeSettingText(key) {
  try {
    window.localStorage.removeItem(key)
  } catch {
    // 隐私模式下 localStorage 可能不可用，忽略即可。
  }
}

export async function clearAll() {
  await dbClear(STORE_META)
  await dbClear(STORE_SNAPSHOTS)
  await dbClear(STORE_DOCUMENTS)
  // 明细湖也是本机数据：清空后必须一起清，否则下次导入会回放到旧明细上。
  await dbClear(STORE_SALES_LEDGER)
}

// 存储占用：浏览器按 origin 计算，含快照与订单文档。
export async function estimateStorage() {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return null
  try {
    const { usage = 0, quota = 0 } = await navigator.storage.estimate()
    return { usage, quota }
  } catch {
    return null
  }
}

// 是否已获得持久化配额（拿到后浏览器不会因为磁盘紧张随意清理本 origin 的数据）。
export async function isPersistentStorage() {
  if (typeof navigator === 'undefined' || !navigator.storage?.persisted) return false
  try {
    return await navigator.storage.persisted()
  } catch {
    return false
  }
}

// 申请持久化配额：不申请时，磁盘紧张时浏览器可能直接清掉本 origin 的数据。
export async function requestPersistentStorage() {
  if (typeof navigator === 'undefined' || !navigator.storage?.persist) return false
  try {
    if (await navigator.storage.persisted?.()) return true
    return await navigator.storage.persist()
  } catch {
    return false
  }
}
