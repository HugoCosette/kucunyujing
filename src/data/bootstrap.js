import { isIndexedDbAvailable } from './db.js'
import { DOC_KEY_ORDERS, listSnapshots, readDocument, writeDocument } from './repo.js'
import { hydrateFromStorage, readImportState, requestPersistence } from './persistence.js'
import { ensureSalesLedgerSeed } from './salesLedgerSeed.js'
import { flushLedgerQueue } from './salesLedger.js'
import { installBaselineSnapshot } from './baselineSnapshot.js'
import { getOrders, setOrdersRuntime } from '@/purchase/persistence.js'

// 启动顺序：先把本机数据读回内存，再挂载应用 —— 这样首屏就是「上次的库存 + 需安排 + 订单」，
// 不需要再导入一次；本机没有数据时保持原有行为（内置历史明细）。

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
    // 导入中途断网 / 关页面时留下的待上传队列，启动后接着推。
    void (async () => {
      try {
        await flushLedgerQueue()
      } catch (error) {
        console.warn('明细湖续传失败，下次轮询重试', error)
      }
    })()
    // 内置明细湖种子：种子层空 → 云端拉 / 代码包灌；湖由「种子 ⊕ 真实」合成。
    // 不阻塞首屏，完成后自己刷新日期清单。
    void ensureSalesLedgerSeed()
    // 全新设备（没有导入态、也没有任何快照）：先装上「内置基线」的分表快照，
    // 之后无论点清空还是补算，都能配上完整基线（库存结存 + 生产排期），
    // 不会出现「销售有、库存没有」的半套状态。只写本机，不推云端。
    void (async () => {
      try {
        const state = await readImportState()
        const snapshots = await listSnapshots()
        if (state || (snapshots ?? []).length) return
        await installBaselineSnapshot({ push: false })
      } catch (error) {
        console.warn('安装内置基线失败，首次导入时会重新补上', error)
      }
    })()
    return { supported: true, ...hydrated }
  } catch (error) {
    console.warn('读取本机持久化数据失败，先用默认数据启动', error)
    return { supported: true, restored: false, error }
  }
}
