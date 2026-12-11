import * as localAdapter from './indexedDbRepo.js'

// 数据访问层契约：页面 / store / composable 只认这里导出的方法，不直连 IndexedDB 或 localStorage。
//
// 契约分七段，两个适配器（indexedDbRepo.js / memoryRepo.js）必须实现同一套：
//   meta      元信息（当前快照 + 计划层 workspace、快照索引）
//   documents 整份文档（订单、导入状态、变动报表、字典覆盖、明细湖索引与忽略清单、分表快照）
//   snapshots 事实层快照（列表 / 读 / 写 / 删）
//   ledger    销售明细湖月分片（列表 / 读 / 写 / 删 / 清空）
//   settings  本机设置（下单设置 / 备货方案 / 手动清单 / 屏蔽清单），本机实现是 localStorage
//   storage   存储配额（估算 / 是否持久化 / 申请）
//   events    变更广播（本机模式为空实现；服务端模式接 SSE）
//
// 阶段二做多人协作时，把 localAdapter 换成 httpAdapter 即可，调用方一行都不用改。
// 注意：计划层在本地实现里就是 `meta.workspace` 的一部分；服务端实现会把它拆成按 SKU 的行，
// 由适配器自己翻译，不新增调用方可见的方法。

export const repo = {
  meta: {
    read: localAdapter.readMeta,
    write: localAdapter.writeMeta,
  },
  documents: {
    read: localAdapter.readDocument,
    write: localAdapter.writeDocument,
    remove: localAdapter.deleteDocument,
  },
  snapshots: {
    list: localAdapter.listSnapshots,
    read: localAdapter.readSnapshot,
    write: localAdapter.writeSnapshot,
    remove: localAdapter.deleteSnapshot,
  },
  ledger: {
    listShards: localAdapter.listLedgerShards,
    readShard: localAdapter.readLedgerShard,
    writeShard: localAdapter.writeLedgerShard,
    deleteShard: localAdapter.deleteLedgerShard,
    clearShards: localAdapter.clearLedgerShards,
  },
  settings: {
    readText: localAdapter.readSettingText,
    writeText: localAdapter.writeSettingText,
    removeText: localAdapter.removeSettingText,
  },
  storage: {
    available: localAdapter.isIndexedDbAvailable,
    estimate: localAdapter.estimateStorage,
    isPersistent: localAdapter.isPersistentStorage,
    requestPersistent: localAdapter.requestPersistentStorage,
  },
  events: {
    // 本机模式只有这一个标签页，没有跨标签页同步（保持改造前的行为）。
    // 服务端模式在这里接 SSE：subscribe 注册回调、publish 收到事件后转发。
    publish() {},
    subscribe() {
      return () => {}
    },
  },
}

// 兼容既有调用：以前都是 `import { readDocument } from '@/data/repo.js'`，继续可用。
export * from './indexedDbRepo.js'
