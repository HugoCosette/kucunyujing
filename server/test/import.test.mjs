import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'

// 导入提交自检：快照 + 分片 + 导入状态一次落库；幂等、锁冲突、裁剪、失败回滚。

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kucun-import-test-'))
process.env.DATA_DIR = TMP
process.env.DB_PATH = path.join(TMP, 'test.db')
process.env.NODE_ENV = 'test'
process.env.LOG_LEVEL = 'silent'

const { buildServer } = await import('../app.js')
const { db, migrate, nowIso } = await import('../db.js')
const { ensureDirs, ensureWorkspace } = await import('../store.js')
const { hashPassword, newId } = await import('../auth.js')
const { commitImport, readImportLock, acquireImportLock } = await import('../imports.js')

migrate()
ensureDirs()
ensureWorkspace()

const now = nowIso()
const adminId = newId('usr')
db.prepare(
  'INSERT INTO users (id, username, display_name, password_hash, role, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
).run(adminId, 'admin', '管理员', hashPassword('correct-horse-battery'), 'admin', now, now)

const app = buildServer({ logger: false })
let cookie = ''

function makeSnapshot(hash) {
  return {
    hash,
    bytesBase64: gzipSync(Buffer.from(JSON.stringify({ items: [{ skuId: 'SKU-1' }] }))).toString('base64'),
    itemCount: 1,
    skuCount: 1,
    saleSkuCount: 1,
    source: 'import',
  }
}

function makeBody(overrides = {}) {
  return {
    idempotencyKey: '',
    snapshot: makeSnapshot('hash-a'),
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
    ...overrides,
  }
}

test.before(async () => {
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers: { origin: 'http://localhost:5173' },
    payload: { username: 'admin', password: 'correct-horse-battery' },
  })
  cookie = String(login.headers['set-cookie']).split(';')[0]
})

test('未登录不能导入', async () => {
  const res = await app.inject({ method: 'POST', url: '/api/v1/imports', payload: makeBody() })
  assert.equal(res.statusCode, 401)
})

test('一次导入：快照文件 + 分片 + 导入状态 + factVersion', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/imports',
    headers: { cookie, origin: 'http://localhost:5173' },
    payload: makeBody({ idempotencyKey: 'import-1' }),
  })
  assert.equal(res.statusCode, 200, res.body)
  const body = res.json()
  assert.match(body.snapshotId, /^snap-/)
  assert.equal(body.factVersion, 1)

  // 快照文件真的落盘了，且是合法 gzip
  const snapshot = db.prepare('SELECT * FROM snapshots WHERE id = ?').get(body.snapshotId)
  assert.ok(snapshot)
  const file = path.join(TMP, snapshot.file_path)
  assert.ok(fs.existsSync(file))
  assert.ok(fs.statSync(file).size > 0)

  // 分片行与文件
  const shard = db.prepare('SELECT * FROM ledger_shards WHERE month = ?').get('2026-11')
  assert.equal(shard.row_count, 2)
  assert.deepEqual(JSON.parse(shard.days_json), ['2026-11-01', '2026-11-02'])
  assert.ok(fs.existsSync(path.join(TMP, shard.file_path)))

  // 文档
  const state = db.prepare("SELECT value_json FROM documents WHERE key = 'importState'").get()
  assert.equal(JSON.parse(state.value_json).dataDate, '2026-11-30')
  const index = db.prepare("SELECT value_json FROM documents WHERE key = 'salesLedgerIndex'").get()
  assert.equal(JSON.parse(index.value_json).entries[0].month, '2026-11')

  // 工作区切到新快照
  const workspace = db.prepare('SELECT active_snapshot_id, fact_version FROM workspaces WHERE id = ?').get('default')
  assert.equal(workspace.active_snapshot_id, body.snapshotId)
  assert.equal(workspace.fact_version, 1)

  // 审计
  const audit = db.prepare("SELECT count(*) AS c FROM audit_log WHERE action = 'import.commit'").get()
  assert.equal(audit.c, 1)

  // 锁已释放
  assert.equal(readImportLock(), null)
})

test('同一幂等键重复提交不再加版本、不加快照', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/imports',
    headers: { cookie, origin: 'http://localhost:5173' },
    payload: makeBody({ idempotencyKey: 'import-1' }),
  })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().replayed, true)
  assert.equal(db.prepare('SELECT count(*) AS c FROM snapshots').get().c, 1)
  assert.equal(db.prepare('SELECT fact_version FROM workspaces WHERE id = ?').get('default').fact_version, 1)
})

test('同一份内容（同 hash）再导一次：复用快照，只加版本', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/imports',
    headers: { cookie, origin: 'http://localhost:5173' },
    payload: makeBody({ idempotencyKey: 'import-2' }),
  })
  assert.equal(res.statusCode, 200)
  assert.equal(db.prepare('SELECT count(*) AS c FROM snapshots').get().c, 1, '同 hash 不重复建快照')
  assert.equal(res.json().factVersion, 2)
})

test('keepFrom 裁剪更早的分片（行与文件都删）', async () => {
  const oldShard = db.prepare('SELECT file_path FROM ledger_shards WHERE month = ?').get('2026-11')
  const oldFile = path.join(TMP, oldShard.file_path)
  assert.ok(fs.existsSync(oldFile))

  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/imports',
    headers: { cookie, origin: 'http://localhost:5173' },
    payload: makeBody({
      idempotencyKey: 'import-3',
      snapshot: makeSnapshot('hash-b'),
      ledger: { shards: [{ month: '2026-12', rows: [{ 做账日期: '2026-12-01', 出库数量: 5 }] }], keepFrom: '2026-12' },
    }),
  })
  assert.equal(res.statusCode, 200)
  assert.equal(db.prepare('SELECT count(*) AS c FROM ledger_shards').get().c, 1)
  assert.equal(db.prepare('SELECT month FROM ledger_shards').get().month, '2026-12')
  assert.equal(fs.existsSync(oldFile), false, '旧分片文件应被删除')
})

test('内容非法（坏 base64）时整体回滚，不留半份', async () => {
  const before = {
    snapshots: db.prepare('SELECT count(*) AS c FROM snapshots').get().c,
    shards: db.prepare('SELECT count(*) AS c FROM ledger_shards').get().c,
    factVersion: db.prepare('SELECT fact_version FROM workspaces WHERE id = ?').get('default').fact_version,
    dataDate: JSON.parse(db.prepare("SELECT value_json FROM documents WHERE key = 'importState'").get().value_json).dataDate,
  }
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/imports',
    headers: { cookie, origin: 'http://localhost:5173' },
    payload: makeBody({
      idempotencyKey: 'import-bad',
      snapshot: { hash: 'hash-c', bytesBase64: '', itemCount: 0 },
      importState: { dataDate: '2026-12-31', businessDate: '2027-01-01' },
    }),
  })
  assert.ok(res.statusCode >= 400)
  assert.equal(db.prepare('SELECT count(*) AS c FROM snapshots').get().c, before.snapshots)
  assert.equal(db.prepare('SELECT count(*) AS c FROM ledger_shards').get().c, before.shards)
  assert.equal(db.prepare('SELECT fact_version FROM workspaces WHERE id = ?').get('default').fact_version, before.factVersion)
  assert.equal(
    JSON.parse(db.prepare("SELECT value_json FROM documents WHERE key = 'importState'").get().value_json).dataDate,
    before.dataDate,
  )
  assert.equal(readImportLock(), null, '失败后锁必须释放')
})

test('别人正在导入时返回 409（锁）', async () => {
  acquireImportLock({ userId: 'someone-else', userName: '张三' })
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/imports',
    headers: { cookie, origin: 'http://localhost:5173' },
    payload: makeBody({ idempotencyKey: 'import-locked', snapshot: makeSnapshot('hash-d') }),
  })
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().error.code, 'IMPORT_LOCKED')
  // 自己人拿着锁可以继续
  db.prepare('DELETE FROM import_locks').run()
})

test('自动作废：导入时把指定订单置为 cancelled', async () => {
  const orderId = newId('so')
  const at = nowIso()
  db.prepare(
    `INSERT INTO orders (id, workspace_id, batch_id, batch_code, sku_id, quantity, quantity_mode, status, submitted_at, month, updated_at, revision)
     VALUES (?, 'default', 'bt-x', 'PO-1', 'SKU-1', 10, 'kg', 'active', ?, '2026-12', ?, 1)`,
  ).run(orderId, at, at)

  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/imports',
    headers: { cookie, origin: 'http://localhost:5173' },
    payload: makeBody({ idempotencyKey: 'import-void', snapshot: makeSnapshot('hash-e'), autoVoidOrderIds: [orderId] }),
  })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().autoVoided, 1)
  const order = db.prepare('SELECT status, cancelled_at FROM orders WHERE id = ?').get(orderId)
  assert.equal(order.status, 'cancelled')
  assert.ok(order.cancelled_at)
})

test('导出接口能读到刚导入的快照与分片', async () => {
  const workspace = db.prepare('SELECT active_snapshot_id FROM workspaces WHERE id = ?').get('default')
  const snapshot = await app.inject({
    method: 'GET',
    url: `/api/v1/snapshots/${workspace.active_snapshot_id}`,
    headers: { cookie },
  })
  assert.equal(snapshot.statusCode, 200)
  assert.ok(snapshot.rawPayload.length > 0)

  const shard = await app.inject({ method: 'GET', url: '/api/v1/ledger/2026-12', headers: { cookie } })
  assert.equal(shard.statusCode, 200)
  assert.ok(shard.rawPayload.length > 0)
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
