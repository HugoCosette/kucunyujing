// 主面板（导航上叫「需求表」）：业务主线。新的需求、数据结构和交互调整都在这里与「配置板块」中完成。
export const MAIN_PANEL = {
  key: 'main',
  label: '需求表',
  path: '/',
  routeName: 'home',
  // 销售表：只读展示主面板 SKU 的动销指标，并叠加本页“导入销售表”的 1-12 月条数与重量。
  allLabel: '销售表',
  allPath: '/sales',
  allRouteName: 'sales',
  slotBoardLabel: '库位看板',
  slotBoardPath: '/slot-board-preview',
  slotBoardRouteName: 'slotBoardPreview',
  // 销售表的两个子面板：销售表（主表）/ 销售明细湖（日期监测清单 + 缺天忽略 + 月分片）。
  // 与「采购下单 → 下单面板 / 下单历史」同模式：顶部导航仍只有四个入口，子面板只在页内切换。
  salesTabLabel: '销售表',
  salesLedgerLabel: '销售明细湖',
  salesLedgerPath: '/sales/ledger',
  salesLedgerRouteName: 'salesLedger',
  salesDiffLabel: '缺出码率',
  salesDiffPath: '/sales/dict',
  salesDiffRouteName: 'salesDiff',
  // 采购下单：把主面板写下的需安排按染厂拆成分订单；设置页维护染厂、分单人员与 SKU 可选染厂。
  purchaseLabel: '采购下单',
  purchasePath: '/purchase',
  purchaseRouteName: 'purchase',
  // 采购下单页的两个子面板：下单面板（拆单 + 确认）/ 下单历史（查询 + 删除流水）。
  purchaseOrderTabLabel: '下单面板',
  purchaseHistoryTabLabel: '下单历史',
  purchaseHistoryPath: '/purchase/history',
  purchaseHistoryRouteName: 'purchaseHistory',
  // 旧 `/orders` 深链保留为跳转，落到「采购下单 → 下单历史」。
  ordersLegacyPath: '/orders',
  // 下单设置已并入「配置板块」页（/config 的下单配置分组）；旧路径保留为跳转，深链不会 404。
  purchaseSettingsLabel: '下单设置',
  purchaseSettingsPath: '/purchase/settings',
  purchaseSettingsRouteName: 'purchaseSettings',
  configLabel: '配置板块',
  configPath: '/config',
  configRouteName: 'config',
  // 屏蔽列表：独立页面，入口固定在顶部导航右侧，与主面板业务入口分开。
  hiddenLabel: '屏蔽列表',
  hiddenPath: '/hidden',
  hiddenRouteName: 'hidden',
  // 操作历史（审计）与账号管理：只在服务端模式出现，跟着「谁改了什么」一起用。
  auditLabel: '操作历史',
  auditPath: '/audit',
  auditRouteName: 'audit',
  usersLabel: '账号管理',
  usersPath: '/users',
  usersRouteName: 'users',
}

// 顶部导航入口：需求表 → 采购下单 → 销售表 → 库位看板 → 配置板块。
export const mainNavEntries = [
  { key: MAIN_PANEL.key, label: MAIN_PANEL.label, path: MAIN_PANEL.path },
  {
    key: `${MAIN_PANEL.key}-purchase`,
    label: MAIN_PANEL.purchaseLabel,
    path: MAIN_PANEL.purchasePath,
  },
  { key: `${MAIN_PANEL.key}-all`, label: MAIN_PANEL.allLabel, path: MAIN_PANEL.allPath },
  {
    key: `${MAIN_PANEL.key}-slot-board`,
    label: MAIN_PANEL.slotBoardLabel,
    path: MAIN_PANEL.slotBoardPath,
  },
  {
    key: `${MAIN_PANEL.key}-config`,
    label: MAIN_PANEL.configLabel,
    path: MAIN_PANEL.configPath,
  },
]

// 顶部导航右侧的辅助入口：屏蔽列表 + 操作历史 + 账号管理。
// serverOnly 的入口在本机模式（单机版 / 开发降级）不显示，路由也会把它们挡回主面板。
export const utilityNavEntries = [
  {
    key: `${MAIN_PANEL.key}-hidden`,
    label: MAIN_PANEL.hiddenLabel,
    path: MAIN_PANEL.hiddenPath,
  },
  {
    key: `${MAIN_PANEL.key}-audit`,
    label: MAIN_PANEL.auditLabel,
    path: MAIN_PANEL.auditPath,
    serverOnly: true,
  },
  {
    key: `${MAIN_PANEL.key}-users`,
    label: MAIN_PANEL.usersLabel,
    path: MAIN_PANEL.usersPath,
    serverOnly: true,
  },
]
