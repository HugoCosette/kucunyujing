import crypto from 'node:crypto'

import { businessDayKey, businessMonthKey, businessNowIso } from './clock.js'
import { db, nowIso, transaction } from './db.js'
import { env } from './env.js'

// 订单领域逻辑：按单据一行、到货追加、修订留痕，ID 与时间戳全部由服务端发。
// 对外只给 routes 用；返回的对象形状与前端 normalizeOrders 的输出一致，
// 这样 httpRepo 直接回填 store 就行，不用在两边各写一套字段映射。

const ACTIVE = 'active'
const CANCELLED = 'cancelled'
const EPSILON = 0.005

function text(value) {
  return String(value ?? '').trim()
}

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100
}

function newId(prefix) {
  return `${prefix}-${crypto.randomBytes(10).toString('hex')}`
}

function safeJson(raw) {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function receiptOf(row) {
  return {
    id: row.id,
    at: row.at,
    qty: row.qty,
    by: row.by ?? '',
    voidedAt: row.voided_at ?? null,
    restoredAt: row.restored_at ?? null,
  }
}

function revisionsOf(orderId) {
  return db
    .prepare('SELECT * FROM order_revisions WHERE order_id = ? ORDER BY at, id')
    .all(orderId)
    .map((row) => ({
      id: row.id,
      at: row.at,
      by: row.by ?? '',
      before: safeJson(row.before_json),
      after: safeJson(row.after_json),
      note: row.note ?? '',
    }))
}

/** 单张订单 → 前端形状（receivedQty 由 receipts 求和派生，不存可变字段） */
export function composeOrder(row) {
  const receipts = db
    .prepare('SELECT * FROM order_receipts WHERE order_id = ? ORDER BY at, id')
    .all(row.id)
    .map(receiptOf)
  const receivedQty = round2(
    receipts.filter((receipt) => !receipt.voidedAt).reduce((sum, receipt) => sum + receipt.qty, 0),
  )
  return {
    id: row.id,
    batchId: row.batch_id,
    batchCode: row.batch_code ?? '',
    skuId: row.sku_id,
    product: row.product ?? '',
    color: row.color ?? '',
    factoryId: row.factory_id ?? '',
    factoryName: row.factory_name ?? '',
    assignee: row.assignee ?? '',
    quantity: row.quantity,
    quantityMode: row.quantity_mode || 'kg',
    vatCount: row.vat_count,
    kgPerVat: row.kg_per_vat,
    note: row.note ?? '',
    status: row.status,
    submittedAt: row.submitted_at,
    updatedAt: row.updated_at,
    month: row.month ?? '',
    receivedQty,
    receipts,
    revisions: revisionsOf(row.id),
    cancelledAt: row.cancelled_at ?? null,
  }
}

export function getOrder(id, workspaceId = env.workspaceId) {
  const row = db.prepare('SELECT * FROM orders WHERE workspace_id = ? AND id = ?').get(workspaceId, id)
  return row ? composeOrder(row) : null
}

export function listOrders(workspaceId = env.workspaceId) {
  return db
    .prepare('SELECT * FROM orders WHERE workspace_id = ? ORDER BY submitted_at, id')
    .all(workspaceId)
    .map(composeOrder)
}

/**
 * 按「本地日窗口 + 状态」取订单：下单历史不再把全部流水拉进浏览器。
 * 日窗口按 submitted_at 的日期前缀比较（服务端写的是业务日墙钟，前缀就是业务日）。
 */
export function queryOrders({ from = '', to = '', status = 'all', workspaceId = env.workspaceId } = {}) {
  const where = ['workspace_id = ?']
  const params = [workspaceId]
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) {
    where.push('substr(submitted_at, 1, 10) >= ?')
    params.push(from)
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    where.push('substr(submitted_at, 1, 10) <= ?')
    params.push(to)
  }
  if (status === 'active') where.push("status != 'cancelled'")
  if (status === 'cancelled') where.push("status = 'cancelled'")
  const rows = db
    .prepare(`SELECT * FROM orders WHERE ${where.join(' AND ')} ORDER BY submitted_at, id`)
    .all(...params)
  return rows.map(composeOrder)
}

export function readDrafts(workspaceId = env.workspaceId) {
  const drafts = {}
  for (const row of db
    .prepare('SELECT sku_id, entries_json FROM order_drafts WHERE workspace_id = ?')
    .all(workspaceId)) {
    const entries = safeJson(row.entries_json)
    if (Array.isArray(entries) && entries.length) drafts[row.sku_id] = entries
  }
  return drafts
}

/** 与前端 documents.purchaseOrders 同形，供 bootstrap 一次性下发 */
export function composeOrdersDocument(workspaceId = env.workspaceId) {
  const drafts = readDrafts(workspaceId)
  const orders = listOrders(workspaceId)
  const latest = db
    .prepare('SELECT MAX(updated_at) AS at FROM orders WHERE workspace_id = ?')
    .get(workspaceId)
  return {
    version: 2,
    updatedAt: latest?.at || nowIso(),
    drafts,
    orders,
  }
}

// ---------------------------------------------------------------------------
// 草稿（按 SKU 一行）
// ---------------------------------------------------------------------------

export function setDraft(skuId, entries, userId, workspaceId = env.workspaceId) {
  const key = text(skuId)
  if (!key) throw Object.assign(new Error('缺少 SKU 标识'), { statusCode: 400 })
  const list = Array.isArray(entries) ? entries : []
  return transaction(() => {
    if (!list.length) {
      db.prepare('DELETE FROM order_drafts WHERE workspace_id = ? AND sku_id = ?').run(workspaceId, key)
      return { skuId: key, entries: [] }
    }
    db.prepare(
      `INSERT INTO order_drafts (workspace_id, sku_id, entries_json, revision, updated_at, updated_by)
       VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT(workspace_id, sku_id) DO UPDATE SET
         entries_json = excluded.entries_json,
         revision = order_drafts.revision + 1,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
    ).run(workspaceId, key, JSON.stringify(list), nowIso(), userId)
    return { skuId: key, entries: list }
  })
}

// ---------------------------------------------------------------------------
// 确认下单：一批分订单 → 订单流水（服务端发号 + 幂等 + 批次号按日递增）
// ---------------------------------------------------------------------------

function nextBatchCode(day, workspaceId) {
  const row = db
    .prepare(
      `INSERT INTO batch_counters (workspace_id, day, seq) VALUES (?, ?, 1)
       ON CONFLICT(workspace_id, day) DO UPDATE SET seq = batch_counters.seq + 1
       RETURNING seq`,
    )
    .get(workspaceId, day)
  return `PO-${day}-${String(row.seq).padStart(2, '0')}`
}

function normalizeEntry(entry) {
  const skuId = text(entry?.skuId)
  const quantity = Number(entry?.quantity)
  const quantityMode = text(entry?.quantityMode) === 'vat' ? 'vat' : 'kg'
  const vatCount = Number(entry?.vatCount)
  const kgPerVat = Number(entry?.kgPerVat)
  const factoryId = text(entry?.factoryId)
  const factoryName = text(entry?.factoryName)

  if (!skuId) return { error: '缺少 SKU 标识' }
  if (!(quantity > 0)) return { error: '公斤数必须大于 0' }
  if (!factoryId && !factoryName) return { error: '缺少染厂' }
  if (quantityMode === 'vat' && (!(vatCount >= 1) || !(kgPerVat > 0))) {
    return { error: '按缸下单需要缸数与缸型' }
  }

  return {
    skuId,
    product: text(entry?.product),
    color: text(entry?.color),
    factoryId,
    factoryName,
    assignee: text(entry?.assignee),
    // 按公斤下单时的公斤数取整（与前端一致），按缸下单保留原始值
    quantity: quantityMode === 'kg' ? Math.round(quantity) : quantity,
    quantityMode,
    vatCount: quantityMode === 'vat' ? Math.round(vatCount) : null,
    kgPerVat: quantityMode === 'vat' ? kgPerVat : null,
    note: text(entry?.note),
  }
}

export function submitBatch({ idempotencyKey, entries, userId, userName, workspaceId = env.workspaceId }) {
  const key = text(idempotencyKey)
  if (key) {
    const cached = db
      .prepare('SELECT response_json FROM idempotency_keys WHERE key = ? AND workspace_id = ?')
      .get(key, workspaceId)
    if (cached) return { ...safeJson(cached.response_json), replayed: true }
  }

  const list = Array.isArray(entries) ? entries : []
  const accepted = []
  const skipped = []
  for (const entry of list) {
    const normalized = normalizeEntry(entry)
    if (normalized.error) skipped.push({ skuId: text(entry?.skuId), reason: normalized.error })
    else accepted.push(normalized)
  }

  const at = businessNowIso(workspaceId)
  const month = businessMonthKey(workspaceId)
  if (!accepted.length) {
    return { batchId: '', batchCode: '', at, items: [], skipped }
  }

  const result = transaction(() => {
    const batchId = newId('bt')
    const batchCode = nextBatchCode(businessDayKey(workspaceId), workspaceId)
    const ids = []
    for (const entry of accepted) {
      const id = newId('so')
      ids.push(id)
      db.prepare(
        `INSERT INTO orders (id, workspace_id, batch_id, batch_code, sku_id, product, color,
           factory_id, factory_name, assignee, quantity, quantity_mode, vat_count, kg_per_vat,
           note, status, submitted_at, month, updated_at, updated_by, revision, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(
        id,
        workspaceId,
        batchId,
        batchCode,
        entry.skuId,
        entry.product,
        entry.color,
        entry.factoryId,
        entry.factoryName,
        entry.assignee,
        entry.quantity,
        entry.quantityMode,
        entry.vatCount,
        entry.kgPerVat,
        entry.note,
        ACTIVE,
        at,
        month,
        at,
        userName || userId || null,
        JSON.stringify(entry),
      )
    }
    // 确认下单后清掉这些 SKU 的草稿（客户端也会清，这里兜住并发）
    for (const skuId of new Set(accepted.map((entry) => entry.skuId))) {
      db.prepare('DELETE FROM order_drafts WHERE workspace_id = ? AND sku_id = ?').run(
        workspaceId,
        skuId,
      )
    }
    const response = {
      batchId,
      batchCode,
      at,
      items: ids.map((id) => getOrder(id, workspaceId)),
      skipped,
    }
    if (key) {
      db.prepare(
        'INSERT OR REPLACE INTO idempotency_keys (key, workspace_id, response_json, created_at) VALUES (?, ?, ?, ?)',
      ).run(key, workspaceId, JSON.stringify(response), nowIso())
    }
    return response
  })

  return result
}

// ---------------------------------------------------------------------------
// 改单 / 撤销 / 恢复 / 删除
// ---------------------------------------------------------------------------

export function patchOrder(id, patch, userId, userName, workspaceId = env.workspaceId) {
  const row = db.prepare('SELECT * FROM orders WHERE workspace_id = ? AND id = ?').get(workspaceId, id)
  if (!row) throw Object.assign(new Error('订单不存在'), { statusCode: 404 })

  const before = composeOrder(row)
  const at = businessNowIso(workspaceId)
  const nextQuantity =
    patch.quantity === undefined ? row.quantity : Number(patch.quantity)
  const nextNote = patch.note === undefined ? row.note ?? '' : text(patch.note)

  if (patch.quantity !== undefined && !(nextQuantity > 0)) {
    throw Object.assign(new Error('公斤数必须大于 0'), { statusCode: 400 })
  }
  // 改小下单量不能低于已到货，否则会出现「已到货 > 下单量」
  if (patch.quantity !== undefined && nextQuantity + EPSILON < before.receivedQty) {
    throw Object.assign(new Error('不能小于已到货数量'), { statusCode: 409 })
  }

  const status = text(patch.status)
  let nextStatus = row.status
  let cancelledAt = row.cancelled_at
  if (status === CANCELLED && row.status !== CANCELLED) {
    nextStatus = CANCELLED
    cancelledAt = at
  } else if (status === ACTIVE && row.status === CANCELLED) {
    nextStatus = ACTIVE
    cancelledAt = null
  }

  const quantityChanged = nextQuantity !== row.quantity
  const noteChanged = nextNote !== (row.note ?? '')
  if (!quantityChanged && !noteChanged && nextStatus === row.status) return before

  return transaction(() => {
    db.prepare(
      `UPDATE orders SET quantity = ?, note = ?, status = ?, cancelled_at = ?,
         updated_at = ?, updated_by = ?, revision = revision + 1 WHERE id = ?`,
    ).run(nextQuantity, nextNote, nextStatus, cancelledAt, at, userName || userId || null, id)

    if (quantityChanged || noteChanged) {
      db.prepare(
        'INSERT INTO order_revisions (id, order_id, at, by, before_json, after_json, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        newId('rev'),
        id,
        at,
        userName || userId || '',
        JSON.stringify({ quantity: row.quantity, note: row.note ?? '' }),
        JSON.stringify({ quantity: nextQuantity, note: nextNote }),
        text(patch.reason),
      )
    }
    return getOrder(id, workspaceId)
  })
}

export function cancelOrders(ids, userId, userName, workspaceId = env.workspaceId) {
  const list = (Array.isArray(ids) ? ids : []).map(text).filter(Boolean)
  const cancelled = []
  for (const id of list) {
    const row = db
      .prepare('SELECT id, status FROM orders WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, id)
    if (!row || row.status !== ACTIVE) continue
    cancelled.push(patchOrder(id, { status: CANCELLED }, userId, userName, workspaceId))
  }
  return cancelled
}

export function deleteOrder(id, workspaceId = env.workspaceId) {
  const row = db.prepare('SELECT id FROM orders WHERE workspace_id = ? AND id = ?').get(workspaceId, id)
  if (!row) throw Object.assign(new Error('订单不存在'), { statusCode: 404 })
  db.prepare('DELETE FROM orders WHERE id = ?').run(id)
  return { id }
}

export function deleteBatch(batchId, workspaceId = env.workspaceId) {
  const key = text(batchId)
  if (!key) throw Object.assign(new Error('缺少批次号'), { statusCode: 400 })
  const rows = db
    .prepare('SELECT id FROM orders WHERE workspace_id = ? AND batch_id = ?')
    .all(workspaceId, key)
  transaction(() => {
    for (const row of rows) db.prepare('DELETE FROM orders WHERE id = ?').run(row.id)
  })
  return { batchId: key, removed: rows.length }
}

// ---------------------------------------------------------------------------
// 到货：追加 / 撤回 / 恢复 / 删除
// ---------------------------------------------------------------------------

export function addReceipt(orderId, { qty, by }, userId, userName, workspaceId = env.workspaceId) {
  const order = getOrder(orderId, workspaceId)
  if (!order) throw Object.assign(new Error('订单不存在'), { statusCode: 404 })
  if (order.status !== ACTIVE) throw Object.assign(new Error('作废的订单不能再登记到货'), { statusCode: 409 })
  const amount = Number(qty)
  if (!(amount > 0)) throw Object.assign(new Error('到货数量必须大于 0'), { statusCode: 400 })

  const at = businessNowIso(workspaceId)
  const id = newId('rc')
  transaction(() => {
    db.prepare(
      'INSERT INTO order_receipts (id, order_id, qty, at, by) VALUES (?, ?, ?, ?, ?)',
    ).run(id, orderId, amount, at, text(by) || userName || '')
    db.prepare('UPDATE orders SET updated_at = ?, updated_by = ? WHERE id = ?').run(
      at,
      userName || userId || null,
      orderId,
    )
  })
  return getOrder(orderId, workspaceId)
}

export function patchReceipt(orderId, receiptId, action, workspaceId = env.workspaceId) {
  const order = getOrder(orderId, workspaceId)
  if (!order) throw Object.assign(new Error('订单不存在'), { statusCode: 404 })
  const receipt = order.receipts.find((item) => item.id === receiptId)
  if (!receipt) throw Object.assign(new Error('到货记录不存在'), { statusCode: 404 })
  const at = businessNowIso(workspaceId)

  if (action === 'void') {
    if (receipt.voidedAt) return order
    db.prepare('UPDATE order_receipts SET voided_at = ? WHERE id = ?').run(at, receiptId)
  } else if (action === 'restore') {
    if (!receipt.voidedAt) return order
    if (order.receivedQty + receipt.qty > order.quantity + EPSILON) {
      throw Object.assign(new Error('恢复后会超过下单量，请先调大下单量'), { statusCode: 409 })
    }
    db.prepare('UPDATE order_receipts SET voided_at = NULL, restored_at = ? WHERE id = ?').run(
      at,
      receiptId,
    )
  } else if (action === 'remove') {
    db.prepare('DELETE FROM order_receipts WHERE id = ?').run(receiptId)
  } else {
    throw Object.assign(new Error('未知的到货操作'), { statusCode: 400 })
  }

  db.prepare('UPDATE orders SET updated_at = ? WHERE id = ?').run(at, orderId)
  return getOrder(orderId, workspaceId)
}
