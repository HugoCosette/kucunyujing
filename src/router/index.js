import { createRouter, createWebHistory } from 'vue-router'
import InventoryPanelView from '../views/InventoryPanelView.vue'
import SalesPanelView from '../views/SalesPanelView.vue'
import SalesLedgerView from '../views/SalesLedgerView.vue'
import SalesDictDiffView from '../views/SalesDictDiffView.vue'
import ConfigView from '../views/ConfigView.vue'
import PurchaseOrderView from '../views/PurchaseOrderView.vue'
import HiddenSkusView from '../views/HiddenSkusView.vue'
import LoginView from '../views/LoginView.vue'
import AuditLogView from '../views/AuditLogView.vue'
import UsersView from '../views/UsersView.vue'
import SlotBoardView from '../views/SlotBoardView.vue'
import { isServerMode } from '@/data/repo'
import { isLoggedIn } from '@/data/session'
import { MAIN_PANEL } from '@/data/panels'

const router = createRouter({
  // history 模式：深链刷新靠 dist/404.html 回退到入口页。
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    {
      // 服务端版的登录页；本机模式不会用到（守卫永远放行）
      path: '/login',
      name: 'login',
      component: LoginView,
    },
    {
      path: MAIN_PANEL.path,
      name: MAIN_PANEL.routeName,
      component: InventoryPanelView,
    },
    {
      path: MAIN_PANEL.allPath,
      name: MAIN_PANEL.allRouteName,
      component: SalesPanelView,
    },
    {
      // 销售表的子面板：销售明细湖（日期监测清单 / 缺天忽略 / 月分片），与销售表共用标签页切换。
      path: MAIN_PANEL.salesLedgerPath,
      name: MAIN_PANEL.salesLedgerRouteName,
      component: SalesLedgerView,
    },
    {
      // 销售表的子面板：差异对照（湖里有、产品资料字典里没有的 SKU），可导出与就地补齐。
      path: MAIN_PANEL.salesDiffPath,
      name: MAIN_PANEL.salesDiffRouteName,
      component: SalesDictDiffView,
    },
    {
      path: MAIN_PANEL.purchasePath,
      name: MAIN_PANEL.purchaseRouteName,
      component: PurchaseOrderView,
    },
    {
      // 采购下单的子面板：下单历史（查询 / 删除流水），与下单面板共用同一个视图，靠标签页切换。
      path: MAIN_PANEL.purchaseHistoryPath,
      name: MAIN_PANEL.purchaseHistoryRouteName,
      component: PurchaseOrderView,
    },
    {
      // 旧 `/orders` 深链：已并入「采购下单 → 下单历史」。
      path: MAIN_PANEL.ordersLegacyPath,
      redirect: () => ({ path: MAIN_PANEL.purchaseHistoryPath }),
    },
    {
      // 旧「下单设置」入口：并入 /config 的「下单配置」分组，保留深链兼容并自动落到缸规则。
      path: MAIN_PANEL.purchaseSettingsPath,
      redirect: () => ({ path: MAIN_PANEL.configPath, query: { panel: 'vat' } }),
    },
    {
      path: MAIN_PANEL.configPath,
      name: MAIN_PANEL.configRouteName,
      component: ConfigView,
    },
    {
      path: MAIN_PANEL.hiddenPath,
      name: MAIN_PANEL.hiddenRouteName,
      component: HiddenSkusView,
    },
    {
      // 操作历史（审计）：只读、可导出，不能删
      path: MAIN_PANEL.auditPath,
      name: MAIN_PANEL.auditRouteName,
      component: AuditLogView,
      meta: { serverOnly: true },
    },
    {
      // 账号管理：建号 / 改名 / 重置密码 / 停用启用
      path: MAIN_PANEL.usersPath,
      name: MAIN_PANEL.usersRouteName,
      component: UsersView,
      meta: { serverOnly: true },
    },
    {
      // 库位看板：当前仍是预览版，入口在顶部主导航。
      path: MAIN_PANEL.slotBoardPath,
      name: MAIN_PANEL.slotBoardRouteName,
      component: SlotBoardView,
    },
  ],
})

// 服务端模式必须登录；本机模式（单机版 / 开发降级）永远放行，行为与改造前一致。
router.beforeEach((to) => {
  if (!isServerMode) {
    // 本机模式没有账号与审计：这两个页面直接回主面板，深链也不会白屏
    if (to.meta?.serverOnly) return { path: MAIN_PANEL.path }
    return true
  }
  if (to.name === 'login') return isLoggedIn() ? { path: MAIN_PANEL.path } : true
  if (!isLoggedIn()) {
    return { name: 'login', query: to.fullPath === MAIN_PANEL.path ? {} : { redirect: to.fullPath } }
  }
  return true
})

export default router
