// 数据访问层契约：页面 / store 只认这里导出的方法，不直连 IndexedDB 或 localStorage。
// 本机实现是 indexedDbRepo.js；写操作同步入队推到云端（cloud/sync.js），
// 云端版本变化时整体刷新本机副本。换自建服务器时只改 cloud/sync.js 的推送目标。
import * as local from './indexedDbRepo.js'
import {
  pushClearAll,
  pushKV,
  pushKVDelete,
  pushSnapshot,
  pushSnapshotDelete,
} from '../cloud/sync.js'

export const {
  META_KEY_WORKSPACE,
  META_KEY_SNAPSHOT_INDEX,
  DOC_KEY_ORDERS,
  DOC_KEY_IMPORT_STATE,
  DOC_KEY_IMPORT_DIFF,
  DOC_KEY_CLEANING_DICTIONARY,
  DOC_KEY_SALES_LEDGER_INDEX,
  DOC_KEY_SALES_LEDGER_IGNORE,
  DOC_KEY_SPLIT_SOURCE_SNAPSHOT,
  isIndexedDbAvailable,
  listSnapshots,
  readDocument,
  readMeta,
  readSnapshot,
  estimateStorage,
  isPersistentStorage,
  requestPersistentStorage,
} = local

export async function writeMeta(key, value) {
  const result = await local.writeMeta(key, value)
  pushKV('meta', key, value)
  return result
}

export async function writeDocument(key, value) {
  const result = await local.writeDocument(key, value)
  pushKV('documents', key, value)
  return result
}

export async function deleteDocument(key) {
  const result = await local.deleteDocument(key)
  pushKVDelete('documents', key)
  return result
}

export async function writeSnapshot(record) {
  const result = await local.writeSnapshot(record)
  pushSnapshot(record)
  return result
}

export async function deleteSnapshot(id) {
  const result = await local.deleteSnapshot(id)
  pushSnapshotDelete(id)
  return result
}

export async function clearAll() {
  const result = await local.clearAll()
  pushClearAll()
  return result
}
