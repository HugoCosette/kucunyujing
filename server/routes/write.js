import {
  addReceipt,
  cancelOrders,
  deleteBatch,
  deleteOrder,
  listOrders,
  patchOrder,
  patchReceipt,
  queryOrders,
  setDraft,
  submitBatch,
} from '../orders.js'
import { requireAuth } from '../auth.js'
import { requireDangerPassword } from '../danger.js'
import { removeManualSku, upsertManualSku } from '../manualSkus.js'
import { publish } from '../events.js'
import { applyPlans, undoPlan } from '../plans.js'
import { installSeed } from '../seed.js'
import { activateSnapshot, deleteSnapshot, replaceActiveSnapshot } from '../snapshots.js'
import { audit, resetWorkspace, writeDocument } from '../store.js'

// 写接口（步骤 3）：全部「按 SKU / 按单据 / 按 key」落库，后写覆盖，不整份覆盖。
// 每个写操作成功后广播一次 SSE，其他人据此增量刷新。

const DOC_WHITELIST = new Set([
  'stockingProfiles',
  'manualSkus',
  'hiddenSkus',
  'purchaseSettings',
  'cleaningDictionary',
  'salesLedgerIgnore',
  // 湖索引是派生数据（客户端重建后要能落库），允许客户端写
  'salesLedgerIndex',
  // 节假日清单（自动忽略的连续停产段）
  'salesLedgerHolidays',
  // 分表原始行：补导时凑齐 5 张表用，不参与计算，允许单独写
  'splitSourceSnapshot',
  // 导入变动报表：客户端算完直接存，丢了只影响「数据变动」面板
  'importDiff',
])

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 })
}

function actor(request) {
  return {
    userId: request.user?.id ?? null,
    userName: request.user?.displayName ?? '',
    ip: request.ip,
  }
}

export default async function writeRoutes(app) {
  app.addHook('preHandler', requireAuth)

  // ---- 需安排（按 SKU 合并）----
  app.patch('/plans', async (request) => {
    const body = request.body ?? {}
    if (!body.plans || typeof body.plans !== 'object') throw badRequest('缺少 plans')
    const { userId, userName, ip } = actor(request)
    const result = applyPlans({ plans: body.plans, userId, userName })
    const skuIds = Object.keys(result.changed)
    publish('plans', { by: userName, count: skuIds.length, skuIds: skuIds.slice(0, 20) })
    audit({
      userId,
      userName,
      action: 'plans.update',
      targetType: 'plans',
      detail: { count: skuIds.length, skuIds: skuIds.slice(0, 5), totalKg: sum(result.changed) },
      ip,
    })
    return { plans: result.changed, at: result.at }
  })

  app.post('/plans/:skuId/undo', async (request) => {
    const { userId, userName, ip } = actor(request)
    const result = undoPlan(request.params.skuId, userId, userName)
    publish('plans', { by: userName, count: 1, skuIds: [result.skuId] })
    audit({
      userId,
      userName,
      action: 'plans.undo',
      targetType: 'sku',
      targetId: result.skuId,
      detail: { quantity: result.quantity },
      ip,
    })
    return result
  })

  // ---- 草稿（按 SKU 一行）----
  app.put('/drafts/:skuId', async (request) => {
    const { userId, userName, ip } = actor(request)
    const entries = Array.isArray(request.body?.entries) ? request.body.entries : []
    const result = setDraft(request.params.skuId, entries, userId)
    publish('orders', { by: userName, drafts: [result.skuId] })
    audit({
      userId,
      userName,
      action: 'draft.save',
      targetType: 'sku',
      targetId: result.skuId,
      detail: { entries: entries.length },
      ip,
    })
    return result
  })

  app.delete('/drafts/:skuId', async (request) => {
    const { userId, userName } = actor(request)
    const result = setDraft(request.params.skuId, [], userId)
    publish('orders', { by: userName, drafts: [result.skuId] })
    return result
  })

  // ---- 确认下单（服务端发号 + 幂等）----
  app.post('/order-batches', async (request) => {
    const { userId, userName, ip } = actor(request)
    const body = request.body ?? {}
    const result = submitBatch({
      idempotencyKey: body.idempotencyKey,
      entries: body.entries,
      userId,
      userName,
    })
    if (result.items.length) {
      publish('orders', { by: userName, batchId: result.batchId, count: result.items.length })
      audit({
        userId,
        userName,
        action: 'order.submit',
        targetType: 'batch',
        targetId: result.batchId,
        detail: {
          batchCode: result.batchCode,
          count: result.items.length,
          skus: result.items.slice(0, 5).map((item) => item.skuId),
        },
        ip,
      })
    }
    return result
  })

  app.patch('/orders/:id', async (request) => {
    const { userId, userName, ip } = actor(request)
    const body = request.body ?? {}
    const order = patchOrder(request.params.id, body, userId, userName)
    publish('orders', { by: userName, orderIds: [order.id] })
    audit({
      userId,
      userName,
      action: body.status === 'cancelled' ? 'order.cancel' : 'order.update',
      targetType: 'order',
      targetId: order.id,
      detail: { quantity: order.quantity, note: order.note },
      ip,
    })
    return { order }
  })

  app.post('/orders/:id/cancel', async (request) => {
    const { userId, userName, ip } = actor(request)
    const cancelled = cancelOrders([request.params.id], userId, userName)
    if (cancelled.length) {
      publish('orders', { by: userName, orderIds: cancelled.map((order) => order.id) })
      audit({
        userId,
        userName,
        action: 'order.cancel',
        targetType: 'order',
        targetId: request.params.id,
        detail: { quantity: cancelled[0].quantity },
        ip,
      })
    }
    return { orders: cancelled }
  })

  // ---- 到货 ----
  app.post('/orders/:id/receipts', async (request) => {
    const { userId, userName, ip } = actor(request)
    const body = request.body ?? {}
    const order = addReceipt(request.params.id, { qty: body.qty, by: body.by }, userId, userName)
    publish('orders', { by: userName, orderIds: [order.id] })
    audit({
      userId,
      userName,
      action: 'order.receipt',
      targetType: 'order',
      targetId: order.id,
      detail: { qty: Number(body.qty) || 0 },
      ip,
    })
    return { order }
  })

  app.patch('/orders/:id/receipts/:receiptId', async (request) => {
    const { userId, userName, ip } = actor(request)
    const action = String(request.body?.action ?? '')
    const order = patchReceipt(request.params.id, request.params.receiptId, action)
    publish('orders', { by: userName, orderIds: [order.id] })
    audit({
      userId,
      userName,
      action: `order.receipt.${action}`,
      targetType: 'order',
      targetId: order.id,
      detail: { receiptId: request.params.receiptId },
      ip,
    })
    return { order }
  })

  // ---- 物理删除（危险操作：必须重输当前账号密码）----
  app.delete('/orders/:id', async (request) => {
    requireDangerPassword(request, 'order.delete')
    const { userId, userName, ip } = actor(request)
    const result = deleteOrder(request.params.id)
    publish('orders', { by: userName, orderIds: [result.id] })
    audit({
      userId,
      userName,
      action: 'order.delete',
      targetType: 'order',
      targetId: result.id,
      ip,
    })
    return result
  })

  app.delete('/order-batches/:batchId', async (request) => {
    requireDangerPassword(request, 'order.batch.delete')
    const { userId, userName, ip } = actor(request)
    const result = deleteBatch(request.params.batchId)
    publish('orders', { by: userName, batchId: result.batchId })
    audit({
      userId,
      userName,
      action: 'order.batch.delete',
      targetType: 'batch',
      targetId: result.batchId,
      detail: { removed: result.removed },
      ip,
    })
    return result
  })

  // ---- 设置文档（白名单按 key）----
  app.put('/documents/:key', async (request, reply) => {
    const key = String(request.params.key ?? '')
    if (!DOC_WHITELIST.has(key)) {
      return reply
        .code(403)
        .send({ error: { code: 'FORBIDDEN', message: `${key} 不允许客户端直接写` } })
    }
    const { userId, userName, ip } = actor(request)
    const value = writeDocument(key, request.body?.value ?? null, userId)
    publish('config', { by: userName, key })
    audit({ userId, userName, action: 'config.update', targetType: 'document', targetId: key, ip })
    return { key, value }
  })

  app.get('/orders', async (request) => {
    const query = request.query ?? {}
    const from = String(query.from ?? '')
    const to = String(query.to ?? '')
    const status = String(query.status ?? 'all')
    // 不带 from/to 时保持老行为（全量）：bootstrap 之外的调用方还靠它
    const scoped = Boolean(from || to || status !== 'all')
    const orders = scoped ? queryOrders({ from, to, status }) : listOrders()
    return { orders, serverTime: new Date().toISOString(), scoped }
  })

  // 手工层：手动添加的 SKU 按 skuId 单独存，导入与切快照都不受影响
  app.post('/manual-skus', async (request) => {
    const { userId, userName } = actor(request)
    const result = upsertManualSku(request.body, { userId, userName })
    publish('manualSkus', { by: userName, skuId: result.skuId })
    audit({ userId, userName, action: 'manualSku.upsert', targetType: 'manualSku', targetId: result.skuId })
    return result
  })

  app.delete('/manual-skus/:skuId', async (request) => {
    const { userId, userName } = actor(request)
    const result = removeManualSku(request.params.skuId)
    publish('manualSkus', { by: userName, skuId: result.skuId })
    audit({ userId, userName, action: 'manualSku.delete', targetType: 'manualSku', targetId: result.skuId })
    return result
  })

  // 覆盖当前快照内容（手动改库存等小改动用；添加 SKU 走 /manual-skus）
  app.post('/snapshots/active', async (request) => {
    const { userId, userName } = actor(request)
    const result = replaceActiveSnapshot(request.body)
    publish('fact', { by: userName, replaced: true, factVersion: result.factVersion })
    audit({
      userId,
      userName,
      action: 'snapshot.update',
      targetType: 'snapshot',
      targetId: result.snapshotId,
      detail: { size: result.size },
    })
    return result
  })

  // 切到历史快照
  app.post('/workspace/active-snapshot', async (request) => {
    const { userId, userName } = actor(request)
    const result = activateSnapshot(request.body?.snapshotId)
    publish('fact', { by: userName, factVersion: result.factVersion })
    audit({
      userId,
      userName,
      action: 'snapshot.activate',
      targetType: 'snapshot',
      targetId: result.snapshotId,
    })
    return result
  })

  // 删除快照（内置种子与正在用的会被跳过，不报错；危险操作要重输密码）
  app.delete('/snapshots/:id', async (request) => {
    requireDangerPassword(request, 'snapshot.delete')
    const { userId, userName } = actor(request)
    const result = deleteSnapshot(request.params.id)
    if (result.deleted) {
      audit({ userId, userName, action: 'snapshot.delete', targetType: 'snapshot', targetId: result.id })
    }
    return result
  })

  // 清空工作区（共享数据）：账号与会话保留，所有客户端会被 fact 事件带着重新拉一次
  app.post('/workspace/reset', async (request) => {
    requireDangerPassword(request, 'workspace.reset')
    const { userId, userName } = actor(request)
    const result = resetWorkspace({ userId, userName })
    // 清空 = 事实层清空（不留快照记录）+ 湖回到「种子湖」：湖任何时候都不为空
    const lake = installSeed()
    publish('fact', {
      by: userName,
      cleared: true,
      seeded: lake.installed,
      factVersion: lake.factVersion ?? result.factVersion,
    })
    return { ...result, seed: lake }
  })
}

function sum(plans) {
  return Math.round(
    Object.values(plans ?? {}).reduce((total, value) => total + (Number(value) || 0), 0) * 100,
  ) / 100
}
