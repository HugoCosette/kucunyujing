import { createEvaluator, evaluateItem } from '../stocking/engine.js'
import { normalizeSpuGrades, resolveSpuGrade } from '../stocking/spuGrades.js'
import { getAutoModes } from '../stocking/validate.js'
import {
  calculateInventoryRow,
  composeProductColorSkuId,
  getSuggestedPlanned,
} from '../utils/inventory.js'
import { evaluateRowHealth } from '../utils/skuHealth.js'
import { orderSummaryOf } from '../purchase/resolve.js'
import { businessTodayKey } from '../utils/businessClock.js'
import {
  PREVIEW_AREA_PLAN,
  PREVIEW_END_DATE,
  PREVIEW_ROLL_KG_RULES,
  PREVIEW_ROLLS_PER_SLOT,
  PREVIEW_SIMULATION,
  PREVIEW_START_DATE,
  PREVIEW_TOTAL_CAPACITY,
  PREVIEW_OVER_LINE,
  PREVIEW_WARN_LINE,
  PREVIEW_WAREHOUSES,
} from '../slotBoard/config.js'
import {
  generateSimulatedFlows,
  simulateSlotBoardRows,
} from '../slotBoard/simulation.js'
import {
  buildLedgerOutboundFlows,
  buildReturnInboundFlows,
  buildReturnRecordsBySku,
  buildStockRollMap,
  mergeFlowMaps,
} from '../slotBoard/realData.js'

// 库位看板数据入口。
// 当前版本：现有工作区的 SKU / 在仓 / 在途 / 分级 / 预警 / 评分作为底；
// 有真实库存条数、销售明细湖和回货表时，分别替换条数、出库和流入；
// 区域分配、坑位折算和货架仍模拟，回货记录来自回货表，不代表当前在库批次。
// 后续接入真实库位规划、库位库存明细或 API 时，只替换这份数据入口。

function normalizeDay(value) {
  const text = String(value ?? '').trim()
  const matched = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(text)
  if (!matched) return ''
  return `${matched[1]}-${String(matched[2]).padStart(2, '0')}-${String(matched[3]).padStart(2, '0')}`
}

function isHidden(item, hiddenProductKeys, hiddenSkuKeys) {
  const product = String(item?.product ?? '')
  if (product && hiddenProductKeys?.has(product)) return true
  const skuId = String(item?.skuId ?? '').trim()
  return Boolean(skuId) && Boolean(hiddenSkuKeys?.has(skuId))
}

function scoreDisplayOf(health) {
  if (!health) {
    return { scoreText: '—', scoreTone: 'unavailable', scoreLabel: '' }
  }
  if (!health.participates) {
    return {
      scoreText: '不参与',
      scoreTone: 'unavailable',
      scoreLabel: health.toneLabel || '不参与备货计算',
    }
  }
  if (health.mode === 'bulk') {
    return {
      scoreText: '—',
      scoreTone: 'unavailable',
      scoreLabel: health.toneLabel || '按量模式只做 2 项判定',
    }
  }
  return {
    scoreText: health.totalText ?? '--',
    scoreTone: health.tone || 'unavailable',
    scoreLabel: health.toneLabel || '',
  }
}

export function buildSlotBoardData({
  items = [],
  salesSheet = null,
  orderIndex = new Map(),
  inTransitIndex = new Map(),
  config = {},
  manualOverrides = new Map(),
  hiddenProductKeys = new Set(),
  hiddenSkuKeys = new Set(),
  sourceDataDate = '',
  businessDate = '',
  sources = null,
} = {}) {
  const sourceItems = Array.isArray(items) ? items : []
  const visibleItems = sourceItems.filter(
    (item) => !isHidden(item, hiddenProductKeys, hiddenSkuKeys),
  )
  const baseIndex =
    Number.isFinite(salesSheet?.baseIndex) && salesSheet.baseIndex >= 0
      ? salesSheet.baseIndex
      : null
  const evaluator = createEvaluator(config || {}, {
    manualOverrides,
    baseIndex,
  })
  const spuGrades = normalizeSpuGrades(config?.spuGrades)
  const bulkHealthScoring =
    getAutoModes(config || {}).find((mode) => mode.key === 'bulk')?.healthScoring ?? null
  const salesBySku = salesSheet?.bySku
  const monthKeys = Array.isArray(salesSheet?.monthKeys) ? salesSheet.monthKeys : []
  const atKey = businessTodayKey()
  const normalizedSourceDate = normalizeDay(sourceDataDate)
  const rangeEnd =
    normalizedSourceDate && normalizedSourceDate >= PREVIEW_START_DATE
      ? normalizedSourceDate
      : PREVIEW_END_DATE

  const baseRows = []
  let skippedRows = 0
  let negativeStockRows = 0

  for (const item of visibleItems) {
    const product = String(item?.product ?? '').trim()
    const color = String(item?.color ?? '').trim()
    if (!product || !color) {
      skippedRows += 1
      continue
    }
    const skuId = String(
      item?.skuId || composeProductColorSkuId(product, color),
    ).trim()
    const evaluated = evaluateItem({ ...item, skuId, product, color }, evaluator)
    const orders = orderSummaryOf(orderIndex, skuId)
    const inTransit = inTransitIndex instanceof Map ? inTransitIndex.get(skuId) : null
    const calculated = calculateInventoryRow({
      ...evaluated,
      ordered: orders.ordered,
      received: orders.received,
      ...(inTransit || {}),
    })
    if (!Number.isFinite(calculated.warehouseKg)) {
      skippedRows += 1
      continue
    }

    const rawStockKg = Number(calculated.warehouseKg) || 0
    if (rawStockKg < 0) negativeStockRows += 1
    const stockKg = Math.max(0, rawStockKg)
    const transitKg = Math.max(0, Number(calculated.inTransitKg) || 0)
    const salesEntry = salesBySku?.get(skuId) ?? null
    const health = evaluateRowHealth({
      row: calculated,
      salesEntry,
      config: config?.scoring,
      bulkHealthScoring,
      monthKeys,
      atKey,
    })
    const score = scoreDisplayOf(health)
    const shortage = Number.isFinite(calculated.shortage)
      ? Number(calculated.shortage)
      : 0
    const shortageRate = Number.isFinite(calculated.shortageRate)
      ? Number(calculated.shortageRate)
      : 0

    baseRows.push({
      skuId,
      product,
      color,
      category: String(item?.category ?? '').trim(),
      treeCategory: String(item?.treeCategory ?? '').trim(),
      modeKey: evaluated.modeKey || '',
      modeLabel: evaluated.modeLabel || (evaluated.excluded ? '不参与' : ''),
      stockKg,
      rawStockKg,
      transitKg,
      kgFactor: Number(item?.kgFactor) || 0,
      negativeStock: rawStockKg < 0,
      monthlyAvgCount: Number.isFinite(evaluated.monthlyAvgCount)
        ? evaluated.monthlyAvgCount
        : null,
      normalStock: Number.isFinite(calculated.normalStock)
        ? Number(calculated.normalStock)
        : null,
      shortage,
      gapKg: Math.max(0, shortage),
      gapRate: shortageRate > 0 ? shortageRate / 100 : 0,
      plannedKg: Number.isFinite(calculated.planned) ? Number(calculated.planned) : 0,
      suggestedPlannedKg: getSuggestedPlanned(calculated),
      urgencyText: calculated.urgencyText || '',
      urgencyTone: calculated.urgencyTone || '',
      scoreText: score.scoreText,
      scoreTone: score.scoreTone,
      scoreLabel: score.scoreLabel,
      healthMode: health?.mode || '',
      participates: Boolean(health?.participates),
      strategyAvailable: Boolean(calculated.strategyAvailable),
    })
  }

  // SPU 分级：保持与主面板同一规则，按品名汇总该品名可见 SKU 的月均条数合计。
  const monthlyTotals = new Map()
  for (const row of baseRows) {
    if (Number.isFinite(row.monthlyAvgCount)) {
      monthlyTotals.set(
        row.product,
        (monthlyTotals.get(row.product) ?? 0) + row.monthlyAvgCount,
      )
    } else if (!monthlyTotals.has(row.product)) {
      monthlyTotals.set(row.product, null)
    }
  }
  for (const row of baseRows) {
    const total = monthlyTotals.get(row.product)
    const grade = Number.isFinite(total) ? resolveSpuGrade(total, spuGrades) : null
    row.gradeKey = grade?.key ?? 'ungraded'
    row.gradeLabel = grade?.label ?? '未分级'
  }

  const stockRollSource = sources?.stockRolls ?? { rows: [], source: 'none' }
  const stockRollResult = buildStockRollMap(
    stockRollSource.rows ?? [],
    baseRows.map((row) => row.skuId),
  )
  const rows = simulateSlotBoardRows(baseRows, {
    areaPlan: PREVIEW_AREA_PLAN,
    totalCapacity: PREVIEW_TOTAL_CAPACITY,
    stockRollsBySku: stockRollResult.bySku,
    autoRollsPerSlot: true,
  })
  const resolvedRollsPerSlot =
    Number(rows[0]?.rollsPerSlot) || PREVIEW_ROLLS_PER_SLOT
  const positiveStockRows = rows.filter((row) => Number(row.stockKg) > 0)
  const matchedPositiveStockRows = positiveStockRows.filter((row) =>
    stockRollResult.bySku.has(row.skuId),
  ).length
  let stockRollCapability = 'simulated'
  if (stockRollResult.stats.matchedRows > 0 && stockRollSource.source !== 'none') {
    stockRollCapability =
      positiveStockRows.length === 0 || matchedPositiveStockRows === positiveStockRows.length
        ? stockRollSource.source === 'snapshot'
          ? 'imported'
          : 'reference'
        : 'mixed'
  }

  const ledgerOutboundAvailable =
    sources?.outbound?.source === 'ledger' && sources?.outbound?.available !== false
  const returnSourceRows = Array.isArray(sources?.returns?.rows) ? sources.returns.rows : []
  const returnInboundResult = returnSourceRows.length
    ? buildReturnInboundFlows(returnSourceRows, rows, {
        dateFrom: PREVIEW_START_DATE,
        dateTo: rangeEnd,
      })
    : null
  const inboundFlowReal = Boolean(
    returnInboundResult && returnInboundResult.stats.matchedRows > 0,
  )
  const returnRecordResult = returnSourceRows.length
    ? buildReturnRecordsBySku(returnSourceRows, rows)
    : null
  const returnRecordsAvailable = Boolean(
    returnRecordResult && returnRecordResult.stats.matchedRows > 0,
  )
  const returnsBySku = returnRecordResult?.bySku ?? new Map()

  const simulatedFlows = generateSimulatedFlows(rows, {
    startDate: PREVIEW_START_DATE,
    endDate: rangeEnd,
    includeInbound: !inboundFlowReal,
    includeOutbound: !ledgerOutboundAvailable,
  })
  let flowsBySku = simulatedFlows
  let inboundStats = returnInboundResult?.stats ?? null
  if (inboundFlowReal) {
    flowsBySku = mergeFlowMaps(flowsBySku, returnInboundResult.flowsBySku)
  }
  let outboundStats = null
  if (ledgerOutboundAvailable) {
    const outboundResult = buildLedgerOutboundFlows(sources.outbound.rows, rows, {
      dateFrom: PREVIEW_START_DATE,
      dateTo: rangeEnd,
    })
    flowsBySku = mergeFlowMaps(flowsBySku, outboundResult.flowsBySku)
    outboundStats = outboundResult.stats
  }
  const rowsBySku = new Map(rows.map((row) => [row.skuId, row]))

  return {
    meta: {
      dataDate: rangeEnd,
      sourceDataDate: String(sourceDataDate ?? ''),
      businessDate: String(businessDate ?? ''),
      rangeStart: PREVIEW_START_DATE,
      rangeEnd,
      thresholds: {
        warn: PREVIEW_WARN_LINE,
        over: PREVIEW_OVER_LINE,
      },
      simulation: { ...PREVIEW_SIMULATION },
      simulated: true,
      sourceItemCount: sourceItems.length,
      visibleRowCount: rows.length,
      skippedRows,
      negativeStockRows,
      stockRollSource: stockRollCapability,
      stockRollOrigin: stockRollSource.source || 'none',
      stockRollStats: {
        ...stockRollResult.stats,
        positiveStockSkus: positiveStockRows.length,
        matchedPositiveStockSkus: matchedPositiveStockRows,
      },
      inboundFlowSource: inboundFlowReal ? 'return-ledger' : 'simulated',
      inboundStats,
      inboundRange: sources?.returns?.available
        ? { from: sources.returns.from || '', to: sources.returns.to || '' }
        : null,
      returnRecordSource: returnRecordsAvailable ? 'return-ledger' : 'none',
      returnStats: returnRecordResult?.stats ?? null,
      outboundFlowSource: ledgerOutboundAvailable ? 'ledger' : 'simulated',
      outboundStats,
    },
    capabilities: {
      areaPlan: 'configured',
      stockLocations: 'simulated',
      stockRolls: stockRollCapability,
      inboundFlows: inboundFlowReal ? 'return-ledger' : 'simulated',
      outboundFlows: ledgerOutboundAvailable ? 'ledger' : 'simulated',
      returnRecords: returnRecordsAvailable ? 'return-ledger' : 'none',
      batchDetail: Boolean(PREVIEW_SIMULATION.batchDetail),
    },
    warehouses: PREVIEW_WAREHOUSES,
    areaPlan: PREVIEW_AREA_PLAN,
    totalCapacity: PREVIEW_TOTAL_CAPACITY,
    rollsPerSlot: resolvedRollsPerSlot,
    rollKgRules: PREVIEW_ROLL_KG_RULES,
    gradeTiers: spuGrades.tiers.map(({ key, label }) => ({ key, label })),
    rows,
    rowsBySku,
    returnsBySku,
    flowsBySku,
  }
}
