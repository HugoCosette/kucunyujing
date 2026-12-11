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

// 内存适配器：与 indexedDbRepo.js 实现同一套契约（见 repo.js 的七段），用于
//   1) 契约测试 —— Node 里没有 IndexedDB，用它把行为断言跑起来；
//   2) 阶段二 httpAdapter 的单测桩。
// 语义必须与 IndexedDB 版一致：快照列表按 createdAt 倒序、写入即更新快照索引、删除同步清索引、
// 明细湖分片以 month 为键。内存版不做持久化，进程退出即丢。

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

const meta = new Map()
const documents = new Map()
const snapshots = new Map()
const ledgerShards = new Map()
const settings = new Map()

/** 内存适配器总是可用；方法名与 IndexedDB 版保持一致，契约测试按名字比对 */
export function isIndexedDbAvailable() {
  return true
}

export async function readMeta(key) {
  return meta.get(key) ?? null
}

export async function writeMeta(key, value) {
  meta.set(key, value)
  return value
}

export async function readDocument(key) {
  return documents.get(key) ?? null
}

export async function writeDocument(key, value) {
  documents.set(key, value)
  return value
}

export async function deleteDocument(key) {
  documents.delete(key)
}

function byCreatedAtDesc(left, right) {
  return String(right?.createdAt ?? '').localeCompare(String(left?.createdAt ?? ''))
}

export async function listSnapshots() {
  const index = meta.get(META_KEY_SNAPSHOT_INDEX)
  return Array.isArray(index) ? [...index].sort(byCreatedAtDesc) : []
}

export async function readSnapshot(id) {
  return id ? snapshots.get(id) ?? null : null
}

export async function writeSnapshot(record) {
  snapshots.set(record.id, record)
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

export async function deleteSnapshot(id) {
  snapshots.delete(id)
  const index = (await listSnapshots()).filter((entry) => entry.id !== id)
  await writeMeta(META_KEY_SNAPSHOT_INDEX, index)
}

export async function clearAll() {
  meta.clear()
  snapshots.clear()
  documents.clear()
  ledgerShards.clear()
}

export async function listLedgerShards() {
  return [...ledgerShards.values()]
}

export async function readLedgerShard(month) {
  return month ? ledgerShards.get(month) ?? null : null
}

export async function writeLedgerShard(record) {
  ledgerShards.set(record.month, record)
  return record
}

export async function deleteLedgerShard(month) {
  if (month) ledgerShards.delete(month)
}

export async function clearLedgerShards() {
  ledgerShards.clear()
}

export function readSettingText(key) {
  return settings.get(key) ?? null
}

export function writeSettingText(key, text) {
  settings.set(key, text)
  return true
}

export function removeSettingText(key) {
  settings.delete(key)
}

export async function estimateStorage() {
  return null
}

export async function isPersistentStorage() {
  return false
}

export async function requestPersistentStorage() {
  return false
}

/** 只给测试用：清空全部内存数据（settings 也清） */
export function resetMemoryRepo() {
  meta.clear()
  documents.clear()
  snapshots.clear()
  ledgerShards.clear()
  settings.clear()
}
