import { ORDER_STATUS } from './validate.js'

// 自动作废：昨天登记的分订单，今天排期里没出现 = 没下成。
// 只按整单取消：从提交时间最早的订单开始，累计到作废量为止；
// 下一张会超过作废量时停下（不拆单、不多扣），剩下的零头留给报表提示人工核对。
const EPSILON = 0.005

export function planVoidOrders(orders, { skuId, amount, from = '', to = '' }) {
  const key = String(skuId ?? '').trim()
  const target = Number(amount) || 0
  if (!key || target <= 0) return { orderIds: [], cancelledKg: 0, remainingKg: 0 }

  const candidates = (orders ?? [])
    .filter(
      (order) =>
        order?.status === ORDER_STATUS.ACTIVE &&
        String(order.skuId ?? '').trim() === key &&
        (!from || String(order.submittedAt ?? '') >= from) &&
        (!to || String(order.submittedAt ?? '') < to),
    )
    .sort(
      (left, right) =>
        String(left.submittedAt ?? '').localeCompare(String(right.submittedAt ?? '')) ||
        String(left.id ?? '').localeCompare(String(right.id ?? '')),
    )

  const orderIds = []
  let remaining = target
  for (const order of candidates) {
    const pending = Math.max(
      0,
      (Number(order.quantity) || 0) - (Number(order.receivedQty) || 0),
    )
    if (pending <= EPSILON) continue
    if (pending > remaining + EPSILON) break
    orderIds.push(order.id)
    remaining -= pending
  }

  return {
    orderIds,
    cancelledKg: Math.round((target - remaining) * 100) / 100,
    remainingKg: Math.round(remaining * 100) / 100,
  }
}

/**
 * 把 diff 里「没进排期的量」落成真正的订单作废。
 * - `voided` 行：整单都没进排期，直接按整单取消；
 * - `toProducing` 行上的 `shortKg`（少下）：先看能不能整单对上，对上了才拆出一条 `voided` 行，
 *   对不上就留在 `shortKg` 上，报表只显示「少下 X」，不会说成作废。
 * 只按整单取消：从提交时间最早的订单开始，累计到作废量为止；下一张会超过作废量时停下（不拆单）。
 */
export function applyAutoVoid(diff, { orders, from, to, cancelOrders }) {
  if (!diff || typeof cancelOrders !== 'function') return
  const extraRows = []
  for (const row of diff.rows ?? []) {
    if (row.review) continue

    if (row.kind === 'voided' && row.amount > 0) {
      const plan = planVoidOrders(orders, { skuId: row.skuId, amount: row.amount, from, to })
      if (plan.orderIds.length) cancelOrders(plan.orderIds)
      row.cancelledKg = plan.cancelledKg
      row.manualKg = plan.remainingKg > EPSILON ? plan.remainingKg : 0
      continue
    }

    if (row.kind !== 'toProducing' || row.from !== 'pendingOrder') continue
    const shortKg = Number(row.shortKg) || 0
    if (shortKg <= EPSILON) continue

    const plan = planVoidOrders(orders, { skuId: row.skuId, amount: shortKg, from, to })
    if (plan.cancelledKg <= EPSILON) continue
    if (plan.orderIds.length) cancelOrders(plan.orderIds)
    row.shortKg = Math.round((shortKg - plan.cancelledKg) * 100) / 100
    extraRows.push({
      ...row,
      kind: 'voided',
      from: 'pendingOrder',
      to: 'voided',
      amount: plan.cancelledKg,
      cancelledKg: plan.cancelledKg,
      manualKg: 0,
      shortKg: 0,
      review: false,
    })
  }

  if (extraRows.length) {
    diff.rows = [...(diff.rows ?? []), ...extraRows]
    if (diff.summary) {
      diff.summary.voided = (diff.summary.voided ?? 0) + extraRows.length
      diff.summary.voidedKg = (diff.summary.voidedKg ?? 0) + extraRows.reduce((sum, row) => sum + row.amount, 0)
      const stillShort = (diff.rows ?? []).reduce((sum, row) => sum + (Number(row.shortKg) || 0), 0)
      diff.summary.shortKg = Math.round(stillShort * 100) / 100
    }
  }
}
