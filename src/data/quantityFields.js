import { HEAT_METRIC_FIELDS } from '@/stocking/constants'

// 唯一标识：总表与销售表共有的 SKU 关联键，不参与任何因子。
export const SKU_ID_FIELD = 'skuId'
export const SKU_ID_LABEL = '唯一标识'

// 导入的数值字段定义：主面板数量列，导入解析与导出共用。
// 「生产中」= 生产排期快照里还没回货的重量（公斤），在途的存量部分；
// 「欠货」= 客户还没拿到的量（公斤），KG 原值、Y / 码按出码率折算；
// 只展示，不参与库存/预警/建议计算；不导入该分表时整列 0。
// 「在途库存」不再来自导入，由「生产中 + 今日已下单」派生（见 src/purchase/inTransit.js）。
export const QUANTITY_FIELDS = [
  { field: 'backorder', label: '欠货' },
  { field: 'weeklySales', label: '周销量' },
  { field: 'producing', label: '生产中' },
  { field: 'warehouseStock', label: '在仓库存' },
  { field: 'totalOutbound', label: '总出库数量' },
]

// 动销指标：由销售表提供；其中月均条数决定模式归属，其余仅展示与统计。
export const HEAT_FACTOR_FIELDS = HEAT_METRIC_FIELDS
