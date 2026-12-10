// IndexedDB 底层封装：只负责打开库与增删改查，业务口径在 indexedDbRepo.js / persistence.js。
// 不引入第三方库（idb / Dexie），保持零依赖。
const DB_NAME = 'kucun-persist'
// 3：新增 seedLedger（内置销售明细种子，独立一层，见 data/seedLedger.js）
const DB_VERSION = 3

export const STORE_META = 'meta'
export const STORE_SNAPSHOTS = 'snapshots'
export const STORE_DOCUMENTS = 'documents'
// 销售明细湖：按月分片存出入库明细的原样行，供清洗时回放（见 src/data/salesLedger.js）。
export const STORE_SALES_LEDGER = 'salesLedger'
// 内置种子：只读的 16 个月历史明细（真实数据，随包下发），**不是湖**。湖 = 种子 ⊕ 导入（data/seedLedger.js 合成）。
// 分成两层的理由：同一个月只能有一行，真实数据一覆盖，种子版本就永久丢了 —— 那时「清空湖」
// 只能回到空，回不到 2025-09~2026-12-02。
export const STORE_SEED = 'seedLedger'

let dbPromise = null

export function isIndexedDbAvailable() {
  return typeof indexedDB !== 'undefined' && indexedDB !== null
}

function ensureStores(db) {
  if (!db.objectStoreNames.contains(STORE_META)) {
    db.createObjectStore(STORE_META, { keyPath: 'key' })
  }
  if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) {
    const snapshots = db.createObjectStore(STORE_SNAPSHOTS, { keyPath: 'id' })
    snapshots.createIndex('byCreatedAt', 'createdAt')
  }
  // 订单 / 设置这类「整份文档」一次写入：结构简单，也不会被拆成上万条碎记录。
  if (!db.objectStoreNames.contains(STORE_DOCUMENTS)) {
    db.createObjectStore(STORE_DOCUMENTS, { keyPath: 'key' })
  }
  // 明细湖按「月」分片：keyPath 用 month，一片一个月，写入只影响被覆盖的月份。
  if (!db.objectStoreNames.contains(STORE_SALES_LEDGER)) {
    db.createObjectStore(STORE_SALES_LEDGER, { keyPath: 'month' })
  }
  // 内置种子：结构同湖分片，只读。
  if (!db.objectStoreNames.contains(STORE_SEED)) {
    db.createObjectStore(STORE_SEED, { keyPath: 'month' })
  }
}

export function openDb() {
  if (!isIndexedDbAvailable()) return Promise.reject(new Error('当前环境不支持 IndexedDB'))
  if (dbPromise) return dbPromise

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => ensureStores(request.result)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('打开 IndexedDB 失败'))
    // 另一个标签页还占着旧版本连接时，升级会被阻塞、success 永远不来。
    // 不 reject 的话启动流程会一直挂着、页面白屏；宁可回退到种子数据也要能进得去。
    request.onblocked = () =>
      reject(new Error('本机数据正在被另一个标签页占用，关闭其它标签页后刷新即可恢复'))
  }).catch((error) => {
    // 打开失败时清掉缓存，下一次调用还能重试。
    dbPromise = null
    throw error
  })

  return dbPromise
}

// 用一个事务包住一次读写：action 返回 IDBRequest 时取它的 result，否则返回 undefined。
async function run(storeName, mode, action) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode)
    const store = transaction.objectStore(storeName)
    let request = null
    try {
      request = action(store)
    } catch (error) {
      reject(error)
      return
    }
    transaction.oncomplete = () => resolve(request ? request.result : undefined)
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB 事务失败'))
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB 事务被中止'))
  })
}

export function dbGet(storeName, key) {
  return run(storeName, 'readonly', (store) => store.get(key))
}

export function dbGetAll(storeName) {
  return run(storeName, 'readonly', (store) => store.getAll())
}

export function dbPut(storeName, value) {
  return run(storeName, 'readwrite', (store) => store.put(value))
}

export function dbDelete(storeName, key) {
  return run(storeName, 'readwrite', (store) => store.delete(key))
}

export function dbClear(storeName) {
  return run(storeName, 'readwrite', (store) => store.clear())
}
