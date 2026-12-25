import {
  PREVIEW_END_DATE,
  PREVIEW_OVER_LINE,
  PREVIEW_ROLLS_PER_SLOT,
  PREVIEW_TOTAL_CAPACITY,
  PREVIEW_WARN_LINE,
} from './config.js'
import { simulateBatches } from './simulation.js'

// 库位看板纯计算：范围筛选、条数折算、区域汇总、日期流量聚合、结存分组。
// 页面组件和 Pinia store 只消费这里的结果，不再自行写一遍公式。

const textCollator = new Intl.Collator('zh-CN', {
  numeric: true,
  sensitivity: 'base',
})

export function statusFor(utilization) {
  const value = Number(utilization) || 0
  if (value > PREVIEW_OVER_LINE) return { key: 'over', label: '超仓' }
  if (value >= PREVIEW_WARN_LINE) return { key: 'tight', label: '紧张' }
  return { key: 'ok', label: '正常' }
}

// 预警沿用现有系统；备货明细的「仅缺货预警」筛选按需补货预警（紧急 / 常规）。
export function isReplenishWarning(row) {
  return row?.urgencyTone === 'red' || row?.urgencyTone === 'yellow'
}

function warningRank(row) {
  if (row?.urgencyTone === 'red') return 2
  if (row?.urgencyTone === 'yellow') return 1
  return 0
}

function withinRange(date, from, to) {
  if (!date) return false
  if (from && date < from) return false
  if (to && date > to) return false
  return true
}

export function flowMetricsForRow(
  row,
  flowsBySku,
  dateFrom,
  dateTo,
  { rollsPerSlot = PREVIEW_ROLLS_PER_SLOT } = {},
) {
  const events = flowsBySku?.get(row.skuId) ?? []
  let inflowKg = 0
  let outflowKg = 0
  for (const event of events) {
    if (!withinRange(event.date, dateFrom, dateTo)) continue
    if (event.direction === 'in') inflowKg += Number(event.qtyKg) || 0
    else if (event.direction === 'out') outflowKg += Number(event.qtyKg) || 0
  }
  const unitKg = Number(row.unitKg) > 0 ? Number(row.unitKg) : 100
  const divisor = Number(rollsPerSlot) > 0 ? Number(rollsPerSlot) : 1
  const inflowRolls = Math.floor(inflowKg / unitKg)
  const outflowRolls = Math.floor(outflowKg / unitKg)
  return {
    inflowKg,
    outflowKg,
    netKg: inflowKg - outflowKg,
    inflowRolls,
    outflowRolls,
    inflowSlots: Number((inflowRolls / divisor).toFixed(4)),
    outflowSlots: Number((outflowRolls / divisor).toFixed(4)),
  }
}

export function applyPeriodFlows(
  rows,
  flowsBySku,
  dateFrom,
  dateTo,
  options = {},
) {
  return (rows ?? []).map((row) => ({
    ...row,
    ...flowMetricsForRow(row, flowsBySku, dateFrom, dateTo, options),
  }))
}

export function summarizeRows(rows, totalCapacity = PREVIEW_TOTAL_CAPACITY) {
  const summary = {
    count: 0,
    warningCount: 0,
    stockKg: 0,
    inRolls: 0,
    usedSlots: 0,
    transitKg: 0,
    trRolls: 0,
    needSlots: 0,
    totalStockKg: 0,
    totalRolls: 0,
    totalSlots: 0,
    inflowKg: 0,
    outflowKg: 0,
    netKg: 0,
    inflowRolls: 0,
    outflowRolls: 0,
    inflowSlots: 0,
    outflowSlots: 0,
    deltaRolls: 0,
    deltaSlots: 0,
    remaining: 0,
    remainingRate: 0,
    utilization: 0,
    status: statusFor(0),
  }
  for (const row of rows ?? []) {
    summary.count += 1
    if (isReplenishWarning(row)) summary.warningCount += 1
    summary.stockKg += Number(row.stockKg) || 0
    summary.inRolls += Number(row.inRolls) || 0
    summary.usedSlots += Number(row.usedSlots) || 0
    summary.transitKg += Number(row.transitKg) || 0
    summary.trRolls += Number(row.trRolls) || 0
    summary.needSlots += Number(row.needSlots) || 0
    summary.inflowKg += Number(row.inflowKg) || 0
    summary.outflowKg += Number(row.outflowKg) || 0
    summary.inflowRolls += Number(row.inflowRolls) || 0
    summary.outflowRolls += Number(row.outflowRolls) || 0
    summary.inflowSlots += Number(row.inflowSlots) || 0
    summary.outflowSlots += Number(row.outflowSlots) || 0
  }
  summary.totalStockKg = summary.stockKg + summary.transitKg
  summary.totalRolls = summary.inRolls + summary.trRolls
  summary.totalSlots = summary.usedSlots + summary.needSlots
  summary.netKg = summary.inflowKg - summary.outflowKg
  summary.deltaRolls = summary.inflowRolls - summary.outflowRolls
  summary.deltaSlots = summary.inflowSlots - summary.outflowSlots
  const capacity = Number(totalCapacity) > 0 ? Number(totalCapacity) : 0
  summary.remaining = capacity - summary.totalSlots
  summary.utilization = capacity > 0 ? summary.totalSlots / capacity : 0
  summary.remainingRate = capacity > 0 ? summary.remaining / capacity : 0
  summary.status = statusFor(summary.utilization)
  return summary
}

export function computeGradeTabs(rows, gradeTiers = [], warehouse = '') {
  const scoped = warehouse
    ? (rows ?? []).filter((row) => row.warehouseId === warehouse)
    : (rows ?? [])
  const productsByGrade = new Map()
  const products = new Set()
  let index = 0
  for (const row of scoped) {
    const identity = row.product || row.skuId || `#${index}`
    index += 1
    products.add(identity)
    const key = row.gradeKey || 'ungraded'
    if (!productsByGrade.has(key)) productsByGrade.set(key, new Set())
    productsByGrade.get(key).add(identity)
  }
  const total = products.size
  const withShare = (tab) => ({
    ...tab,
    share: total > 0 ? tab.count / total : 0,
  })
  const tabs = [withShare({ key: 'ALL', label: '总览', count: total })]
  for (const tier of gradeTiers ?? []) {
    tabs.push(
      withShare({
        key: tier.key,
        label: tier.label,
        count: productsByGrade.get(tier.key)?.size || 0,
      }),
    )
  }
  if ((productsByGrade.get('ungraded')?.size || 0) > 0) {
    tabs.push(
      withShare({
        key: 'ungraded',
        label: '未分级',
        count: productsByGrade.get('ungraded').size,
      }),
    )
  }
  return tabs
}

export function selectScopeRows(rows, { grade = 'ALL', warehouse = '' } = {}) {
  return (rows ?? []).filter((row) => {
    if (warehouse && row.warehouseId !== warehouse) return false
    if (grade !== 'ALL' && (row.gradeKey || 'ungraded') !== grade) return false
    return true
  })
}

export function computeAreaStats(
  rows,
  areaPlan,
  totalCapacity = PREVIEW_TOTAL_CAPACITY,
) {
  const rowsByArea = new Map()
  for (const row of rows ?? []) {
    if (!rowsByArea.has(row.areaCode)) rowsByArea.set(row.areaCode, [])
    rowsByArea.get(row.areaCode).push(row)
  }
  return (areaPlan ?? []).map((area) => {
    const areaRows = rowsByArea.get(area.areaCode) ?? []
    const summary = summarizeRows(areaRows, totalCapacity)
    const capacity = Number(area.capacitySlots) || 0
    const utilization = capacity > 0 ? summary.totalSlots / capacity : 0
    const remaining = capacity - summary.totalSlots
    return {
      ...area,
      rows: areaRows,
      rowCount: areaRows.length,
      stockKg: summary.stockKg,
      inRolls: summary.inRolls,
      usedSlots: summary.usedSlots,
      transitKg: summary.transitKg,
      trRolls: summary.trRolls,
      needSlots: summary.needSlots,
      totalStockKg: summary.totalStockKg,
      totalRolls: summary.totalRolls,
      totalSlots: summary.totalSlots,
      remaining,
      remainingRate: capacity > 0 ? remaining / capacity : 0,
      utilization,
      status: statusFor(utilization),
      warningCount: summary.warningCount,
      inflowKg: summary.inflowKg,
      outflowKg: summary.outflowKg,
      netKg: summary.netKg,
    }
  })
}

// 分仓汇总：把同一分仓下的区域合并成与区域同形的汇总对象，复用区域抽屉。
// 利用率按 总占坑 ÷ 总容量 重算，不能拿各区域利用率取平均。
export function aggregateSubWarehouseStats(areaStats) {
  const groups = new Map()
  for (const area of areaStats ?? []) {
    const key = String(area.subWarehouseId || area.subWarehouseName || '其他分仓')
    if (!groups.has(key)) {
      groups.set(key, {
        subWarehouseKey: key,
        subWarehouseId: area.subWarehouseId || '',
        subWarehouseName: area.subWarehouseName || '其他分仓',
        warehouseName: area.warehouseName || '',
        areas: [],
      })
    }
    groups.get(key).areas.push(area)
  }
  return [...groups.values()].map((group) => {
    const areas = group.areas
    const rows = areas.flatMap((area) => area.rows ?? [])
    const capacitySlots = areas.reduce(
      (sum, area) => sum + (Number(area.capacitySlots) || 0),
      0,
    )
    const summary = summarizeRows(rows, capacitySlots)
    const areaCodes = areas.map((area) => area.areaCode).filter(Boolean)
    return {
      ...group,
      areaKey: `sub-${group.subWarehouseKey}`,
      areaCode: `sub-${group.subWarehouseKey}`,
      areaCodes,
      areaCount: areas.length,
      rows,
      rowCount: rows.length,
      capacitySlots,
      stockKg: summary.stockKg,
      inRolls: summary.inRolls,
      usedSlots: summary.usedSlots,
      transitKg: summary.transitKg,
      trRolls: summary.trRolls,
      needSlots: summary.needSlots,
      totalStockKg: summary.totalStockKg,
      totalRolls: summary.totalRolls,
      totalSlots: summary.totalSlots,
      remaining: summary.remaining,
      remainingRate: summary.remainingRate,
      utilization: summary.utilization,
      status: summary.status,
      warningCount: summary.warningCount,
      inflowKg: summary.inflowKg,
      outflowKg: summary.outflowKg,
      netKg: summary.netKg,
    }
  })
}

function rowSearchText(row) {
  // 结存搜索按品名 / 颜色 / 库位（区域、分仓、仓库）匹配。
  return [row.product, row.color, row.areaCode, row.floorName, row.warehouseName]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

export function filterDetailRows(
  rows,
  { search = '', area = '', warn = '' } = {},
) {
  const query = String(search ?? '').trim().toLowerCase()
  const filtered = (rows ?? []).filter((row) => {
    if (area && row.areaCode !== area) return false
    if (warn === 'warn' && !isReplenishWarning(row)) return false
    // 与原型一致：搜索只按品名 / 颜色匹配，不扩大到库位、分级、品类等字段。
    if (query && !`${row.product ?? ''} ${row.color ?? ''}`.toLowerCase().includes(query)) {
      return false
    }
    return true
  })
  return filtered.sort((first, second) => {
    const warnDiff = warningRank(second) - warningRank(first)
    if (warnDiff !== 0) return warnDiff
    const stockDiff = (Number(second.stockKg) || 0) - (Number(first.stockKg) || 0)
    if (stockDiff !== 0) return stockDiff
    return (
      textCollator.compare(first.product, second.product) ||
      textCollator.compare(first.color, second.color) ||
      String(first.skuId).localeCompare(String(second.skuId))
    )
  })
}

/**
 * 主备货明细按 SPU（品名）聚合：同一品名的全部颜色合并成一行。
 * 行内保留 colorRows，供「品名明细 → 颜色维度 → 颜色批次」下钻使用。
 */
export function groupSpuRows(
  rows,
  { totalCapacity = PREVIEW_TOTAL_CAPACITY, areaRemainingByCode = null } = {},
) {
  const groups = new Map()
  for (const row of rows ?? []) {
    const product = String(row.product ?? '').trim() || '—'
    let group = groups.get(product)
    if (!group) {
      group = { product, colorRows: [], colors: [], areaCodes: [], modeLabels: [] }
      groups.set(product, group)
    }
    group.colorRows.push(row)
    if (row.color && !group.colors.includes(row.color)) group.colors.push(row.color)
    if (row.areaCode && !group.areaCodes.includes(row.areaCode)) {
      group.areaCodes.push(row.areaCode)
    }
    if (row.modeLabel && !group.modeLabels.includes(row.modeLabel)) {
      group.modeLabels.push(row.modeLabel)
    }
  }

  return [...groups.values()].map((group) => {
    const colorRows = group.colorRows
    const summary = summarizeRows(colorRows, totalCapacity)
    let gapKg = 0
    let normalKg = 0
    let warningRankValue = 0
    for (const row of colorRows) {
      gapKg += Number(row.gapKg) || 0
      const normal = Number(row.normalStock)
      if (Number.isFinite(normal) && normal > 0) normalKg += normal
      warningRankValue = Math.max(warningRankValue, warningRank(row))
    }
    const first = colorRows[0] ?? {}
    const areas = group.areaCodes
    const areaRemaining = areas.reduce((sum, code) => {
      const value = Number(areaRemainingByCode?.get?.(code))
      return sum + (Number.isFinite(value) ? value : 0)
    }, 0)
    const areaDisplay = !areas.length
      ? '—'
      : areas.length === 1
        ? areas[0]
        : `${areas.length} 个区`
    return {
      isSpu: true,
      product: group.product,
      colorRows,
      colorCount: colorRows.length,
      colors: group.colors,
      gradeKey: first.gradeKey || 'ungraded',
      gradeLabel: first.gradeLabel || '未分级',
      modeLabels: group.modeLabels,
      modeLabel: group.modeLabels.join(' / '),
      areaCodes: areas,
      areaDisplay,
      areaRemaining: areas.length ? areaRemaining : 0,
      stockKg: summary.stockKg,
      inRolls: summary.inRolls,
      usedSlots: summary.usedSlots,
      transitKg: summary.transitKg,
      trRolls: summary.trRolls,
      needSlots: summary.needSlots,
      inflowKg: summary.inflowKg,
      outflowKg: summary.outflowKg,
      inflowRolls: summary.inflowRolls,
      outflowRolls: summary.outflowRolls,
      inflowSlots: summary.inflowSlots,
      outflowSlots: summary.outflowSlots,
      netKg: summary.netKg,
      deltaRolls: summary.deltaRolls,
      deltaSlots: summary.deltaSlots,
      gapKg,
      normalKg,
      gapRate: normalKg > 0 ? gapKg / normalKg : 0,
      warningCount: summary.warningCount,
      warningRank: warningRankValue,
      negativeStock: colorRows.some((row) => row.negativeStock),
      stockRollsAnomaly: colorRows.some((row) => row.stockRollsAnomaly),
    }
  })
}

export function filterSpuRows(
  rows,
  { search = '', area = '', warn = '' } = {},
) {
  const query = String(search ?? '').trim().toLowerCase()
  const filtered = (rows ?? []).filter((row) => {
    if (area && !(row.areaCodes ?? []).includes(area)) return false
    if (warn === 'warn' && !(row.warningCount > 0)) return false
    if (query) {
      const haystack = `${row.product ?? ''} ${(row.colors ?? []).join(' ')}`.toLowerCase()
      if (!haystack.includes(query)) return false
    }
    return true
  })
  return filtered.sort((first, second) => {
    const warnDiff = (second.warningRank || 0) - (first.warningRank || 0)
    if (warnDiff !== 0) return warnDiff
    const stockDiff = (Number(second.stockKg) || 0) - (Number(first.stockKg) || 0)
    if (stockDiff !== 0) return stockDiff
    return textCollator.compare(first.product, second.product)
  })
}

export function collectBalanceOptions(rows) {
  const names = new Set()
  const colors = new Set()
  for (const row of rows ?? []) {
    if (row.product) names.add(row.product)
    if (row.color) colors.add(row.color)
  }
  return {
    names: [...names].sort(textCollator.compare),
    colors: [...colors].sort(textCollator.compare),
  }
}

/**
 * 库存结存（全仓台账口径）的筛选、分组和批次展开。
 * 不读取库位总览的分级 / 库存仓 / 流量日期，只使用传入的平衡视图筛选。
 * `batch` 模式有回货表时展开真实历史回货记录；没有时才退回模拟批次。
 */
export function buildBalanceView(allRows, filters = {}, options = {}) {
  const sourceRows = Array.isArray(allRows) ? allRows : []
  const requestedMode = ['detail', 'name', 'batch'].includes(filters.mode)
    ? filters.mode
    : 'detail'
  const mode =
    requestedMode === 'batch' && options.batchDetail === false ? 'detail' : requestedMode
  const warehouse = String(filters.warehouse ?? '')
  const name = String(filters.name ?? '')
  const color = String(filters.color ?? '').trim().toLowerCase()
  const query = String(filters.search ?? '').trim().toLowerCase()

  const baseRows = sourceRows.filter((row) => {
    if (warehouse && row.warehouseId !== warehouse) return false
    if (name && String(row.product ?? '').trim() !== name) return false
    if (color && !String(row.color ?? '').toLowerCase().includes(color)) return false
    return true
  })

  if (mode === 'batch') {
    const returnRecordsAvailable = Boolean(options.returnRecordsAvailable)
    let batchRows = []
    if (returnRecordsAvailable) {
      const recordsBySku =
        options.returnsBySku instanceof Map ? options.returnsBySku : new Map()
      for (const row of baseRows) {
        for (const record of recordsBySku.get(row.skuId) ?? []) {
          batchRows.push({
            ...record,
            skuId: row.skuId,
            modeKey: row.gradeKey,
            modeLabel: row.gradeLabel,
            warehouseId: row.warehouseId,
            warehouseName: row.warehouseName,
            areaRemaining: options.areaRemainingByCode?.get(row.areaCode) ?? 0,
          })
        }
      }
    } else {
      for (const row of baseRows) {
        const batches = simulateBatches(row, {
          dataDate: options.dataDate || PREVIEW_END_DATE,
        })
        for (const batch of batches) {
          batchRows.push({
            ...batch,
            skuId: row.skuId,
            modeKey: row.gradeKey,
            modeLabel: row.gradeLabel,
            warehouseId: row.warehouseId,
            warehouseName: row.warehouseName,
            areaRemaining: options.areaRemainingByCode?.get(row.areaCode) ?? 0,
          })
        }
      }
    }
    if (query) {
      batchRows = batchRows.filter((batch) =>
        (returnRecordsAvailable
          ? [
              batch.product,
              batch.color,
              batch.cardNo,
              batch.tankNo,
              batch.factory,
              batch.supplier,
              batch.follower,
              batch.grade,
              batch.note,
              batch.returnDate,
              batch.orderDate,
            ]
          : [
              batch.product,
              batch.color,
              batch.areaCode,
              batch.floorName,
              batch.batchNo,
              batch.status,
              batch.slot,
              batch.warehouseName,
              batch.specPack,
              batch.memo,
            ]
        )
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(query),
      )
    }
    if (returnRecordsAvailable) {
      batchRows.sort(
        (first, second) =>
          String(second.returnDate || '').localeCompare(String(first.returnDate || '')) ||
          textCollator.compare(first.product, second.product) ||
          textCollator.compare(first.color, second.color) ||
          String(first.recordKey || '').localeCompare(String(second.recordKey || '')),
      )
    } else {
      batchRows.sort(
        (first, second) =>
          (Number(second.qtyKg) || 0) - (Number(first.qtyKg) || 0) ||
          textCollator.compare(first.batchNo, second.batchNo),
      )
    }
    const qtyKg = batchRows.reduce((sum, batch) => sum + (Number(batch.qtyKg) || 0), 0)
    const rolls = returnRecordsAvailable
      ? 0
      : batchRows.reduce((sum, batch) => sum + (Number(batch.rolls) || 0), 0)
    return {
      mode,
      source: returnRecordsAvailable ? 'return-ledger' : 'simulation',
      rows: batchRows,
      totalCount: sourceRows.length,
      sourceCount: baseRows.length,
      summary: {
        count: batchRows.length,
        qtyKg,
        rolls,
        stockKg: qtyKg,
        inRolls: rolls,
        usedSlots: 0,
        transitKg: 0,
        trRolls: 0,
        needSlots: 0,
        totalSlots: 0,
        inflowKg: 0,
        outflowKg: 0,
        netKg: 0,
      },
    }
  }

  const visibleRows = query
    ? baseRows.filter((row) => rowSearchText(row).includes(query))
    : baseRows

  if (mode === 'name') {
    const groups = new Map()
    for (const row of visibleRows) {
      if (!groups.has(row.product)) {
        groups.set(row.product, {
          isGroup: true,
          product: row.product,
          colors: new Set(),
          modes: new Set(),
          gradeMap: new Map(),
          warehouses: new Set(),
          areas: new Set(),
          skuCount: 0,
          stockKg: 0,
          inRolls: 0,
          usedSlots: 0,
          transitKg: 0,
          trRolls: 0,
          needSlots: 0,
          gapKg: 0,
        })
      }
      const group = groups.get(row.product)
      group.colors.add(row.color)
      if (row.gradeLabel) group.modes.add(row.gradeLabel)
      if (row.gradeKey) group.gradeMap.set(row.gradeKey, row.gradeLabel || row.gradeKey)
      if (row.warehouseName) group.warehouses.add(row.warehouseName)
      if (row.areaCode) group.areas.add(row.areaCode)
      group.skuCount += 1
      group.stockKg += Number(row.stockKg) || 0
      group.inRolls += Number(row.inRolls) || 0
      group.usedSlots += Number(row.usedSlots) || 0
      group.transitKg += Number(row.transitKg) || 0
      group.trRolls += Number(row.trRolls) || 0
      group.needSlots += Number(row.needSlots) || 0
      group.gapKg += Number(row.gapKg) || 0
    }
    const rows = [...groups.values()]
      .map((group) => ({
        ...group,
        colors: [...group.colors],
        modes: [...group.modes],
        gradeList: [...group.gradeMap.entries()].map(([key, label]) => ({ key, label })),
        warehouses: [...group.warehouses],
        areas: [...group.areas],
      }))
      .sort(
        (first, second) =>
          second.stockKg - first.stockKg ||
          textCollator.compare(first.product, second.product),
      )
    const summary = summarizeRows(visibleRows, options.totalCapacity)
    return {
      mode,
      rows,
      totalCount: sourceRows.length,
      sourceCount: visibleRows.length,
      summary: { ...summary, groupCount: rows.length },
    }
  }

  const areaRemainingByCode = options.areaRemainingByCode
  const rows = visibleRows
    .map((row) => ({
      ...row,
      areaRemaining: areaRemainingByCode?.get(row.areaCode) ?? 0,
    }))
    .sort(
      (first, second) =>
        (Number(second.stockKg) || 0) - (Number(first.stockKg) || 0) ||
        textCollator.compare(first.product, second.product) ||
        textCollator.compare(first.color, second.color),
    )
  return {
    mode,
    rows,
    totalCount: sourceRows.length,
    sourceCount: visibleRows.length,
    summary: summarizeRows(rows, options.totalCapacity),
  }
}
