import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'

// 步骤 6 自检：操作历史、账号管理、危险操作重输密码、全量备份 / 恢复往返。

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kucun-admin-test-'))
process.env.DATA_DIR = TMP
process.env.DB_PATH = path.join(TMP, 'test.db')
process.env.NODE_ENV = 'test'
process.env.LOG_LEVEL = 'silent'

const { buildServer } = await import('../app.js')
const { db, migrate, nowIso } = await import('../db.js')
const { ensureDirs, ensureWorkspace, writeDocument } = await import('../store.js')
const { hashPassword, newId } = await import('../auth.js')
const { commitImport } = await import('../imports.js')

migrate()
ensureDirs()
ensureWorkspace()

const PASSWORD = 'correct-horse-battery'
const adminId = newId('usr')
const now = nowIso()
db.prepare(
  'INSERT INTO users (id, username, display_name, password_hash, role, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
).run(adminId, 'admin', '管理员', hashPassword(PASSWORD), 'admin', now, now)

// 一次真实导入，导出/恢复才有快照与分片可搬
commitImport(
  {
    idempotencyKey: 'admin-seed-import',
    snapshot: {
      hash: 'hash-admin',
      bytesBase64: gzipSync(Buffer.from(JSON.stringify({ items: [{ skuId: 'SKU-1' }] }))).toString('base64'),
      itemCount: 1,
      skuCount: 1,
      saleSkuCount: 1,
      source: 'import',
    },
    ledger: {
      shards: [
        {
          month: '2026-11',
          rows: [
            { 品名: '挪威网', 颜色: '黑', 单位: 'KG', 出库数量: 10, 做账日期: '2026-11-01', 客户: 'A' },
            { 品名: '挪威网', 颜色: '黑', 单位: 'KG', 出库数量: 20, 做账日期: '2026-11-02', 客户: 'A' },
          ],
        },
      ],
      keepFrom: '',
    },
    splitSource: { version: 1, sources: { stock: [] } },
    importState: { dataDate: '2026-11-30', businessDate: '2026-12-01', settledDataDate: '2026-11-30' },
    autoVoidOrderIds: [],
  },
  { userId: adminId, userName: '管理员' },
)

const app = buildServer({ logger: false })
let cookie = ''

async function call(method, url, payload, current = cookie) {
  const response = await app.inject({
    method,
    url,
    headers: { cookie: current, origin: 'http://localhost:5173' },
    ...(payload === undefined ? {} : { payload }),
  })
  const type = String(response.headers['content-type'] ?? '')
  return {
    status: response.statusCode,
    body: type.includes('json') ? response.json() : response.body,
    headers: response.headers,
  }
}

async function loginAs(username, password) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers: { origin: 'http://localhost:5173' },
    payload: { username, password },
  })
  const raw = String(response.headers['set-cookie'] ?? '')
  return { status: response.statusCode, cookie: raw.split(';')[0], body: response.body }
}

test.before(async () => {
  const login = await loginAs('admin', PASSWORD)
  assert.equal(login.status, 200, login.body)
  cookie = login.cookie
})

test('操作历史：分页、按动作筛选、关键词、动作清单', async () => {
  const all = await call('GET', '/api/v1/audit?limit=5')
  assert.equal(all.status, 200)
  assert.ok(all.body.items.length >= 1)
  assert.ok(all.body.items.length <= 5)
  assert.ok(Array.isArray(all.body.actions))
  assert.ok(all.body.total >= all.body.items.length)

  const logins = await call('GET', '/api/v1/audit?action=login')
  assert.ok(logins.body.items.length >= 1)
  assert.ok(logins.body.items.every((item) => item.action === 'login'))
  assert.ok(logins.body.items.every((item) => item.userName === '管理员'))

  const none = await call('GET', '/api/v1/audit?from=2020-01-01&to=2020-01-02')
  assert.equal(none.body.total, 0)

  const keyword = await call('GET', '/api/v1/audit?keyword=管理员')
  assert.ok(keyword.body.total >= 1)

  const page2 = await call('GET', '/api/v1/audit?limit=1&offset=1')
  assert.equal(page2.body.offset, 1)
  if (all.body.total > 1) assert.notEqual(page2.body.items[0]?.id, all.body.items[0]?.id)
})

test('账号管理：建号、校验、停用即踢下线，不能停自己', async () => {
  const created = await call('POST', '/api/v1/users', {
    username: 'buyer1',
    displayName: '采购一号',
    password: 'buyer-password-1',
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const buyerId = created.body.user.id
  assert.equal(created.body.user.enabled, true)
  assert.equal(created.body.user.passwordHash, undefined, '不能把哈希吐出来')

  const duplicate = await call('POST', '/api/v1/users', {
    username: 'buyer1',
    displayName: '重复',
    password: 'buyer-password-1',
  })
  assert.equal(duplicate.status, 409)

  const shortPassword = await call('POST', '/api/v1/users', {
    username: 'buyer2',
    displayName: '采购二号',
    password: '12345',
  })
  assert.equal(shortPassword.status, 400)

  const minPassword = await call('POST', '/api/v1/users', {
    username: 'buyer2',
    displayName: '采购二号',
    password: 'abc123',
  })
  assert.equal(minPassword.status, 201, JSON.stringify(minPassword.body))

  const badName = await call('POST', '/api/v1/users', {
    username: '买',
    displayName: '中文账号',
    password: 'buyer-password-2',
  })
  assert.equal(badName.status, 400)

  const list = await call('GET', '/api/v1/users')
  assert.equal(list.body.users.length, 3)
  assert.deepEqual(
    list.body.users.map((user) => user.username).sort(),
    ['admin', 'buyer1', 'buyer2'],
  )

  // 停用后该账号立刻登不上、旧会话也失效
  const buyerLogin = await loginAs('buyer1', 'buyer-password-1')
  assert.equal(buyerLogin.status, 200)
  const disabled = await call('PATCH', `/api/v1/users/${buyerId}`, { enabled: false })
  assert.equal(disabled.status, 200)
  assert.equal(disabled.body.user.enabled, false)
  const stale = await call('GET', '/api/v1/bootstrap', undefined, buyerLogin.cookie)
  assert.equal(stale.status, 401)
  const relogin = await loginAs('buyer1', 'buyer-password-1')
  assert.equal(relogin.status, 401)

  const selfOff = await call('PATCH', `/api/v1/users/${adminId}`, { enabled: false })
  assert.equal(selfOff.status, 400, '不能停用当前登录的账号')

  const audits = await call('GET', '/api/v1/audit?targetType=user')
  assert.ok(audits.body.items.some((item) => item.action === 'user.create'))
  assert.ok(audits.body.items.some((item) => item.action === 'user.update'))
})

test('危险操作：没有密码 428，密码错误 403，正确才执行', async () => {
  const snapshots = db.prepare('SELECT id FROM snapshots WHERE source != ?').all('seed')
  const target = snapshots[0]
  assert.ok(target, '需要有可删的快照')

  const missing = await call('DELETE', `/api/v1/snapshots/${target.id}`)
  assert.equal(missing.status, 428)

  const wrong = await call('DELETE', `/api/v1/snapshots/${target.id}`, { password: 'wrong-password' })
  assert.equal(wrong.status, 403)

  // 正在用的快照不会被删，但仍然要先过密码这一关
  const ok = await call('DELETE', `/api/v1/snapshots/${target.id}`, { password: PASSWORD })
  assert.equal(ok.status, 200)
})

test('全量备份导出：形状与单机版一致，含快照 / 分片 / 订单 / 文档', async () => {
  const created = await call('POST', '/api/v1/manual-skus', {
    skuId: 'MANUAL-0001',
    product: '手工网',
    color: '黑',
    stock: 12,
  })
  assert.equal(created.status, 200, JSON.stringify(created.body))

  const exported = await call('GET', '/api/v1/admin/export')
  assert.equal(exported.status, 200)
  assert.match(String(exported.headers['content-disposition']), /attachment; filename=/)
  const payload = exported.body
  assert.equal(payload.app, 'kucunyujing')
  assert.equal(payload.version, 2)
  assert.ok(payload.snapshot?.bytes, '带快照正文（base64）')
  assert.equal(payload.snapshot.skuCount, 1)
  assert.ok(Array.isArray(payload.salesLedger.shards))
  assert.equal(payload.salesLedger.shards[0].month, '2026-11')
  assert.ok(payload.salesLedger.shards[0].rows)
  assert.ok(payload.orders && Array.isArray(payload.orders.orders))
  assert.equal(payload.importState.businessDate, '2026-12-01')
  assert.ok(payload.salesLedger.index, '湖索引一并导出')
  assert.equal(payload.manualSkuRows.length, 1, '手工层要一起备份')
  assert.equal(payload.manualSkuRows[0].skuId, 'MANUAL-0001')
})

test('全量恢复：替换业务数据、账号保留、旧快照文件被清掉', async () => {
  const exported = (await call('GET', '/api/v1/admin/export')).body
  const oldSnapshotFiles = db
    .prepare('SELECT file_path FROM snapshots')
    .all()
    .map((row) => path.join(TMP, row.file_path))

  // 改一处数据，恢复后应回到导出时的样子
  writeDocument('importState', { dataDate: '2026-12-09', businessDate: '2026-12-10', settledDataDate: '' })
  db.prepare('DELETE FROM ledger_shards').run()
  db.prepare('DELETE FROM manual_skus').run()
  assert.equal(db.prepare('SELECT COUNT(*) c FROM ledger_shards').get().c, 0)

  const restored = await call('POST', '/api/v1/admin/restore-transfer', { password: PASSWORD, data: exported })
  assert.equal(restored.status, 200, JSON.stringify(restored.body))
  assert.equal(restored.body.ledgerShards, 1)
  assert.equal(restored.body.snapshot, true)
  assert.equal(restored.body.manualSkus, 1, '手工层要恢复回来')
  assert.equal(db.prepare('SELECT COUNT(*) c FROM manual_skus').get().c, 1)

  const state = db.prepare("SELECT value_json FROM documents WHERE key = 'importState'").get()
  assert.equal(JSON.parse(state.value_json).businessDate, '2026-12-01')

  const shard = db.prepare('SELECT * FROM ledger_shards WHERE month = ?').get('2026-11')
  assert.equal(shard.row_count, 2)
  assert.ok(fs.existsSync(path.join(TMP, shard.file_path)), '分片文件必须落盘')

  const workspace = db.prepare('SELECT active_snapshot_id FROM workspaces WHERE id = ?').get('default')
  assert.ok(workspace.active_snapshot_id)
  const snapshot = db.prepare('SELECT * FROM snapshots WHERE id = ?').get(workspace.active_snapshot_id)
  assert.ok(fs.existsSync(path.join(TMP, snapshot.file_path)))

  for (const file of oldSnapshotFiles) {
    assert.equal(fs.existsSync(file), false, '恢复后旧快照文件应删除')
  }

  const audit = await call('GET', '/api/v1/audit?action=transfer.restore')
  assert.equal(audit.body.total, 1)

  const again = (await call('GET', '/api/v1/admin/export')).body
  assert.equal(again.snapshot.skuCount, exported.snapshot.skuCount)
  assert.deepEqual(again.salesLedger.shards.map((shard) => shard.month), ['2026-11'])
})

test('恢复时的护栏：没有密码 / 不是本系统文件', async () => {
  const noPassword = await call('POST', '/api/v1/admin/restore-transfer', { data: {} })
  assert.equal(noPassword.status, 428)

  const badFile = await call('POST', '/api/v1/admin/restore-transfer', { password: PASSWORD, data: { app: 'other' } })
  assert.equal(badFile.status, 400)

  const tooNew = await call('POST', '/api/v1/admin/restore-transfer', {
    password: PASSWORD,
    data: { app: 'kucunyujing', version: 99 },
  })
  assert.equal(tooNew.status, 400)
})

test('本人改密码：旧密码错 403，成功后其它会话失效、当前会话保留', async () => {
  const other = await loginAs('admin', PASSWORD)
  assert.equal(other.status, 200)

  const wrong = await call('POST', '/api/v1/auth/password', {
    currentPassword: 'not-my-password',
    newPassword: 'brand-new-password-1',
  })
  assert.equal(wrong.status, 403)

  const short = await call('POST', '/api/v1/auth/password', {
    currentPassword: PASSWORD,
    newPassword: '12345',
  })
  assert.equal(short.status, 400)

  const ok = await call('POST', '/api/v1/auth/password', {
    currentPassword: PASSWORD,
    newPassword: 'brand-new-password-1',
  })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))

  const current = await call('GET', '/api/v1/auth/me')
  assert.equal(current.status, 200, '当前会话仍在')
  const otherSession = await call('GET', '/api/v1/bootstrap', undefined, other.cookie)
  assert.equal(otherSession.status, 401, '其它会话应被注销')

  const relogin = await loginAs('admin', 'brand-new-password-1')
  assert.equal(relogin.status, 200)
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
