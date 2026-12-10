import { isIndexedDbAvailable } from './db.js'
import { DOC_KEY_IMPORT_STATE, DOC_KEY_ORDERS, listSnapshots, readDocument, writeDocument } from './repo.js'
import { hydrateFromStorage, requestPersistence } from './persistence.js'
import { ensureSalesLedgerSeed } from './salesLedgerSeed.js'
import { flushLedgerQueue, normalizeLegacyOrigins } from './salesLedger.js'
import { getOrders, setOrdersRuntime } from '@/purchase/persistence.js'

// 启动顺序：先把本机数据读回内存，再挂载应用 —— 这样首屏就是「上次的库存 + 需安排 + 订单」，
// 不需要再导入一次；本机没有数据时保持原有行为（演示种子数据）。

function stampOf(document) {
  const stamp = Date.parse(document?.updatedAt ?? '')
  return Number.isFinite(stamp) ? stamp : 0
}

// 老版本把订单写在 localStorage：第一次打开时搬进 IndexedDB，之后只认 IndexedDB。
// 种子 orders.json 恒为空且 updatedAt 固定在 epoch，所以任何已有的本机文档都更新、优先使用。
async function resolveOrdersDocument() {
  const stored = await readDocument(DOC_KEY_ORDERS)
  const legacy = getOrders()
  if (!stored) {
    if (Array.isArray(legacy?.orders) && legacy.orders.length) {
      await writeDocument(DOC_KEY_ORDERS, legacy)
    }
    return legacy
  }
  if (stampOf(legacy) > stampOf(stored)) {
    await writeDocument(DOC_KEY_ORDERS, legacy)
    return legacy
  }
  return stored
}

export async function bootstrapPersistence() {
  if (!isIndexedDbAvailable()) return { supported: false, restored: false }
  try {
    // 长期每天导入：先申请持久化配额，避免磁盘紧张时浏览器把本 origin 的快照 / 订单直接清掉。
    // 拿不到也不影响使用（面板里仍可手动「申请持久化」），所以不 await、不报错。
    void requestPersistence()
    const orders = await resolveOrdersDocument()
    if (orders) setOrdersRuntime(orders)
    const hydrated = await hydrateFromStorage()
    // 老版本分片没有 origin / dirty：按「本机有没有真实数据痕迹」归一一次。
    // 判据不能只看 importState —— 云端被清空后一次拉取就会把它抹掉，而本机湖还在。
    // 快照只有真实导入才会建（种子不建），所以「导入态 OR 有快照」都算真实数据。
    void (async () => {
      try {
        const importState = await readDocument(DOC_KEY_IMPORT_STATE)
        const snapshots = await listSnapshots()
        const hasRealData = Boolean(importState?.dataDate) || (snapshots ?? []).length > 0
        const normalized = await normalizeLegacyOrigins({ hasImportState: hasRealData })
        if (normalized) console.info(`明细湖来源归一：${normalized} 个分片`)
        await flushLedgerQueue()
      } catch (error) {
        console.warn('明细湖来源归一 / 续传失败，下次轮询重试', error)
      }
    })()
    // 内置明细湖种子：湖空时异步灌一次，不阻塞首屏（完成后自己刷新日期清单）。
    void ensureSalesLedgerSeed()
    return { supported: true, ...hydrated }
  } catch (error) {
    console.warn('读取本机持久化数据失败，先用默认数据启动', error)
    return { supported: true, restored: false, error }
  }
}
