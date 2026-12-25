// 备货模式的常量：色彩类别、系数三键、动销指标与销量权重。
// 库存与销量统一用「公斤」比较：库存（码或公斤）× 公斤系数 = 公斤。

export const CATEGORIES = ['黑白', '彩色']

export const COEFFICIENT_KEYS = [
  { key: 'redLine', label: '红线' },
  { key: 'normal', label: '正常' },
  { key: 'peak', label: '峰值' },
]

// 动销指标：销售表与主面板共用的 5 个字段，其中只有月均条数参与模式判定。
export const HEAT_METRIC_FIELDS = [
  { field: 'monthlyAvgCount', label: '月均条数' },
  { field: 'totalOrders', label: '订单总数' },
  { field: 'activeMonths', label: '动销月份' },
  { field: 'activeCustomers', label: '累计客户' },
  { field: 'cumulativeCount', label: '累积条数' },
]

// 旧表头兼容：列名改过之后，历史导出文件里的旧列名仍按同一字段解析。
export const LEGACY_METRIC_LABELS = new Map([['动销客户', 'activeCustomers']])

// 客户类别：热销 / 常规 按「累计客户是否为 1」分流。
export const CUSTOMER_FLOW = '流通品'
export const CUSTOMER_EXCLUSIVE = '专属品'

// 手动清单里的哨兵条目：专属品默认落在订单货，人工显式选了「自动」就记这一条，
// 否则下次打开又会被默认值拉回订单货。它不是真实的手动模式，界面要过滤掉。
export const AUTO_OVERRIDE_MODE_ID = 'auto'

// 内置默认模式的 key（仅默认模板 / 老配置兼容用）；自动模式列表允许新增、插入、删除、调序，key 不再限定在这五个。
export const MODE_KEYS = ['hot', 'normal', 'bulk', 'tail', 'slow']

// 自动模式的三种备货方式：按天备货 / 按量备货 / 不参与备货。
// 判定口径仍由 mode.metric + mode.participates 表达，这里给界面与下游一个统一取值。
export const MODE_TYPES = [
  { value: 'days', label: '按天备货', metric: 'days', participates: true },
  { value: 'stock', label: '按量备货', metric: 'stock', participates: true },
  { value: 'none', label: '不参与备货', metric: 'none', participates: false },
]

export const MODE_TYPE_LABELS = {
  days: '按天备货',
  stock: '按量备货',
  none: '不参与备货',
}

export function modeTypeOf(mode) {
  if (!mode?.participates || mode?.metric === 'none') return 'none'
  return mode.metric === 'stock' ? 'stock' : 'days'
}

export const MODE_METRICS = {
  days: { label: '天', hint: '按「够卖多少天」比较系数' },
  stock: { label: '公斤', hint: '按库存公斤数直接比较系数' },
  none: { label: '—', hint: '不参与计算，仅做标记' },
}

// 销量加权：每条是「最近 N 个月的月均 × 权重」，权重之和为 1；默认近 1 / 3 / 12 个月。
export const SALES_WINDOW_DEFAULTS = [
  { months: 1, weight: 0.5 },
  { months: 3, weight: 0.3 },
  { months: 12, weight: 0.2 },
]

// 数据只有 12 个月，窗口月数上限固定 12。
export const SALES_WINDOW_MAX_MONTHS = 12

export function createDefaultSalesWeights() {
  return SALES_WINDOW_DEFAULTS.map((entry) => ({ ...entry }))
}
