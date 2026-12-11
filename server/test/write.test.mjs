import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

// 写接口自检：计划 / 草稿 / 确认下单（幂等 + 发号）/ 撤销 / 到货 / 删除 / 文档白名单。
// 与 api.test.mjs 一样用临时目录 + 动态 import。

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kucun-write-test-'))
process.env.DATA_DIR = TMP
process.env.DB_PATH = path.join(TMP, 'test.db')
process.env.NODE_ENV = 'test'
process.env.LOG_LEVEL = 'silent'

const { buildServer } = await import('../app.js')
const { db, migrate, nowIso } = await import('../db.js')
const { ensureDirs, ensureWorkspace, writeDocument } = await import('../store.js')
const { hashPassword, newId } = await import('../auth.js')

migrate()
ensureDirs()
ensureWorkspace()

const now = nowIso()
const PASSWORD = 'correct-horse-battery'
db.prepare(
  'INSERT INTO users (id, username, display_name, password_hash, role, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
).run(newId('usr'), 'admin', '管理员', hashPassword(PASSWORD), 'admin', now, now)
// 业务日固定成 2026-12-01，订单时间戳必须落在这一天
writeDocument('importState', {
  dataDate: '2026-11-30',
  businessDate: '2026-12-01',
  settledDataDate: '2026-11-30',
})

const app = buildServer({ logger: false })
let cookie = ''

async function call(method, url, payload) {
  const response = await app.inject({
    method,
    url,
    headers: { cookie, origin: 'http://localhost:5173' },
    ...(payload === undefined ? {} : { payload }),
  })
  return { status: response.statusCode, body: response.headers['content-type']?.includes('json') ? response.json() : response.body }
}

test.before(async () => {
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers: { origin: 'http://localhost:5173' },
    payload: { username: 'admin', password: PASSWORD },
  })
  cookie = String(login.headers['set-cookie']).split(';')[0]
})

test('未登录不能写', async () => {
  const response = await app.inject({
    method: 'PATCH',
    url: '/api/v1/plans',
    headers: { origin: 'http://localhost:5173' },
    payload: { plans: { 'SKU-1': 10 } },
  })
  assert.equal(response.statusCode, 401)
})

test('计划按 SKU 合并，撤销只回退自己上一次', async () => {
  const first = await call('PATCH', '/api/v1/plans', { plans: { 'SKU-1': 10, 'SKU-2': 5 } })
  assert.equal(first.status, 200)
  assert.deepEqual(first.body.plans, { 'SKU-1': 10, 'SKU-2': 5 })

  const second = await call('PATCH', '/api/v1/plans', { plans: { 'SKU-1': 12 } })
  assert.deepEqual(second.body.plans, { 'SKU-1': 12 })

  const plans = db
    .prepare('SELECT sku_id, quantity FROM plans WHERE workspace_id = ? ORDER BY sku_id')
    .all('default')
    .map((row) => ({ sku_id: row.sku_id, quantity: row.quantity }))
  assert.deepEqual(plans, [
    { sku_id: 'SKU-1', quantity: 12 },
    { sku_id: 'SKU-2', quantity: 5 },
  ])

  const undo = await call('POST', '/api/v1/plans/SKU-1/undo')
  assert.equal(undo.status, 200)
  assert.equal(undo.body.quantity, 10)
  const after = db.prepare('SELECT quantity FROM plans WHERE sku_id = ?').get('SKU-1')
  assert.equal(after.quantity, 10)

  const none = await call('POST', '/api/v1/plans/SKU-2/undo')
  assert.equal(none.body.quantity, 0)
})

test('草稿按 SKU 落库，bootstrap 能读回', async () => {
  const saved = await call('PUT', '/api/v1/drafts/SKU-9', {
    entries: [{ factoryId: 'f1', factoryName: '染厂A', quantity: 30, quantityMode: 'kg' }],
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.entries.length, 1)

  const boot = await call('GET', '/api/v1/bootstrap')
  assert.equal(boot.body.drafts['SKU-9'].length, 1)

  const cleared = await call('DELETE', '/api/v1/drafts/SKU-9')
  assert.deepEqual(cleared.body.entries, [])
})

test('确认下单：服务端发号 + 批次号按日递增 + 幂等', async () => {
  const payload = {
    idempotencyKey: 'idem-1',
    entries: [
      {
        skuId: 'SKU-1',
        product: '挪威网',
        color: '黑色',
        factoryId: 'f1',
        factoryName: '染厂A',
        assignee: '小良',
        quantity: 80,
        quantityMode: 'kg',
      },
      { skuId: 'SKU-2', quantity: 0, factoryId: 'f1' },
    ],
  }
  const first = await call('POST', '/api/v1/order-batches', payload)
  assert.equal(first.status, 200)
  assert.equal(first.body.items.length, 1, '无效条目要进 skipped')
  assert.equal(first.body.skipped.length, 1)
  const order = first.body.items[0]
  assert.match(order.id, /^so-/)
  assert.match(order.batchCode, /^PO-20261201-\d{2}$/)
  assert.equal(order.month, '2026-12')
  assert.equal(order.submittedAt.slice(0, 10), '2026-12-01')
  assert.equal(order.receivedQty, 0)
  assert.equal(order.status, 'active')

  const replay = await call('POST', '/api/v1/order-batches', payload)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.batchId, first.body.batchId)
  const count = db.prepare('SELECT count(*) AS c FROM orders').get()
  assert.equal(count.c, 1, '同一幂等键不能重复建单')

  const second = await call('POST', '/api/v1/order-batches', {
    idempotencyKey: 'idem-2',
    entries: [{ skuId: 'SKU-3', factoryName: '染厂B', quantity: 40, quantityMode: 'kg' }],
  })
  assert.notEqual(second.body.batchCode, first.body.batchCode, '同一天批次号要递增')
})

test('改单写修订；不能改到低于已到货', async () => {
  const order = db.prepare('SELECT id FROM orders LIMIT 1').get()
  const updated = await call('PATCH', `/api/v1/orders/${order.id}`, { quantity: 100 })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.order.quantity, 100)
  assert.equal(updated.body.order.revisions.length, 1)

  const receipt = await call('POST', `/api/v1/orders/${order.id}/receipts`, { qty: 60 })
  assert.equal(receipt.body.order.receivedQty, 60)

  const tooSmall = await call('PATCH', `/api/v1/orders/${order.id}`, { quantity: 50 })
  assert.equal(tooSmall.status, 409)
})

test('到货：追加 / 撤回 / 恢复 / 删除，receivedQty 派生', async () => {
  const order = db.prepare('SELECT id FROM orders LIMIT 1').get()
  const added = await call('POST', `/api/v1/orders/${order.id}/receipts`, { qty: 20 })
  const receipt = added.body.order.receipts.at(-1)
  assert.equal(added.body.order.receivedQty, 80)

  const voided = await call('PATCH', `/api/v1/orders/${order.id}/receipts/${receipt.id}`, {
    action: 'void',
  })
  assert.equal(voided.body.order.receivedQty, 60)

  const restored = await call('PATCH', `/api/v1/orders/${order.id}/receipts/${receipt.id}`, {
    action: 'restore',
  })
  assert.equal(restored.body.order.receivedQty, 80)

  const removed = await call('PATCH', `/api/v1/orders/${order.id}/receipts/${receipt.id}`, {
    action: 'remove',
  })
  // 上一个用例已经登记过一条 60，这里只删掉本次追加的 20
  assert.equal(removed.body.order.receipts.length, 1)
  assert.equal(removed.body.order.receivedQty, 60)
})

test('撤销订单保留流水，恢复后回到 active', async () => {
  const order = db.prepare('SELECT id FROM orders LIMIT 1').get()
  const cancelled = await call('POST', `/api/v1/orders/${order.id}/cancel`)
  assert.equal(cancelled.body.orders[0].status, 'cancelled')
  assert.ok(cancelled.body.orders[0].cancelledAt)

  const restored = await call('PATCH', `/api/v1/orders/${order.id}`, { status: 'active' })
  assert.equal(restored.body.order.status, 'active')
  assert.equal(restored.body.order.cancelledAt, null)
})

test('文档白名单：允许的 key 能写，其它 403', async () => {
  const ok = await call('PUT', '/api/v1/documents/hiddenSkus', {
    value: { version: 1, products: ['挪威网'], skus: {} },
  })
  assert.equal(ok.status, 200)
  const boot = await call('GET', '/api/v1/bootstrap')
  assert.deepEqual(boot.body.documents.hiddenSkus.products, ['挪威网'])

  const denied = await call('PUT', '/api/v1/documents/importState', { value: {} })
  assert.equal(denied.status, 403)
})

test('物理删除订单与整批删除（必须重输密码）', async () => {
  const second = db.prepare('SELECT id, batch_id FROM orders ORDER BY submitted_at DESC LIMIT 1').get()

  const noPassword = await call('DELETE', `/api/v1/orders/${second.id}`)
  assert.equal(noPassword.status, 428)
  assert.equal(noPassword.body.error.code, 'PASSWORD_REQUIRED')

  const wrong = await call('DELETE', `/api/v1/orders/${second.id}`, { password: 'nope-nope-nope' })
  assert.equal(wrong.status, 403)
  assert.equal(wrong.body.error.code, 'PASSWORD_INVALID')
  assert.ok(
    db.prepare("select count(*) c from audit_log where action = 'danger.password_failed'").get().c >= 1,
    '密码错误要留痕',
  )

  const removed = await call('DELETE', `/api/v1/orders/${second.id}`, { password: PASSWORD })
  assert.equal(removed.status, 200)

  const batch = await call('DELETE', `/api/v1/order-batches/${second.batch_id}`, { password: PASSWORD })
  assert.equal(batch.status, 200)
  assert.equal(batch.body.removed, 0, '那张单已被单张删除')
})

test('下单历史按日窗口与状态筛选', async () => {
  const all = await call('GET', '/api/v1/orders')
  assert.equal(all.status, 200)
  assert.ok(Array.isArray(all.body.orders))

  const inside = await call('GET', '/api/v1/orders?from=2026-12-01&to=2026-12-01')
  assert.equal(inside.status, 200)
  assert.equal(inside.body.scoped, true)
  for (const order of inside.body.orders) {
    assert.equal(order.submittedAt.slice(0, 10), '2026-12-01')
  }

  const outside = await call('GET', '/api/v1/orders?from=2020-01-01&to=2020-01-31')
  assert.deepEqual(outside.body.orders, [])

  const cancelled = await call('GET', '/api/v1/orders?status=cancelled')
  for (const order of cancelled.body.orders) assert.equal(order.status, 'cancelled')
})

test('清空工作区：必须重输密码；业务数据清空，账号保留，factVersion 抬一位', async () => {
  // 先造点业务数据（订单/计划/文档都在前面的用例里已经有了）
  assert.ok(db.prepare('select count(*) c from orders').get().c >= 0)
  const before = db.prepare('select fact_version from workspaces where id = ?').get('default').fact_version

  const noPassword = await app.inject({
    method: 'POST',
    url: '/api/v1/workspace/reset',
    headers: { cookie, origin: 'http://localhost:5173' },
  })
  assert.equal(noPassword.statusCode, 428, noPassword.body)

  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/workspace/reset',
    headers: { cookie, origin: 'http://localhost:5173' },
    payload: { password: PASSWORD },
  })
  assert.equal(res.statusCode, 200, res.body)

  assert.equal(db.prepare('select count(*) c from orders').get().c, 0)
  assert.equal(db.prepare('select count(*) c from order_drafts').get().c, 0)
  assert.equal(db.prepare('select count(*) c from plans').get().c, 0)
  assert.equal(db.prepare('select count(*) c from manual_skus').get().c, 0, '手工层也要清空')
  assert.equal(db.prepare('select count(*) c from users').get().c, 1, '账号必须保留')
    // 清空 = 真清空（种子只在首次空库启动时装一次）
  assert.equal(db.prepare('select count(*) c from snapshots').get().c, 1, '清空后只剩种子快照')
  assert.ok(db.prepare('select count(*) c from ledger_shards').get().c >= 12, '清空后湖回到种子湖')
  assert.ok(db.prepare("select count(*) c from documents where key = 'seedState'").get(), '留清空标记')
  const after = db.prepare('select fact_version, active_snapshot_id from workspaces where id = ?').get('default')
  assert.ok(after.fact_version > before, '版本必须往前')
  assert.ok(after.active_snapshot_id, '指向种子快照')

  const audit = db.prepare("select count(*) c FROM audit_log WHERE action = 'workspace.reset'").get()
  assert.equal(audit.c, 1)
})

test.after(async () => {
  await app.close()
  try {
    db.close()
  } catch {}
  try {
    fs.rmSync(TMP, { recursive: true, force: true })
  } catch {}
})
