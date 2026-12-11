// IndexedDB 底层封装：只负责打开库与增删改查，业务口径在 indexedDbRepo.js / persistence.js。
// 不引入第三方库（idb / Dexie），保持零依赖。
const DB_NAME = 'kucun-persist'
const DB_VERSION = 2

export const STORE_META = 'meta'
export const STORE_SNAPSHOTS = 'snapshots'
export const STORE_DOCUMENTS = 'documents'
// 销售明细湖：按月分片存出入库明细的原样行，供清洗时回放（见 src/data/salesLedger.js）。
export const STORE_SALES_LEDGER = 'salesLedger'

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
}

function openAt(version) {
  return new Promise((resolve, reject) => {
    const request = version ? indexedDB.open(DB_NAME, version) : indexedDB.open(DB_NAME)
    request.onupgradeneeded = () => ensureStores(request.result)
    request.onsuccess = () => {
      const db = request.result
      // 别的标签页要升级库版本时主动让路：不关闭连接会把对方的 open 卡在 blocked，
      // 本页后续事务也会报「连接正在关闭」。关掉并清掉缓存，下次读写自动重开。
      db.onversionchange = () => {
        db.close()
        dbPromise = null
      }
      resolve(db)
    }
    request.onerror = () => reject(request.error ?? new Error('打开 IndexedDB 失败'))
    // 另一个标签页还占着旧版本连接时，升级会被阻塞、success 永远不来。
    // 不 reject 的话启动流程会一直挂着、页面白屏；宁可回退到种子数据也要能进得去。
    request.onblocked = () =>
      reject(new Error('本机数据正在被另一个标签页占用，关闭其它标签页后刷新即可恢复'))
  })
}

// 本代码必须有的表：缺任何一张都说明本机库更老，需要升一级补建。
const REQUIRED_STORES = [STORE_META, STORE_SNAPSHOTS, STORE_DOCUMENTS, STORE_SALES_LEDGER]

// 本机库可能被更高版本的分支升级过（试验过的 v3 分支把 DB_VERSION 提到 3、多建了一张 seedLedger）。
// 这时按 DB_VERSION 打开会抛 VersionError，旧代码不能因此把整份本机数据判死：退回「按现有版本打开」，
// 多出来的表不管它；只有确实缺表时才升一级补建。绝不删库、绝不丢数据。
async function openLatest() {
  let db
  try {
    db = await openAt(DB_VERSION)
  } catch (error) {
    if (error?.name !== 'VersionError') throw error
    db = await openAt()
  }
  if (!REQUIRED_STORES.some((name) => !db.objectStoreNames.contains(name))) return db
  const nextVersion = db.version + 1
  db.close()
  return openAt(nextVersion)
}

export function openDb() {
  if (!isIndexedDbAvailable()) return Promise.reject(new Error('当前环境不支持 IndexedDB'))
  if (dbPromise) return dbPromise

  dbPromise = openLatest().catch((error) => {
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
