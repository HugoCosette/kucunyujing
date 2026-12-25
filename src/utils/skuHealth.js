// SKU 健康度评分的输入口径：主面板「评分」列与 SKU 弹窗共用，
// 避免两处各拼一份因子、算出不同的综合评分。
import { evaluateBulkScoring, evaluateScoring } from '@/stocking'
import { getSuggestedPlanned } from '@/utils/inventory'

// row 是 calculateInventoryRow 的结果（弹窗与主面板行都满足）。
export function buildScoringMetrics(row, salesEntry = null) {
  return {
    cr5: salesEntry?.cr5 ?? null,
    activeCustomers: row?.activeCustomers,
    // 动销月份来自销售表：弹窗与主面板行都在 metrics 里透传，销售表入口直接读 metrics。
    activeMonths: salesEntry?.metrics?.activeMonths ?? row?.activeMonths ?? null,
    sales: salesEntry?.sales ?? row?.monthSales,
    cumulativeSales: salesEntry?.cumulativeSales ?? row?.cumulativeSales,
    suggestedQuantity: getSuggestedPlanned(row),
    monthlySales: row?.monthlySales,
    theoreticalStock: row?.theoreticalStock,
  }
}

// 专属品 / 尾货 / 模式缺省一律按「不参与」；按量备货模式走该模式自己的 2 项判定，没有综合分。
// monthKeys 是销售表的滚动月桶（旧 → 新），atKey 是业务日（YYYY-MM-DD），环比按它取月。
export function evaluateRowHealth({ row, salesEntry = null, config, monthKeys = [], atKey = '' }) {
  const participates = Boolean(row?.strategyAvailable) && !row?.excluded
  const metrics = buildScoringMetrics(row, salesEntry)
  if (row?.modeKind === 'stock') {
    return evaluateBulkScoring({
      metrics,
      participates,
      healthScoring: row?.modeHealthScoring ?? null,
    })
  }
  return evaluateScoring({ config, participates, metrics, monthKeys, atKey })
}
