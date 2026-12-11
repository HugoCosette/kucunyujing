import * as localAdapter from './indexedDbRepo.js'
import * as serverAdapter from './httpRepo.js'

// 数据访问层契约：页面 / store / composable 只认这里导出的方法，不直连 IndexedDB、localStorage 或 fetch。
//
// 契约分七段，两个适配器（indexedDbRepo.js / httpRepo.js）必须实现同一套：
//   meta      元信息（当前快照 + 计划层 workspace、快照索引）
//   documents 整份文档（订单、导入状态、变动报表、字典覆盖、明细湖索引与忽略清单、分表快照）
//   snapshots 事实层快照（列表 / 读 / 写 / 删）
//   ledger    销售明细湖月分片（列表 / 读 / 写 / 删 / 清空）
//   settings  设置（下单设置 / 备货方案 / 手动清单 / 屏蔽清单）
//   storage   存储配额（估算 / 是否持久化 / 申请）
//   events    变更广播（本机模式为空实现；服务端模式接 SSE）
//
// 运行模式由构建期变量 VITE_DATA_MODE 决定：
//   未设置 / 'local'  → 本机 IndexedDB（开发、降级、单机版）
//   'server'          → HTTP + 服务端 SQLite（正式使用）
// 不吃 URL 参数，避免有人把线上数据写到本机。

const mode = String(import.meta.env?.VITE_DATA_MODE ?? '').trim().toLowerCase()
export const dataMode = mode === 'server' ? 'server' : 'local'
export const isServerMode = dataMode === 'server'

const adapter = dataMode === 'server' ? serverAdapter : localAdapter

export const repo = {
  meta: {
    read: (...args) => adapter.readMeta(...args),
    write: (...args) => adapter.writeMeta(...args),
  },
  documents: {
    read: (...args) => adapter.readDocument(...args),
    write: (...args) => adapter.writeDocument(...args),
    remove: (...args) => adapter.deleteDocument(...args),
  },
  snapshots: {
    list: (...args) => adapter.listSnapshots(...args),
    read: (...args) => adapter.readSnapshot(...args),
    write: (...args) => adapter.writeSnapshot(...args),
    remove: (...args) => adapter.deleteSnapshot(...args),
  },
  ledger: {
    listShards: (...args) => adapter.listLedgerShards(...args),
    readShard: (...args) => adapter.readLedgerShard(...args),
    writeShard: (...args) => adapter.writeLedgerShard(...args),
    deleteShard: (...args) => adapter.deleteLedgerShard(...args),
    clearShards: (...args) => adapter.clearLedgerShards(...args),
  },
  settings: {
    readText: (...args) => adapter.readSettingText(...args),
    writeText: (...args) => adapter.writeSettingText(...args),
    removeText: (...args) => adapter.removeSettingText(...args),
  },
  storage: {
    available: (...args) => adapter.isIndexedDbAvailable(...args),
    estimate: (...args) => adapter.estimateStorage(...args),
    isPersistent: (...args) => adapter.isPersistentStorage(...args),
    requestPersistent: (...args) => adapter.requestPersistentStorage(...args),
  },
  events: {
    // 本机模式只有这一个标签页，没有跨标签页同步（保持改造前的行为）。
    // 服务端模式（步骤 3）在这里接 SSE：subscribe 注册回调、publish 收到事件后转发。
    publish() {},
    subscribe() {
      return () => {}
    },
  },
}

// 兼容既有调用：以前都是 `import { readDocument } from '@/data/repo.js'`。
// 这里显式转出当前适配器的实现，切到 server 模式时不会偷偷读本机库。

export const isIndexedDbAvailable = (...args) => adapter.isIndexedDbAvailable(...args)

export const readMeta = (...args) => adapter.readMeta(...args)
export const writeMeta = (...args) => adapter.writeMeta(...args)

export const readDocument = (...args) => adapter.readDocument(...args)
export const writeDocument = (...args) => adapter.writeDocument(...args)
export const deleteDocument = (...args) => adapter.deleteDocument(...args)

export const listSnapshots = (...args) => adapter.listSnapshots(...args)
export const readSnapshot = (...args) => adapter.readSnapshot(...args)
export const writeSnapshot = (...args) => adapter.writeSnapshot(...args)
export const deleteSnapshot = (...args) => adapter.deleteSnapshot(...args)
export const setActiveSnapshot = (...args) => adapter.setActiveSnapshot(...args)
export const listManualSkus = (...args) => adapter.listManualSkus(...args)
export const saveManualSku = (...args) => adapter.saveManualSku(...args)
export const removeManualSku = (...args) => adapter.removeManualSku(...args)
export const clearAll = (...args) => adapter.clearAll(...args)

export const listLedgerShards = (...args) => adapter.listLedgerShards(...args)
export const readLedgerShard = (...args) => adapter.readLedgerShard(...args)
export const writeLedgerShard = (...args) => adapter.writeLedgerShard(...args)
export const deleteLedgerShard = (...args) => adapter.deleteLedgerShard(...args)
export const clearLedgerShards = (...args) => adapter.clearLedgerShards(...args)

export const readSettingText = (...args) => adapter.readSettingText(...args)
export const writeSettingText = (...args) => adapter.writeSettingText(...args)
export const removeSettingText = (...args) => adapter.removeSettingText(...args)

export const estimateStorage = (...args) => adapter.estimateStorage(...args)
export const isPersistentStorage = (...args) => adapter.isPersistentStorage(...args)
export const requestPersistentStorage = (...args) => adapter.requestPersistentStorage(...args)

// 键名常量两个适配器共用一份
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
} from './repoKeys.js'
