// 库位看板首版预览的模拟配置。
// 这里的仓库、区域容量、流水区间和坑位参数都只用于预览，不代表现场最终规划。
// 接入真实库位规划 / 流水后，先替换 areaPlan 与数据来源，计算规则保持不变。

export const PREVIEW_START_DATE = '2026-07-01'
export const PREVIEW_END_DATE = '2026-12-09'
// 仅在没有条数 / 没有容量时兜底；正常预览会按目标利用率自动估算一个临时的每坑条数。
export const PREVIEW_ROLLS_PER_SLOT = 5
export const PREVIEW_TARGET_UTILIZATION = 0.95
export const PREVIEW_WARN_LINE = 0.9
export const PREVIEW_OVER_LINE = 1

// 第一条为默认，按顺序命中。
export const PREVIEW_ROLL_KG_RULES = [
  { keyword: '氨纶', kgPerRoll: 20 },
  { keyword: '', kgPerRoll: 100 },
]

export const PREVIEW_WAREHOUSES = [
  { id: '', label: '全部库存仓' },
  { id: 'GZ', label: '广州仓' },
  // 当前只有广州仓有库位规划与容量数据；福建 / 杭州保留选项但置灰不可选。
  { id: 'FJ', label: '福建仓', disabled: true },
  { id: 'HZ', label: '杭州仓', disabled: true },
]

const AREA_GROUPS = [
  {
    subWarehouseId: 'W1',
    subWarehouseName: '1号仓',
    levelLabel: '',
    groupKey: 'W1',
    areas: [
      ['AB', 2140],
      ['CE', 2400],
      ['FK', 2169],
      ['M1', 285],
    ],
  },
  {
    subWarehouseId: 'W2',
    subWarehouseName: '2号仓',
    levelLabel: '',
    groupKey: 'W2',
    areas: [
      ['PQ', 1844, ['QQ']],
      ['RT', 2154, ['TT']],
      ['XY', 1897, ['YY']],
    ],
  },
  {
    subWarehouseId: 'W3',
    subWarehouseName: '3号仓',
    levelLabel: '一层',
    groupKey: 'W3F1',
    areas: [
      ['3A', 563],
      ['3B', 625],
    ],
  },
  {
    subWarehouseId: 'W3',
    subWarehouseName: '3号仓',
    levelLabel: '二层',
    groupKey: 'W3F2',
    areas: [
      ['3C', 563],
      ['3E', 625],
    ],
  },
]

export const PREVIEW_AREA_PLAN = AREA_GROUPS.flatMap((group) =>
  group.areas.map(([areaCode, capacitySlots, aliases = []]) => ({
    areaKey: `${group.groupKey}-${areaCode}`,
    warehouseId: 'GZ',
    warehouseName: '广州仓',
    subWarehouseId: group.subWarehouseId,
    subWarehouseName: group.subWarehouseName,
    levelLabel: group.levelLabel,
    groupKey: group.groupKey,
    floorName: group.levelLabel
      ? `${group.subWarehouseName}·${group.levelLabel}`
      : group.subWarehouseName,
    areaCode,
    areaName: areaCode,
    aliases,
    capacitySlots,
  })),
)

// 总容量始终由区域容量相加，不在页面或说明文案里另写一份。
export const PREVIEW_TOTAL_CAPACITY = PREVIEW_AREA_PLAN.reduce(
  (sum, area) => sum + area.capacitySlots,
  0,
)

export const PREVIEW_SIMULATION = {
  // 流入暂无真实数据，继续按确定性规则模拟。
  // 出库在有完整销售明细湖时使用真实逐日出库；没有时退回模拟。
  flowStartDate: PREVIEW_START_DATE,
  flowEndDate: PREVIEW_END_DATE,
  activeSkuPercent: 35,
  inboundCountMin: 2,
  inboundCountMax: 4,
  outflowCountMin: 2,
  outflowCountMax: 4,
  inboundRollsMax: 5,
  outflowRollsMax: 4,
  batchDetail: true,
}
