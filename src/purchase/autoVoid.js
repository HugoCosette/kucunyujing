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

/** 把 diff 里所有「→作废」行落成真正的订单作废，并把没覆盖上的零头写回行上供报表提示。 */
export function applyAutoVoid(diff, { orders, from, to, cancelOrders }) {
  if (!diff || typeof cancelOrders !== 'function') return
  for (const row of diff.rows ?? []) {
    if (row.kind !== 'voided' || row.review || !(row.amount > 0)) continue
    const plan = planVoidOrders(orders, { skuId: row.skuId, amount: row.amount, from, to })
    if (plan.orderIds.length) cancelOrders(plan.orderIds)
    row.cancelledKg = plan.cancelledKg
    row.manualKg = plan.remainingKg > EPSILON ? plan.remainingKg : 0
  }
}
