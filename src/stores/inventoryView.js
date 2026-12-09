import { ref } from 'vue'
import { defineStore } from 'pinia'

// 主面板的「查看状态」：筛选条件、展开的品名、批量勾选、当前行与表格滚动位置。
// App.vue 的 RouterView 带 :key，路由一变就重建视图组件；这些只跟「人怎么看这张表」有关的
// 状态放进 store，切到采购下单页再回来才能停在离开前的位置。
// 有意只留内存（刷新页面恢复默认视图），与事实层 / 计划层的持久化互不影响。
function createInventoryViewState() {
  // 同步刷新前存下的查看状态（一次性），没有就用默认值。
  const saved = takeInventoryViewState() ?? {}
  const pick = (field, fallback) => (saved[field] === undefined ? fallback : saved[field])
  return {
    productFilter: ref(pick('productFilter', '')),
    colorFilter: ref(pick('colorFilter', '')),
    // 预警组支持多选；预警组与采购状态组互斥。
    selectedWarningTones: ref(pick('selectedWarningTones', [])),
    selectedModeLabels: ref(pick('selectedModeLabels', [])),
    // 树形分类筛选：值是分类名，'__uncategorized__' 表示没有分类的 SKU。
    selectedCategories: ref(pick('selectedCategories', [])),
    // SPU 等级筛选：存档位 key（配置里改名不影响），'ungraded' 表示月均缺失、父行显示「—」的品名。
    selectedSpuGradeKeys: ref(pick('selectedSpuGradeKeys', [])),
    // 采购状态组单选：全部（三者都为 false）、下单中、今日已下单、已下单或已到仓。
    // 今日已下单 = 最近一次导入之后确认、还没进排期快照的分订单（下次导入后并入生产中）。
    onlyTodayOrdered: ref(pick('onlyTodayOrdered', false)),
    // 下单中 = 已采纳、等待确认下单，由主面板需安排的锁定记录判定。
    onlyOrdering: ref(pick('onlyOrdering', false)),
    // null = 还没进过主面板（默认全部展开）；[] = 用户主动把品名都收起了。
    expandedProductKeys: ref(pick('expandedProductKeys', null)),
    // 批量补货勾选：只记 SKU 标识集合。行会随虚拟滚动装卸，选择状态不能挂在行上。
    selectedSkuIds: ref(new Set()),
    selectedRowId: ref(pick('selectedRowId', null)),
    tableScrollTop: ref(pick('tableScrollTop', 0)),
    // 需安排草稿（手填但还没采纳的公斤数）：切页回来还要能接着填。
    plannedDrafts: ref({}),
    // 勾选时自动预填的草稿（id → 填入的建议值）：取消勾选时只撤回没被改过的那些。
    selectionAutoDrafts: ref(new Map()),
  }
}

export const useInventoryViewStore = defineStore('inventory-view', createInventoryViewState)

// ---------------------------------------------------------------------------
// 跨「同步刷新」保留查看状态
// 别的账号一改数据，本页会整体刷新一次（以云端为准重载），刷新会重建视图组件。
// 这里在刷新前把筛选/展开/滚动存进 sessionStorage，启动时取回一次，避免「别人下了单，
// 我这边筛选条件被清空」。取回后立即删除，所以手动按 F5 仍是恢复默认视图（原有行为）。
// ---------------------------------------------------------------------------
const VIEW_STATE_KEY = 'kucunyujing.viewState'

const VIEW_FIELDS = [
  'productFilter',
  'colorFilter',
  'selectedWarningTones',
  'selectedModeLabels',
  'selectedCategories',
  'selectedSpuGradeKeys',
  'onlyTodayOrdered',
  'onlyOrdering',
  'expandedProductKeys',
  'tableScrollTop',
  'selectedRowId',
]

export function saveInventoryViewState() {
  try {
    const store = useInventoryViewStore()
    const payload = {}
    for (const field of VIEW_FIELDS) payload[field] = store[field]
    window.sessionStorage.setItem(VIEW_STATE_KEY, JSON.stringify(payload))
  } catch {
    // 隐私模式等情况忽略：最多是刷新后回到默认视图
  }
}

export function takeInventoryViewState() {
  try {
    const raw = window.sessionStorage.getItem(VIEW_STATE_KEY)
    if (!raw) return null
    window.sessionStorage.removeItem(VIEW_STATE_KEY)
    return JSON.parse(raw)
  } catch {
    return null
  }
}
