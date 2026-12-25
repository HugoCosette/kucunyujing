// 备货计算：库存与销量统一用「公斤」比较。
// 库存里「在仓库存」是 SKU 自己的单位（码或公斤），乘以公斤系数换成公斤；
// 生产中取生产排期快照的重量列（本来就是公斤）；需安排由人工按公斤填写。
// 热销 / 常规按「够卖多少天」比较（日库销比），按量按库存公斤数直接比较。

export function composeProductColorSkuId(product, color) {
  return `${String(product ?? '').trim()}|${String(color ?? '').trim()}`
}

// 手动添加的 SKU：唯一标识按 MANUAL-0001 递增（见 src/utils/skuCreate.js），不是三张分表来的。
const MANUAL_SKU_ID_PATTERN = /^MANUAL-\d+$/
export function isManualSkuId(skuId) {
  return MANUAL_SKU_ID_PATTERN.test(String(skuId ?? '').trim())
}

// 反向拆「品名|颜色」：排期里出现、但库存总表里没有的 SKU 只能靠唯一标识还原名称。
export function parseProductColorSkuId(skuId) {
  const text = String(skuId ?? '').trim()
  const separator = text.indexOf('|')
  if (separator < 0) return { product: text, color: '' }
  return {
    product: text.slice(0, separator).trim(),
    color: text.slice(separator + 1).trim(),
  }
}

function resolveIssue(item, kgFactor) {
  if (item.excluded) {
    // 订单货只是「不做预测」，数量和预警都不算，但照常进采购下单面板。
    if (item.manualBehavior === 'order') {
      return {
        long: item.exclusive
          ? '专属品：默认按订单货处理，按客户订单填量，不参与预警与评分'
          : '订单货：按客户订单填量，不参与预警与评分',
        short: item.exclusive ? '专属品' : '订单货',
      }
    }
    return {
      long: `${item.modeLabel || item.modeName || '该模式'}：不参与备货计算`,
      short: item.exclusive ? '专属品' : item.modeName || '不参与',
    }
  }
  if (!item.modeParticipates || (item.modeMetric ?? 'none') === 'none') {
    return { long: '未命中可计算的模式', short: '未命中' }
  }
  if (!item.stockingCoefficients) {
    return item.category
      ? { long: `该模式未配置「${item.category}」系数`, short: `缺${item.category}系数` }
      : { long: '色彩未填写，无法确定取黑白还是彩色系数', short: '色彩未填' }
  }
  if (!kgFactor) {
    return {
      long: '该 SKU 缺少出码率，无法把库存换算成公斤（请补齐出码率后重新清洗）',
      short: '缺出码率',
    }
  }
  return { long: '', short: '' }
}

// 预警灯只描述「当前指标相对三档的位置」，纯给人看：
// < 红线 → 紧急补货；> 峰值 → 降低库存；≥ 正常 × 80%（且没超峰值）→ 无需补货；其余常规补货。
// 绿区上沿取「峰值」而不是「正常 × 120%」：需安排直接进预计库存，加量必须单调变好 ——
// 上沿若停在 1.2 × 正常，已补到位的行再加点量就会从绿掉回黄，还顶着「常规补货」的文案，
// 而实际含义是「已超目标、暂时别加」，方向读反了。
function getUrgency(indicator, coefficients) {
  if (indicator === null || Number.isNaN(indicator)) {
    return { text: '模式缺省', tone: 'unavailable' }
  }
  if (indicator < coefficients.redLine) return { text: '紧急补货', tone: 'red' }
  if (indicator > coefficients.peak) return { text: '降低库存', tone: 'purple' }
  if (indicator >= coefficients.normal * 0.8) return { text: '无需补货', tone: 'green' }
  return { text: '常规补货', tone: 'yellow' }
}

export function calculateInventoryRow(item) {
  const kgFactor =
    Number.isFinite(item.kgFactor) && item.kgFactor > 0 ? item.kgFactor : null
  // 需安排：人工按公斤填写（锁定态才算有效计划，未锁的草稿由页面另行展示）
  const planned = item.planned ?? 0
  // 采购执行层：累计下单来自订单流水（只统计 active），只做留痕与「已到仓」判据。
  const ordered = Number(item.ordered) > 0 ? Number(item.ordered) : 0
  const received = Number(item.received) > 0 ? Number(item.received) : 0
  // 欠货：客户还没拿到的量（公斤）。只展示，不参与库存、预警与建议需安排。
  const backorder = Number(item.backorder) > 0 ? Number(item.backorder) : 0
  // 在仓库存是 SKU 自己的单位（码或公斤）→ 换算成公斤
  const warehouseKg = kgFactor ? item.warehouseStock * kgFactor : null
  // 在途 = 生产中（排期快照未回货） + 今日已下单（确认了、还没进排期），口径见 src/purchase/inTransit.js。
  // 调用方按 skuId 传入 inTransitKg；没传时退回只取导入侧的生产中。
  const producingKg =
    Number.isFinite(item.producingKg) ? Math.max(0, item.producingKg) : Number(item.producing) || 0
  const pendingOrderKg =
    Number.isFinite(item.pendingOrderKg) ? Math.max(0, item.pendingOrderKg) : 0
  const inTransitKg = Number.isFinite(item.inTransitKg)
    ? Math.max(0, item.inTransitKg)
    : producingKg + pendingOrderKg
  // 理论库存 = 在仓 + 在途（此刻能指望的全部货，不含还没下单的需安排）
  const theoreticalStock = warehouseKg === null ? null : warehouseKg + inTransitKg
  // 预计库存 = 理论库存 + 锁定需安排，是决策看的那一列
  const projectedStock =
    theoreticalStock === null ? null : theoreticalStock + planned

  const metric = item.modeMetric ?? 'none'
  const coefficients = item.stockingCoefficients ?? null
  const dailySales = Number.isFinite(item.dailySales) ? item.dailySales : null

  const issue = resolveIssue(item, kgFactor)
  const strategyAvailable = issue.long === ''

  let redLineStock = null
  let normalStock = null
  let peakStock = null
  let indicator = null

  if (strategyAvailable) {
    if (metric === 'days') {
      // 日库销比 = 库存公斤 ÷ 日销量（公斤）；销量为 0 时视为无限大天数。
      indicator = dailySales > 0 ? projectedStock / dailySales : Number.POSITIVE_INFINITY
      redLineStock = coefficients.redLine * dailySales
      normalStock = coefficients.normal * dailySales
      peakStock = coefficients.peak * dailySales
    } else {
      // 按量模式：系数本身就是公斤
      indicator = projectedStock
      redLineStock = coefficients.redLine
      normalStock = coefficients.normal
      peakStock = coefficients.peak
    }
  }

  const shortage = strategyAvailable ? normalStock - projectedStock : null

  const urgency = item.excluded
    ? { text: item.manualBehavior === 'order' ? '订单货' : '不参与', tone: 'unavailable' }
    : strategyAvailable
      ? getUrgency(indicator, coefficients)
      : { text: '模式缺省', tone: 'unavailable' }

  return {
    ...item,
    dailySales,
    kgFactor,
    warehouseKg,
    backorder,
    // 系数原样透出：天数模式是「天」，按量 / 手动自定是「公斤」。
    redLineFactor: strategyAvailable ? coefficients.redLine : null,
    normalFactor: strategyAvailable ? coefficients.normal : null,
    peakFactor: strategyAvailable ? coefficients.peak : null,
    redLineStock,
    normalStock,
    peakStock,
    ordered,
    received,
    inTransitKg,
    producingKg,
    pendingOrderKg,
    theoreticalStock,
    projectedStock,
    daysOfStock: indicator,
    shortage,
    shortageRate:
      !strategyAvailable || !normalStock ? null : (shortage / normalStock) * 100,
    strategyAvailable,
    strategyIssue: issue.long,
    strategyIssueShort: issue.short,
    excluded: Boolean(item.excluded),
    urgencyText: urgency.text,
    urgencyTone: urgency.tone,
  }
}

// 建议需安排（公斤）：补到「正常库存」（绿区中位）的差额。
// 基数用理论库存（在仓 + 在途）；欠货只展示，不参与计算。
export function getSuggestedPlanned(row) {
  if (!row?.strategyAvailable) return 0
  return Math.max(0, Math.ceil(row.normalStock - (Number(row.theoreticalStock) || 0)))
}

// 表格展示口径：数量一律取整到整数（不出现小数），缺省与无穷大保留文字。
export function formatQuantity(value) {
  if (value === null || value === undefined) return '缺省'
  if (!Number.isFinite(value)) return '∞'
  return String(Math.round(value))
}

export function formatRate(value, strategyAvailable) {
  if (!strategyAvailable) return '缺省'
  return value === null ? '--' : `${Math.round(value)}%`
}

export function formatRatio(value) {
  if (value === null || value === undefined) return '--'
  if (!Number.isFinite(value)) return '∞'
  return String(Math.round(value))
}

export function formatProductEditorValue(product) {
  const match = product.match(/^(\d+[a-z]+)(.+)$/i)
  return match ? `${match[1]}\n${match[2]}` : product
}

export function normalizeProductName(product) {
  return product.replace(/\s+/g, '').trim()
}

// 唯一标识是总表与销售表唯一的关联键；缺失时按空串处理，导入阶段已拦截。
export function normalizeSkuId(value) {
  return String(value ?? '').trim()
}
