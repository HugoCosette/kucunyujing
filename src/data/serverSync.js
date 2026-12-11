import { clearSession } from './session.js'
import { invalidateServerRepo, loadServerRepo } from './httpRepo.js'
import { isServerMode } from './repo.js'
import { applyPlanLayer } from './serialize.js'
import { normalizeOrders } from '@/purchase/validate.js'

// 服务端实时同步：别人改了之后，SSE 推一条事件过来，这里重新拉一次 bootstrap，
// 把计划（行上的 planned）与订单（整份文档）替换成本机状态。
//
// 这一层不 import 任何 store：调用方（main.js）把 store 实例传进来，
// 数据层仍然只依赖数据模块，契约测试的红线不破。
// 选择「整份重拉」而不是按行打补丁：bootstrap 只有几十 KB，口径不会分叉；数据量上来再优化。

let source = null
let syncTimer = 0
let syncing = false
let targets = null

export function applyServerSnapshot(data, stores) {
  const { inventory, purchase } = stores ?? {}
  if (!inventory || !purchase) return

  const rows = inventory.inventoryItems
  const { plannedUndoHistory } = applyPlanLayer(rows, { plans: data.plans ?? {} })
  // shallowRef 需要换一个引用才会触发视图更新
  inventory.inventoryItems = [...rows]
  inventory.plannedUndoHistory = plannedUndoHistory

  const document = data.documents?.purchaseOrders
  if (document) purchase.orders = normalizeOrders(document, { keepBlankEntries: true })
}

export async function syncFromServer(stores = targets) {
  if (!isServerMode || syncing || !stores) return
  syncing = true
  try {
    invalidateServerRepo()
    const data = await loadServerRepo()
    applyServerSnapshot(data, stores)
  } catch (error) {
    if (error?.code === 'UNAUTHORIZED') clearSession()
    else console.warn('同步服务端数据失败', error)
  } finally {
    syncing = false
  }
}

function scheduleSync() {
  if (syncTimer) clearTimeout(syncTimer)
  syncTimer = window.setTimeout(() => {
    syncTimer = 0
    void syncFromServer()
  }, 250)
}

/** 登录后开一条 SSE；断线由 EventSource 自己重连，重连时带 Last-Event-ID 补发事件 */
export function connectServerEvents(stores) {
  targets = stores
  if (!isServerMode || source || typeof EventSource === 'undefined') return
  source = new EventSource('/api/v1/events')
  source.addEventListener('change', (event) => {
    let payload = null
    try {
      payload = JSON.parse(event.data)
    } catch {
      return
    }
    // fact / plans / orders / config / sync 一律整份重拉，先保证一致
    if (payload?.type) scheduleSync()
  })
  source.onerror = () => {
    // EventSource 会自动重连；这里只记一条日志，避免刷屏
    console.warn('SSE 连接中断，等待自动重连')
  }
}

export function disconnectServerEvents() {
  if (source) {
    source.close()
    source = null
  }
}
