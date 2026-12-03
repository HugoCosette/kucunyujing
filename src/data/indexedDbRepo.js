import {
  STORE_DOCUMENTS,
  STORE_META,
  STORE_SALES_LEDGER,
  STORE_SNAPSHOTS,
  dbClear,
  dbDelete,
  dbGet,
  dbPut,
  isIndexedDbAvailable,
} from './db.js'

// 阶段一（本机 IndexedDB）的实现。对外只暴露「文档 / 快照 / 元信息」三类读写，
// 页面与 store 一律通过 repo.js 调用，换成阶段二的 HTTP 实现时调用方不用改。

export const META_KEY_WORKSPACE = 'workspace'
export const META_KEY_SNAPSHOT_INDEX = 'snapshots'

// 订单与草稿体积最大，单独成一份文档；设置类（下单设置 / 备货方案 / 手动清单 / 屏蔽清单）
// 仍是小体量，继续走 localStorage，只在「导出全部数据」时一起打包。
export const DOC_KEY_ORDERS = 'purchaseOrders'

// 导入状态：只记最后一次结算日期（YYYY-MM-DD），防止同一天重复导入时把已进排期的单再判一次作废。
export const DOC_KEY_IMPORT_STATE = 'importState'

// 「SKU 数据变动」：每次导入后跟上一份比出来的差异（只留变动的行 + 汇总）。
// 这是报表而不是事实层，独立一份文档，不进快照、不随快照回滚。
export const DOC_KEY_IMPORT_DIFF = 'importDiff'

// 清洗字典的本机覆盖：设置页单独导入产品资料 / 出码率后写入，优先于随代码发布的内置字典。
export const DOC_KEY_CLEANING_DICTIONARY = 'cleaningDictionary'

// 销售明细湖的分片索引：每片一个月，只存元信息（行数 / 有行的日 / 首末日 / 体积），
// 日期清单与「补入 / 覆盖」核对靠它秒算，不用解压任何分片。分片本身在 salesLedger store 里。
export const DOC_KEY_SALES_LEDGER_INDEX = 'salesLedgerIndex'

// 缺天忽略清单：只压「日期监测清单」的告警（春节等连续休假确实没有出库），
// 不进清洗引擎、不从统计窗口里剔除，有数据的天自动失效。
export const DOC_KEY_SALES_LEDGER_IGNORE = 'salesLedgerIgnore'

// 分表快照：正常导入成功后把「库存结存 / 欠货 / 生产排单」的原始行留一份，
// 补导（只有历史明细、没有当天分表）时用它凑齐 5 张表的输入重跑引擎。
export const DOC_KEY_SPLIT_SOURCE_SNAPSHOT = 'splitSourceSnapshot'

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

export async function deleteSnapshot(id) {
  await dbDelete(STORE_SNAPSHOTS, id)
  const index = (await listSnapshots()).filter((entry) => entry.id !== id)
  await writeMeta(META_KEY_SNAPSHOT_INDEX, index)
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
