// 在途口径（唯一实现）
// ================================================================
// 在途 = 生产中 + 今日已下单，两块都是「此刻还没进仓的货」：
//   生产中     = 生产排期快照里还没回货的重量（导入「生产排期」分表）
//   今日已下单 = 当前业务日确认、还没出现在排期快照里的分订单（业务日 = 数据日 + 1，不读系统时间）
//
// 为什么不再用「排单累计 − 回货累计」：
//   排期表导出的是**当日快照**（回货的行当天就消失），不是只增不减的流水；
//   拿快照去减流水，起点、截止、单调性三样都对不上，只能靠基线硬凑。
//   快照本身就是在产余额，直接加总即可，不需要任何基线。
//
// 为什么要有「今日已下单」：
//   排期表每天只更新一次（截至昨天 23:59）。今天确认的单还没进快照，
//   先单独记一列；明天导入时它要么出现在「生产中」，要么没出现、按作废处理。
//
// 在仓库存不参与在途：它是库存结存表的当日结果，只用来算理论 / 预计库存。

function amount(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : 0
}

function toMap(source) {
  if (source instanceof Map) return source
  if (source && typeof source === 'object') return new Map(Object.entries(source))
  return new Map()
}

/**
 * 单个 SKU 的在途拆分。
 * @param {{producingKg?: number, pendingOrderKg?: number}} input
 * @returns {{producingKg: number, pendingOrderKg: number, inTransitKg: number}}
 */
export function reconcileSku({ producingKg, pendingOrderKg } = {}) {
  const producing = amount(producingKg)
  const pending = amount(pendingOrderKg)
  return {
    producingKg: producing,
    pendingOrderKg: pending,
    inTransitKg: producing + pending,
  }
}

/**
 * 一次算出全表每个 SKU 的在途拆分。
 * @param {object} input
 * @param {{skuId?: string, producing?: number}[]} input.items 导入后的库存行（producing = 排期快照未回货公斤）
 * @param {Map<string, number>|Record<string, number>} [input.pendingOrderTotals] 每 SKU 的「最近一次导入之后确认、且未到货」公斤
 * @returns {Map<string, ReturnType<typeof reconcileSku>>}
 */
export function buildInTransitIndex({ items, pendingOrderTotals } = {}) {
  const pending = toMap(pendingOrderTotals)
  const index = new Map()

  for (const item of items ?? []) {
    const skuId = String(item?.skuId ?? '').trim()
    if (!skuId) continue
    index.set(
      skuId,
      reconcileSku({
        producingKg: item.producing,
        pendingOrderKg: pending.get(skuId) ?? 0,
      }),
    )
  }

  return index
}
