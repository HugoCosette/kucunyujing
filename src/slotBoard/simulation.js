import {
  PREVIEW_AREA_PLAN,
  PREVIEW_END_DATE,
  PREVIEW_ROLL_KG_RULES,
  PREVIEW_ROLLS_PER_SLOT,
  PREVIEW_SIMULATION,
  PREVIEW_START_DATE,
  PREVIEW_TARGET_UTILIZATION,
  PREVIEW_TOTAL_CAPACITY,
} from './config.js'

// 库位看板首版预览的确定性模拟逻辑。
// 同一 skuId 在任意次刷新中都得到相同的区域、条数、流水和批次；不读取系统时间、不用随机数。

const DAY_MS = 24 * 60 * 60 * 1000

export function hash32(text) {
  let hash = 2166136261
  const value = String(text ?? '')
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

export function addDays(dateKey, offset) {
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey ?? ''))
  if (!matched) return ''
  const date = new Date(
    Date.UTC(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3]) + Number(offset)),
  )
  return [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, '0'),
    String(date.getUTCDate()).padStart(2, '0'),
  ].join('-')
}

export function daysInclusive(start, end) {
  const startMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(start ?? ''))
  const endMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(end ?? ''))
  if (!startMatch || !endMatch) return 0
  const startMs = Date.UTC(
    Number(startMatch[1]),
    Number(startMatch[2]) - 1,
    Number(startMatch[3]),
  )
  const endMs = Date.UTC(Number(endMatch[1]), Number(endMatch[2]) - 1, Number(endMatch[3]))
  return Math.max(0, Math.floor((endMs - startMs) / DAY_MS) + 1)
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function pad3(value) {
  return String(value).padStart(3, '0')
}

function hashHex(value) {
  const primary = hash32(value).toString(16).toUpperCase().padStart(8, '0')
  const secondary = hash32(`${value}|alt`)
    .toString(16)
    .toUpperCase()
    .padStart(8, '0')
    .slice(-2)
  return `${primary}${secondary}`
}

export function unitKgForRow(row) {
  const category = String(row?.treeCategory ?? '')
  for (const rule of PREVIEW_ROLL_KG_RULES) {
    if (!rule.keyword || category.includes(rule.keyword)) return rule.kgPerRoll
  }
  return 100
}

export function assignAreaByCapacity(
  skuId,
  { areaPlan = PREVIEW_AREA_PLAN, totalCapacity = PREVIEW_TOTAL_CAPACITY } = {},
) {
  if (!Array.isArray(areaPlan) || areaPlan.length === 0) return null
  const total = Number(totalCapacity) > 0
    ? Number(totalCapacity)
    : areaPlan.reduce((sum, area) => sum + (Number(area.capacitySlots) || 0), 0)
  let point = total > 0 ? hash32(`${skuId}|slot-area`) % total : 0
  for (const area of areaPlan) {
    const capacity = Number(area.capacitySlots) || 0
    if (point < capacity) return area
    point -= capacity
  }
  return areaPlan[areaPlan.length - 1]
}

export function simulatedShelfFor(areaCode, skuId, index = 0) {
  const h = hash32(`${skuId}|shelf|${index}`)
  return `${areaCode}-${pad2(1 + (h % 24))}-${pad2(1 + (Math.floor(h / 24) % 4))}`
}

/**
 * 没有现场每坑条数规则时，按当前总条数把预览折算到约 targetUtilization，
 * 让区域利用率落在可读区间；它只是模拟估算，不代表真实每坑容量。
 */
export function estimateRollsPerSlot(
  rows,
  totalCapacity = PREVIEW_TOTAL_CAPACITY,
  targetUtilization = PREVIEW_TARGET_UTILIZATION,
) {
  const totalRolls = (rows ?? []).reduce(
    (sum, row) => sum + (Number(row.inRolls) || 0) + (Number(row.trRolls) || 0),
    0,
  )
  const capacity = Number(totalCapacity) || 0
  const target = Number(targetUtilization) || 0
  if (!(totalRolls > 0) || !(capacity > 0) || !(target > 0)) {
    return PREVIEW_ROLLS_PER_SLOT
  }
  return Math.max(1, Math.ceil(totalRolls / (capacity * target)))
}

/**
 * 给已有 SKU 行补上“模拟的库位分布、在途条数与折合坑位”。
 * 输入行必须已经有 skuId、stockKg、transitKg 等现有系统结果。
 */
export function simulateSlotBoardRows(
  baseRows,
  {
    areaPlan = PREVIEW_AREA_PLAN,
    totalCapacity = PREVIEW_TOTAL_CAPACITY,
    rollsPerSlot = PREVIEW_ROLLS_PER_SLOT,
    stockRollsBySku = null,
    autoRollsPerSlot = false,
    targetUtilization = PREVIEW_TARGET_UTILIZATION,
  } = {},
) {
  const preparedRows = (baseRows ?? []).map((row) => {
    const area = assignAreaByCapacity(row.skuId, { areaPlan, totalCapacity })
    const unitKg = unitKgForRow(row)
    const stockKg = Math.max(0, Number(row.stockKg) || 0)
    const transitKg = Math.max(0, Number(row.transitKg) || 0)
    const rawStockRolls =
      stockRollsBySku instanceof Map && stockRollsBySku.has(row.skuId)
        ? Number(stockRollsBySku.get(row.skuId))
        : null
    const hasStockRolls = Number.isFinite(rawStockRolls)
    const estimatedInRolls = stockKg > 0 ? Math.max(1, Math.floor(stockKg / unitKg)) : 0
    const inRolls =
      stockKg > 0
        ? Math.max(0, Math.trunc(hasStockRolls ? rawStockRolls : estimatedInRolls))
        : 0
    const trRolls = transitKg > 0 ? Math.max(1, Math.floor(transitKg / unitKg)) : 0
    const areaCode = area?.areaCode ?? ''
    return {
      ...row,
      unitKg,
      areaCode,
      areaName: area?.areaName ?? areaCode,
      warehouseId: area?.warehouseId ?? '',
      warehouseName: area?.warehouseName ?? '',
      subWarehouseId: area?.subWarehouseId ?? '',
      subWarehouseName: area?.subWarehouseName ?? '',
      levelLabel: area?.levelLabel ?? '',
      floorName: area?.floorName ?? '',
      groupKey: area?.groupKey ?? '',
      areaCapacitySlots: Number(area?.capacitySlots) || 0,
      inRolls,
      inRollsSource: hasStockRolls ? 'actual' : 'estimated',
      rawStockRolls: hasStockRolls ? rawStockRolls : null,
      stockRollsAnomaly:
        hasStockRolls &&
        (rawStockRolls < 0 || (stockKg > 0 && rawStockRolls === 0)),
      trRolls,
      simulatedLocation: true,
      simulatedSlots: true,
      defaultShelf: simulatedShelfFor(areaCode, row.skuId, 0),
    }
  })
  const resolvedRollsPerSlot = autoRollsPerSlot
    ? estimateRollsPerSlot(preparedRows, totalCapacity, targetUtilization)
    : Math.max(1, Number(rollsPerSlot) || PREVIEW_ROLLS_PER_SLOT)
  return preparedRows.map((row) => {
    // 条数按「每坑位可放条数」折算为折合坑位；行级保留小数，坑位在区域层汇总。
    const usedSlots = Number((row.inRolls / resolvedRollsPerSlot).toFixed(4))
    const needSlots = Number((row.trRolls / resolvedRollsPerSlot).toFixed(4))
    return {
      ...row,
      rollsPerSlot: resolvedRollsPerSlot,
      usedSlots,
      needSlots,
      totalSlots: usedSlots + needSlots,
    }
  })
}

/**
 * 生成 2026-07-01 ~ 2026-12-09 的预览流量。
 * 每个活跃 SKU 生成 2~4 条入库、2~4 条出库事件；日期和数量均由 skuId 稳定散列得到。
 * 返回 Map<skuId, [{ direction, date, qtyKg, rolls }]>。
 */
export function generateSimulatedFlows(
  rows,
  {
    startDate = PREVIEW_SIMULATION.flowStartDate || PREVIEW_START_DATE,
    endDate = PREVIEW_SIMULATION.flowEndDate || PREVIEW_END_DATE,
    activeSkuPercent = PREVIEW_SIMULATION.activeSkuPercent,
    inboundCountMin = PREVIEW_SIMULATION.inboundCountMin,
    inboundCountMax = PREVIEW_SIMULATION.inboundCountMax,
    outflowCountMin = PREVIEW_SIMULATION.outflowCountMin,
    outflowCountMax = PREVIEW_SIMULATION.outflowCountMax,
    inboundRollsMax = PREVIEW_SIMULATION.inboundRollsMax,
    outflowRollsMax = PREVIEW_SIMULATION.outflowRollsMax,
    includeInbound = true,
    includeOutbound = true,
  } = {},
) {
  const flows = new Map()
  const totalDays = daysInclusive(startDate, endDate)
  if (totalDays <= 0) return flows

  for (const row of rows ?? []) {
    const stockKg = Math.max(0, Number(row.stockKg) || 0)
    const transitKg = Math.max(0, Number(row.transitKg) || 0)
    if (stockKg + transitKg <= 0) continue
    if ((hash32(`${row.skuId}|flow-active`) % 100) >= activeSkuPercent) continue

    const unitKg = Number(row.unitKg) > 0 ? Number(row.unitKg) : unitKgForRow(row)
    const events = []
    const inboundCount = inboundCountMin
      + (hash32(`${row.skuId}|in-count`) % (inboundCountMax - inboundCountMin + 1))
    const outflowCount = outflowCountMin
      + (hash32(`${row.skuId}|out-count`) % (outflowCountMax - outflowCountMin + 1))

    if (includeInbound) {
      for (let index = 0; index < inboundCount; index += 1) {
        const dayOffset = hash32(`${row.skuId}|in-date|${index}`) % totalDays
        const rolls = 1 + (hash32(`${row.skuId}|in-rolls|${index}`) % inboundRollsMax)
        const date = addDays(startDate, dayOffset)
        events.push({
          id: `sim:${row.skuId}:in:${index}:${date}`,
          skuId: row.skuId,
          date,
          direction: 'in',
          qtyKg: rolls * unitKg,
          rolls,
          source: 'simulation',
          simulated: true,
        })
      }
    }
    if (includeOutbound) {
      for (let index = 0; index < outflowCount; index += 1) {
        const dayOffset = hash32(`${row.skuId}|out-date|${index}`) % totalDays
        const rolls = 1 + (hash32(`${row.skuId}|out-rolls|${index}`) % outflowRollsMax)
        const date = addDays(startDate, dayOffset)
        events.push({
          id: `sim:${row.skuId}:out:${index}:${date}`,
          skuId: row.skuId,
          date,
          direction: 'out',
          qtyKg: rolls * unitKg,
          rolls,
          source: 'simulation',
          simulated: true,
        })
      }
    }
    events.sort((a, b) => a.date.localeCompare(b.date) || a.direction.localeCompare(b.direction))
    flows.set(row.skuId, events)
  }
  return flows
}

function splitRolls(totalRolls, count) {
  if (count <= 1) return [Math.max(0, totalRolls)]
  const ratiosByCount = {
    2: [60, 40],
    3: [40, 30, 30],
    4: [30, 25, 25, 20],
  }
  const ratios = ratiosByCount[count] ?? ratiosByCount[4].slice(0, count)
  let remaining = totalRolls
  const parts = []
  for (let index = 0; index < count; index += 1) {
    if (index === count - 1) {
      parts.push(Math.max(0, remaining))
      break
    }
    const desired = Math.max(1, Math.round((totalRolls * ratios[index]) / 100))
    const remainingNeed = count - index - 1
    const part = Math.min(desired, Math.max(1, remaining - remainingNeed))
    parts.push(part)
    remaining -= part
  }
  return parts
}

/**
 * 给单个 SKU 生成 1~4 个模拟批次。
 * 批次数量合计 = 行库存公斤；条数合计 = 行库存条数；不含真实批号含义。
 */
export function simulateBatches(row, { dataDate = PREVIEW_END_DATE } = {}) {
  const stockKg = Math.max(0, Number(row?.stockKg) || 0)
  if (!row || stockKg <= 0) return []
  const unitKg = Number(row.unitKg) > 0 ? Number(row.unitKg) : unitKgForRow(row)
  const inRolls = Math.max(0, Number(row.inRolls) || 0)
  const areaCode = row.areaCode || '—'

  const desiredCount = 2 + (hash32(`${row.skuId}|batch-count`) % 3)
  const count = inRolls > 0
    ? Math.max(1, Math.min(desiredCount, inRolls))
    : 1
  const rollParts = splitRolls(inRolls, count)
  const batchCode = hashHex(`${row.skuId}|batch-code`)
  const compactDate = String(dataDate).replace(/-/g, '')

  let allocatedKg = 0
  return rollParts.map((rolls, index) => {
    const isLast = index === count - 1
    const qtyKg = isLast
      ? Math.max(0, stockKg - allocatedKg)
      : rolls * unitKg
    allocatedKg += qtyKg

    const h = hash32(`${row.skuId}|batch|${index}`)
    const defect = (hash32(`${row.skuId}|batch-defect|${index}`) % 23) === 0
    const locked = !defect && (hash32(`${row.skuId}|batch-lock|${index}`) % 19) === 0
    const status = defect ? '残次' : locked ? '锁定' : '在库'
    const firstIn = `${addDays(dataDate, -(1 + (hash32(`${row.skuId}|first-in|${index}`) % 150)))} ${pad2(
      8 + (h % 3),
    )}:30`
    const lotNo = (h % 13) === 0 ? `盘盈-SIM-${pad3(100 + (h % 900))}` : ''
    const rollNo = (h % 2) === 0 ? `卷-SIM-${1000 + (h % 9000)}` : ''
    const memo = (h % 17) === 0 ? '待检' : ''

    return {
      skuId: row.skuId,
      product: row.product,
      productName: row.product,
      color: row.color,
      areaCode,
      floorName: row.floorName || '',
      warehouseName: row.warehouseName || '',
      batchNo: `SIM-${compactDate}-${batchCode}-${pad2(index + 1)}`,
      qtyKg,
      unit: '公斤',
      rolls,
      status,
      slot: simulatedShelfFor(areaCode, row.skuId, index + 1),
      firstIn,
      lotNo,
      rollNo,
      specPack: `1*${row.color || ''}`,
      memo,
      simulated: true,
    }
  })
}
