import { HEAT_FACTOR_FIELDS } from './quantityFields.js'

// 销售表列：品名、颜色来自主面板；动销指标取主面板导入的销售表；
// 客户CR5率与按月销量 / 条数 / 订单数由「导入销售表」叠加，不在本页重新计算。
// 月份是滚动月桶（`YYYY-MM`，旧 → 新）：`monthKeys` 由清洗结果给出，不再固定成 1-12 月的日历槽位。
// 销量统一为公斤：码单位由出码率换算（码 ÷ 出码率），公斤单位取原值。

// 比例列：品名父行不能求和，按 weightKey 对应的列加权平均（缺权重列时退回算术平均）。
// 客户CR5率 = 销量前 5 的客户占该 SKU 总销量的比例，清洗引擎按 0~1 输出，页面显示为百分比。
export const SALES_RATIO_COLUMNS = [
  { key: 'customerCr5', label: '客户CR5率', kind: 'percent', weightKey: 'cumulativeCount' },
]

/** `2026-01` → `26-01`：列头带年份，跨年时不会出现两个「1月」 */
export function monthLabel(monthKey) {
  const [year, month] = String(monthKey ?? '').split('-')
  return year && month ? `${year.slice(2)}-${month}` : String(monthKey ?? '')
}

/** 月桶字段：index 是数组下标（monthSales / monthCounts 等都按它取值） */
export function salesMonthFields(monthKeys = []) {
  return monthKeys.map((monthKey, index) => {
    const label = monthLabel(monthKey)
    return {
      monthKey,
      index,
      label,
      countKey: `month:${monthKey}:count`,
      salesKey: `month:${monthKey}:sales`,
      orderKey: `month:${monthKey}:order`,
      countLabel: `${label} 条数`,
      salesLabel: `${label} 销量`,
      orderLabel: `${label} 订单数`,
    }
  })
}

export function createSalesTableColumns(monthKeys = []) {
  return [
    { key: 'product', label: '品名' },
    { key: 'color', label: '颜色' },
    ...HEAT_FACTOR_FIELDS.map(({ field, label }) => ({ key: field, label })),
    ...SALES_RATIO_COLUMNS,
    ...salesMonthFields(monthKeys).flatMap((entry) => [
      {
        key: entry.countKey,
        label: entry.countLabel,
        monthKey: entry.monthKey,
        index: entry.index,
        kind: 'count',
      },
      {
        key: entry.salesKey,
        label: entry.salesLabel,
        monthKey: entry.monthKey,
        index: entry.index,
        kind: 'sales',
      },
      {
        key: entry.orderKey,
        label: entry.orderLabel,
        monthKey: entry.monthKey,
        index: entry.index,
        kind: 'order',
      },
    ]),
  ]
}
