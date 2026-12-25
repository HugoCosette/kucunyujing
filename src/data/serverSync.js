import { clearSession } from './session.js'
import { invalidateServerRepo, loadServerRepo } from './httpRepo.js'
import { isOwnCommitPending, lastCommittedFactVersion } from './importCommit.js'
import { isServerMode } from './repo.js'
import { applyPlanLayer, undoHistoryForPlans } from './serialize.js'
import { getConfig, refreshProfiles } from '@/stocking/persistence'
import { refreshManualSkus } from '@/stocking/manual'
import { refreshHiddenSkus } from '@/stocking/hidden'
import { refreshSettings } from '@/purchase/persistence'
import { refreshSalesCoverage } from './salesCoverage.js'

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
let appliedFactVersion = null

export async function applyServerSnapshot(data, stores, { fetchedAt = 0 } = {}) {
  const { inventory, purchase } = stores ?? {}
  if (!inventory || !purchase) return

  const factVersion = Number(data.workspace?.factVersion ?? 0)
  if (appliedFactVersion === null) {
    appliedFactVersion = factVersion
  } else if (factVersion !== appliedFactVersion) {
    appliedFactVersion = factVersion
    // 别人的导入 / 切快照 / 清空 / 恢复备份：本端内存还是旧数据，整页重开最稳。
    // 自己刚提交的导入不重开：内存已是新数据（提交与 SSE 广播可能同时在途），
    // 重开会冲掉成功提示和「SKU 数据变动」弹窗；继续往下走完这次同步即可。
    if (factVersion !== lastCommittedFactVersion && !isOwnCommitPending()) {
      window.location.reload()
      return
    }
  }

  const plans = data.plans ?? {}
  // 主面板的「已采纳 / 锁定 / 撤销」看的是 plannedUndoHistory（撤销快照），不是 planned 本身。
  // 远端传来的计划没有「上一次的值」，统一记 0：渲染成已采纳，撤销即清零。
  const undoHistory = undoHistoryForPlans(plans)

  const rows = inventory.inventoryItems
  const { plannedUndoHistory } = applyPlanLayer(rows, { plans, undoHistory })
  // 视图在 setup 时就把 plannedUndoHistory 缓存成了对象引用（`const x = store.plannedUndoHistory`），
  // 换新对象它看不到；必须原地清空再填充。
  const target =
    inventory.plannedUndoHistory && typeof inventory.plannedUndoHistory === 'object'
      ? inventory.plannedUndoHistory
      : {}
  for (const key of Object.keys(target)) delete target[key]
  Object.assign(target, plannedUndoHistory)

  // shallowRef 需要换一个引用才会触发视图更新；
  // 主面板的行是在 factRevision 变化时才重建的，所以这里必须一并 bump。
  inventory.inventoryItems = [...rows]
  inventory.bumpFactRevision()

  const document = data.documents?.purchaseOrders
  // 草稿要按「是否还没被服务端确认」合并：整份快照直接覆盖会把刚填、还没传上去的草稿冲掉
  if (document) purchase.applyOrdersDocument(document, { fetchedAt })

  applyServerSettings(stores)
}

/** 配置类：备货方案 / 手动清单 / 屏蔽清单 / 下单设置，整份覆盖（后写覆盖） */
function applyServerSettings(stores) {
  const { stocking, purchase } = stores ?? {}

  // 四份设置都是「整份文档」，model 层有模块级缓存，必须先失效再读
  const profiles = refreshProfiles()
  const manual = refreshManualSkus(getConfig())
  const hidden = refreshHiddenSkus()
  const settings = refreshSettings()

  if (stocking) {
    stocking.profileFile = profiles
    stocking.manual = manual
    stocking.hidden = hidden
  }
  if (purchase) purchase.settings = settings

  // 忽略清单 / 清洗字典这类「派生自文档」的东西，reload 或重算一次才算真的同步
  void refreshSalesCoverage()
}

export async function syncFromServer(stores = targets) {
  if (!isServerMode || syncing || !stores) return
  syncing = true
  try {
    // 记下开始拉取的时间：拉取途中才保存成功的草稿可能还不在这次快照里，不能被它冲掉
    const fetchedAt = Date.now()
    invalidateServerRepo()
    const data = await loadServerRepo()
    applyServerSnapshot(data, stores, { fetchedAt })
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
  // 先记住当前事实版本：否则「另一端点清空/导入」时本端 appliedFactVersion 还是 null，
  // 第一次事件只会被当成初始值记下来，不会触发重载。
  void loadServerRepo()
    .then((data) => {
      if (appliedFactVersion === null) {
        appliedFactVersion = Number(data.workspace?.factVersion ?? 0)
      }
    })
    .catch(() => {})
  source = new EventSource('/api/v1/events')
  source.addEventListener('change', (event) => {
    let payload = null
    try {
      payload = JSON.parse(event.data)
    } catch {
      return
    }
    // fact / plans / orders / config / sync 一律整份重拉，先保证一致
    // ????? factVersion??????????????????????????
    if (payload?.type === 'manualSkus') {
      window.location.reload()
      return
    }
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
