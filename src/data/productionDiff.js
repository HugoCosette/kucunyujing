// 生产排期按行比对：给「SKU 数据变动」和自动作废用，不参与主面板库存计算。
//
// 为什么要按行而不是按 SKU 聚合：
//   同一 SKU 同一天可能既有新批次进入、又有老批次退出；聚合 delta 会把两件事抵消，
//   导致「昨日已下单 → 作废」误判。按行比对后：
//     新出现的行 = 进入生产；消失的行 = 进仓；仍在的行 = 停留；变小的行 = 部分到账。
//
// 匹配顺序（不使用缸号）：
//   1. 生产卡号（非空且唯一）
//   2. 下单日期 + 进仓日期 + 染厂 分组，组内按重量（先精确、再最接近）
//   3. 同 SKU 内按重量精确匹配
//   剩余：旧行 = 退出，新行 = 进入。
// 完全相同的重复行按导出行序配对；仍无法唯一确定时 duplicate = true，调用方应标「待核实」。

const EPSILON = 0.005

function text(value) {
  return String(value ?? '').trim()
}

function kilogram(value) {
  const amount = Number(value)
  return Number.isFinite(amount) && amount > 0 ? Math.round(amount * 100) / 100 : 0
}

function normalizeRow(row, index) {
  return {
    skuId: text(row?.skuId),
    cardNo: text(row?.cardNo),
    orderDate: text(row?.orderDate),
    inboundDate: text(row?.inboundDate),
    factory: text(row?.factory),
    weightKg: kilogram(row?.weightKg),
    seq: Number.isFinite(row?.seq) ? Number(row.seq) : index,
  }
}

function groupKey(row) {
  return [row.orderDate, row.inboundDate, row.factory].join('|')
}

function signature(row) {
  return [row.cardNo, row.orderDate, row.inboundDate, row.factory, row.weightKg.toFixed(2)].join('|')
}

function sumWeight(rows) {
  return rows.reduce((total, row) => total + row.weightKg, 0)
}

function matchRows(previous, current) {
  const usedPrev = new Array(previous.length).fill(false)
  const usedCurr = new Array(current.length).fill(false)
  const pairs = []

  const pair = (prevIndex, currIndex) => {
    usedPrev[prevIndex] = true
    usedCurr[currIndex] = true
    const delta = Math.round((current[currIndex].weightKg - previous[prevIndex].weightKg) * 100) / 100
    pairs.push({
      prevIndex,
      currIndex,
      partialKg: delta < 0 ? -delta : 0,
      increaseKg: delta > 0 ? delta : 0,
    })
  }

  // 1) 生产卡号：唯一时最可靠；重复卡号标待核实
  const currByCard = new Map()
  current.forEach((row, index) => {
    if (!row.cardNo) return
    if (!currByCard.has(row.cardNo)) currByCard.set(row.cardNo, [])
    currByCard.get(row.cardNo).push(index)
  })
  let duplicate =
    [...currByCard.values()].some((list) => list.length > 1) ||
    previous.some(
      (row, index) =>
        row.cardNo && previous.findIndex((other) => other.cardNo === row.cardNo) !== index,
    )

  previous.forEach((row, index) => {
    if (!row.cardNo) return
    const list = currByCard.get(row.cardNo) ?? []
    const currIndex = list.find((candidate) => !usedCurr[candidate])
    if (currIndex === undefined) return
    pair(index, currIndex)
  })

  // 2) 日期 + 染厂分组：组内先精确重量，再最接近重量
  const groups = new Map()
  previous.forEach((row, index) => {
    if (usedPrev[index]) return
    const key = groupKey(row)
    if (!groups.has(key)) groups.set(key, { prev: [], curr: [] })
    groups.get(key).prev.push(index)
  })
  current.forEach((row, index) => {
    if (usedCurr[index]) return
    const key = groupKey(row)
    if (!groups.has(key)) groups.set(key, { prev: [], curr: [] })
    groups.get(key).curr.push(index)
  })

  for (const group of groups.values()) {
    const groupAmbiguous = group.prev.length > 1 || group.curr.length > 1
    for (const prevIndex of group.prev) {
      if (usedPrev[prevIndex]) continue
      const currIndex = group.curr.find(
        (index) =>
          !usedCurr[index] &&
          !(
            previous[prevIndex].cardNo &&
            current[index].cardNo &&
            previous[prevIndex].cardNo !== current[index].cardNo
          ) &&
          Math.abs(current[index].weightKg - previous[prevIndex].weightKg) <= EPSILON,
      )
      if (currIndex !== undefined) pair(prevIndex, currIndex)
    }
    for (const prevIndex of group.prev) {
      if (usedPrev[prevIndex]) continue
      let bestIndex = -1
      let bestDelta = Infinity
      for (const currIndex of group.curr) {
        if (usedCurr[currIndex]) continue
        if (
          previous[prevIndex].cardNo &&
          current[currIndex].cardNo &&
          previous[prevIndex].cardNo !== current[currIndex].cardNo
        ) {
          continue
        }
        const delta = Math.abs(current[currIndex].weightKg - previous[prevIndex].weightKg)
        if (delta < bestDelta) {
          bestDelta = delta
          bestIndex = currIndex
        }
      }
      if (bestIndex >= 0) {
        pair(prevIndex, bestIndex)
        // 同一组里有多条行、又只能按「最接近重量」配时，无法唯一确定是哪一批，标待核实。
        if (groupAmbiguous && bestDelta > EPSILON) duplicate = true
      }
    }
  }

  // 3) 同 SKU 内按重量精确兜底
  previous.forEach((row, index) => {
    if (usedPrev[index]) return
    const currIndex = current.findIndex(
      (candidate, candidateIndex) =>
        !usedCurr[candidateIndex] &&
        !(row.cardNo && candidate.cardNo && row.cardNo !== candidate.cardNo) &&
        Math.abs(candidate.weightKg - row.weightKg) <= EPSILON,
    )
    if (currIndex >= 0) pair(index, currIndex)
  })

  // 4) 完全相同的行：整理签名，出现重复就标待核实（option 1：配不唯一不猜）
  const prevSignatures = new Map()
  previous.forEach((row) => prevSignatures.set(signature(row), (prevSignatures.get(signature(row)) ?? 0) + 1))
  const currSignatures = new Map()
  current.forEach((row) => currSignatures.set(signature(row), (currSignatures.get(signature(row)) ?? 0) + 1))
  for (const [rowSignature, count] of prevSignatures) {
    if (count > 1 && (currSignatures.get(rowSignature) ?? 0) > 0) duplicate = true
  }

  const exitedRows = previous.filter((_, index) => !usedPrev[index])
  const newRows = current.filter((_, index) => !usedCurr[index])
  const partialKg = pairs.reduce((total, pairItem) => total + pairItem.partialKg, 0)
  const increaseKg = pairs.reduce((total, pairItem) => total + pairItem.increaseKg, 0)
  const unchangedRows = pairs
    .filter((pairItem) => pairItem.partialKg <= EPSILON && pairItem.increaseKg <= EPSILON)
    .map((pairItem) => current[pairItem.currIndex])

  return {
    newRows,
    exitedRows,
    unchangedRows,
    enteredKg: Math.round((sumWeight(newRows) + increaseKg) * 100) / 100,
    exitedKg: Math.round((sumWeight(exitedRows) + partialKg) * 100) / 100,
    duplicate,
  }
}

/**
 * 对比上一份和这一份排期明细。
 * @param {object[]} previousRows 上一份快照的排期行
 * @param {object[]} currentRows 本次清洗出的排期行
 * @returns {Map<string, ReturnType<typeof matchRows> & { skuId: string }>}
 */
export function diffProductionRows(previousRows = [], currentRows = []) {
  const previousBySku = new Map()
  const currentBySku = new Map()
  const skuIds = new Set()

  ;(Array.isArray(previousRows) ? previousRows : []).forEach((row, index) => {
    const normalized = normalizeRow(row, index)
    if (!normalized.skuId) return
    skuIds.add(normalized.skuId)
    if (!previousBySku.has(normalized.skuId)) previousBySku.set(normalized.skuId, [])
    previousBySku.get(normalized.skuId).push(normalized)
  })
  ;(Array.isArray(currentRows) ? currentRows : []).forEach((row, index) => {
    const normalized = normalizeRow(row, index)
    if (!normalized.skuId) return
    skuIds.add(normalized.skuId)
    if (!currentBySku.has(normalized.skuId)) currentBySku.set(normalized.skuId, [])
    currentBySku.get(normalized.skuId).push(normalized)
  })

  const result = new Map()
  for (const skuId of skuIds) {
    result.set(skuId, {
      skuId,
      ...matchRows(previousBySku.get(skuId) ?? [], currentBySku.get(skuId) ?? []),
    })
  }
  return result
}
