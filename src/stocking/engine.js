import {
  AUTO_OVERRIDE_MODE_ID,
  CUSTOMER_EXCLUSIVE,
  CUSTOMER_FLOW,
  SALES_WINDOW_DEFAULTS,
  SALES_WINDOW_MAX_MONTHS,
  modeTypeOf,
} from './constants.js'
import { getAutoModes, getManualModes, getSalesWeights, normalizeConfig } from './validate.js'

const DAYS_PER_MONTH = 30

function toOverrideMap(overrides) {
  if (overrides instanceof Map) return overrides
  if (overrides && typeof overrides === 'object') return new Map(Object.entries(overrides))
  return new Map()
}

// 加权月销量 = Σ(基准月往前 N 个月的月均 × 该档权重)；默认 1 / 3 / 12 三档即
// 近1个月 ×w1 + 近3个月月均 ×w3 + 近12个月月均 ×w12。
// counts 是「旧 → 新」的滚动月桶，baseIndex 是基准月（最近一个完整自然月）的下标；
// 缺失月份按 0 计入（分母固定 N，与「12 个月全平均、含 0」的口径一致）。
export function weightedMonthlySales(counts, baseIndex, weights) {
  if (!Array.isArray(counts) || counts.length === 0) return null
  const lastIndex = counts.length - 1
  const base =
    Number.isFinite(baseIndex) && baseIndex >= 0
      ? Math.min(Math.trunc(baseIndex), lastIndex)
      : lastIndex

  const entries = Array.isArray(weights) && weights.length > 0 ? weights : SALES_WINDOW_DEFAULTS
  let total = 0
  for (const entry of entries) {
    const months = Math.min(
      Math.max(Math.trunc(Number(entry?.months)) || 0, 1),
      SALES_WINDOW_MAX_MONTHS,
    )
    const weight = Number(entry?.weight)
    if (!Number.isFinite(weight) || weight === 0) continue

    let sum = 0
    for (let offset = 0; offset < months; offset += 1) {
      const index = base - offset
      if (index < 0) break
      const value = Number(counts[index])
      if (Number.isFinite(value)) sum += value
    }
    total += weight * (sum / months)
  }
  return total
}

// 模式判定只看月均条数：按顺序命中第一条「区间包含该值」的模式（顺序即优先级）。
// 区间端点留空表示不限（下限 0 / 上限 +∞）；落在区间空档时退回到「下限最高且不高于该值」的模式。
function matchMode(modes, monthlyAvg) {
  for (const mode of modes) {
    const from = mode.range?.from ?? 0
    const to = mode.range?.to ?? Number.POSITIVE_INFINITY
    if (monthlyAvg >= from && monthlyAvg <= to) return mode
  }
  let fallback = null
  let fallbackFrom = Number.NEGATIVE_INFINITY
  for (const mode of modes) {
    const from = mode.range?.from ?? 0
    if (monthlyAvg >= from && from > fallbackFrom) {
      fallback = mode
      fallbackFrom = from
    }
  }
  return fallback ?? modes[modes.length - 1] ?? null
}

function createResult(overrides = {}) {
  return {
    modeKey: '',
    modeName: '',
    modeLabel: '',
    // 模式类型：days / stock / none；手动模式记 manual / manual-order。
    modeKind: '',
    // 按量备货模式自己的 2 项健康度判定区间；其它模式为 null。
    modeHealthScoring: null,
    // 专属品默认挂到「订单货模式」上，autoModeKey 保留它本来会落入的自动模式，
    // 供设置页「命中 N 个（专属品 M）」的统计归因。
    autoModeKey: '',
    metric: 'none',
    participates: false,
    coefficients: null,
    monthlySales: null,
    dailySales: null,
    // exclusive：当前是按专属品（订单货）在处理；exclusiveEligible：按数据看它够不够专属品条件。
    // 后者与人工选择无关，弹窗用它决定「切到自动」要不要留哨兵。
    exclusive: false,
    exclusiveEligible: false,
    excluded: true,
    strategy: 'auto',
    modeId: '',
    manualBehavior: '',
    manualCoefficients: null,
    ...overrides,
  }
}

function evaluateManual(item, mode, override, weights, baseIndex) {
  const behavior = mode.behavior
  const coefficients = behavior === 'custom' ? override.coefficients ?? mode.defaultCoefficients ?? null : null
  const monthlySales = weightedMonthlySales(item?.monthSales, baseIndex, weights)

  return createResult({
    modeKey: mode.id,
    modeName: mode.name,
    modeLabel: mode.name,
    modeKind: behavior === 'custom' ? 'manual' : 'manual-order',
    // 手动自定系数模式按库存条数比较（与按量模式同一口径）；订单货不参与备货策略。
    metric: behavior === 'custom' ? 'stock' : 'none',
    participates: behavior === 'custom' && Boolean(coefficients),
    coefficients,
    monthlySales,
    dailySales: Number.isFinite(monthlySales) ? monthlySales / DAYS_PER_MONTH : null,
    excluded: behavior !== 'custom',
    strategy: 'manual',
    modeId: mode.id,
    manualBehavior: behavior,
    manualCoefficients: coefficients,
  })
}

// 建一次评估器跑全部 SKU：手动清单命中即短路，不参与自动判定。
// options.manualOverrides 为手动清单（skuId → { modeId, coefficients }）。
// options.baseIndex 为「近 N 个月」基准月（最近一个完整自然月）在月桶数组里的下标。
export function createEvaluator(config, options = {}) {
  const normalized = normalizeConfig(config)
  const weights = getSalesWeights(normalized)
  const baseIndex = Number.isFinite(options.baseIndex) ? options.baseIndex : null
  const manualModesById = new Map(getManualModes(normalized).map((mode) => [mode.id, mode]))
  const autoModes = getAutoModes(normalized)
  const overrides = toOverrideMap(options.manualOverrides)
  // 专属品阈值：累计客户数 ≤ N（默认 1，可在配置页调整）。
  const exclusiveLimit = Math.max(Number(normalized.exclusiveCustomerLimit) || 1, 1)
  // 专属品默认按「手动模式 → 订单货模式」处理：不计预警、不评分，需安排填多少就下多少。
  // 不写手动清单（manualSkus.json），只做口径上的虚拟归属 —— 客户数一变就自动恢复。
  const orderMode = [...manualModesById.values()].find((mode) => mode.behavior === 'order') ?? null

  function isExclusiveByCustomer(item) {
    const customers = Number(item?.activeCustomers)
    // 0 个客户不算专属品（那是尾货 / 滞销的范畴），保持历史口径。
    return Number.isFinite(customers) && customers >= 1 && customers <= exclusiveLimit
  }

  function evaluate(item) {
    const skuId = String(item?.skuId ?? '').trim()
    const override = skuId ? overrides.get(skuId) : null
    const rawMonthlyAvg = Number(item?.monthlyAvgCount)
    const monthlyAvg = Number.isFinite(rawMonthlyAvg) ? rawMonthlyAvg : 0
    const mode = matchMode(autoModes, monthlyAvg)
    // 数据层面够不够「专属品」：与人工选择无关，弹窗据此决定默认落在手动还是自动。
    const eligible = Boolean(mode?.splitByCustomer) && isExclusiveByCustomer(item)
    // 人工显式选了自动（哨兵条目）：专属品也按普通逻辑备货，不落到订单货。
    const forceAuto = override?.modeId === AUTO_OVERRIDE_MODE_ID

    // 人工手动清单优先：命中即短路。
    if (override?.modeId && !forceAuto) {
      const manualMode = manualModesById.get(override.modeId)
      if (manualMode) {
        return {
          ...evaluateManual(item, manualMode, override, weights, baseIndex),
          exclusiveEligible: eligible,
        }
      }
    }

    if (!mode) return createResult({ exclusiveEligible: false })

    // 专属品 = 默认替用户选了「手动策略 → 订单货模式」，与人工指定订单货完全同一条路：
    // 不取系数、不参与预警与评分。没写进手动清单，所以客户数一变就自动恢复；
    // 人工在弹窗里切到「自动」会落一条哨兵，这里就不再兜底。
    if (eligible && !forceAuto && orderMode) {
      return {
        ...evaluateManual(item, orderMode, { modeId: orderMode.id }, weights, baseIndex),
        modeLabel: CUSTOMER_EXCLUSIVE,
        autoModeKey: mode.key,
        exclusive: true,
        exclusiveEligible: true,
      }
    }

    // 走正常自动模式：流通品系数 + 预警 + 评分（显式选了自动的专属品也走这条）。
    const monthlySales = weightedMonthlySales(item?.monthSales, baseIndex, weights)
    const category = String(item?.category ?? '').trim()
    const participates = Boolean(mode.participates)
    const coefficients = participates ? mode.coefficients?.[CUSTOMER_FLOW]?.[category] ?? null : null
    return createResult({
      modeKey: mode.key,
      modeName: mode.name,
      modeLabel: mode.name,
      modeKind: modeTypeOf(mode),
      modeHealthScoring: mode.metric === 'stock' ? mode.healthScoring ?? null : null,
      metric: participates ? mode.metric : 'none',
      participates,
      coefficients,
      monthlySales,
      dailySales: Number.isFinite(monthlySales) ? monthlySales / DAYS_PER_MONTH : null,
      exclusiveEligible: eligible,
      excluded: !participates,
      strategy: 'auto',
      modeId: mode.key,
    })
  }

  return { evaluate, modes: autoModes, config: normalized, baseIndex }
}

// 计算时取值用：先抄一份再评估，绝不写回 store 里的原始行。
// 模式与系数只在渲染时现算，配置一改所有视图立刻一致。
export function evaluateItem(item, evaluator) {
  const result = evaluator.evaluate(item)
  return {
    ...item,
    modeKey: result.modeKey,
    modeName: result.modeName,
    modeLabel: result.modeLabel,
    autoModeKey: result.autoModeKey,
    modeKind: result.modeKind,
    modeHealthScoring: result.modeHealthScoring,
    modeMetric: result.metric,
    modeParticipates: result.participates,
    stockingCoefficients: result.coefficients,
    monthlySales: result.monthlySales,
    dailySales: result.dailySales,
    exclusive: result.exclusive,
    exclusiveEligible: result.exclusiveEligible,
    excluded: result.excluded,
    strategy: result.strategy,
    modeId: result.modeId,
    manualBehavior: result.manualBehavior,
    manualCoefficients: result.manualCoefficients,
  }
}

// 配置预览/校验用：用当前数据实跑一遍，给出每个模式的命中数。
export function summarizeEvaluation(items, config, options = {}) {
  const evaluator = createEvaluator(config, options)
  const counts = new Map()
  const flowCounts = new Map()
  const exclusiveCounts = new Map()

  for (const item of items) {
    const result = evaluator.evaluate(item)
    counts.set(result.modeKey, (counts.get(result.modeKey) ?? 0) + 1)
    if (result.exclusive) {
      // 专属品实际挂在「订单货模式」，但它本来命中的自动模式仍要计数，
      // 否则设置页「命中 N 个（专属品 M）」会凭空少一批。
      const autoKey = result.autoModeKey || result.modeKey
      if (autoKey !== result.modeKey) counts.set(autoKey, (counts.get(autoKey) ?? 0) + 1)
      exclusiveCounts.set(autoKey, (exclusiveCounts.get(autoKey) ?? 0) + 1)
      continue
    }
    flowCounts.set(result.modeKey, (flowCounts.get(result.modeKey) ?? 0) + 1)
  }

  return { counts, flowCounts, exclusiveCounts, total: items.length }
}

// 基准月下标：最近一个完整自然月。数据截止日是月末 → 当月，否则上一个月；
// 该月不在月桶里时退回「不晚于它的最近一个桶」。没有数据截止日时用最后一个桶。
export function resolveBaseMonthIndex(monthKeys, dataDate) {
  if (!Array.isArray(monthKeys) || monthKeys.length === 0) return -1
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dataDate ?? ''))
  if (!matched) return monthKeys.length - 1

  const year = Number(matched[1])
  const month = Number(matched[2])
  const day = Number(matched[3])
  const lastDay = new Date(year, month, 0).getDate()
  let key = `${year}-${String(month).padStart(2, '0')}`
  if (day !== lastDay) {
    const previous = new Date(year, month - 2, 1)
    key = `${previous.getFullYear()}-${String(previous.getMonth() + 1).padStart(2, '0')}`
  }

  for (let index = monthKeys.length - 1; index >= 0; index -= 1) {
    if (String(monthKeys[index]) <= key) return index
  }
  return 0
}
