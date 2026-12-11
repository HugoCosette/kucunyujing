import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

// 服务端接口自检：零依赖（node:test + fastify.inject）。
// 必须先把环境变量指向临时目录，再动态 import —— env.js 在 import 时就读取环境。

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kucun-server-test-'))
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
db.prepare(
  'INSERT INTO users (id, username, display_name, password_hash, role, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
).run(newId('usr'), 'admin', '管理员', hashPassword('correct-horse-battery'), 'admin', now, now)
writeDocument('importState', {
  dataDate: '2026-11-30',
  businessDate: '2026-12-01',
  settledDataDate: '2026-11-30',
})

const app = buildServer({ logger: false })
const cookie = { value: '' }

async function login(password = 'correct-horse-battery') {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers: { origin: 'http://localhost:5173' },
    payload: { username: 'admin', password },
  })
  const raw = response.headers['set-cookie']
  if (raw) cookie.value = String(raw).split(';')[0]
  return response
}

test('健康检查公开可访问', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/v1/health' })
  assert.equal(response.statusCode, 200)
  assert.equal(response.json().ok, true)
})

test('未登录读 bootstrap 返回 401', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/v1/bootstrap' })
  assert.equal(response.statusCode, 401)
  assert.equal(response.json().error.code, 'UNAUTHORIZED')
})

test('密码错误返回 401 并记审计', async () => {
  const response = await login('wrong-password-123')
  assert.equal(response.statusCode, 401)
  const row = db.prepare("SELECT count(*) AS c FROM audit_log WHERE action = 'login_failed'").get()
  assert.ok(row.c >= 1)
})

test('登录成功发 Cookie，/auth/me 返回当前用户', async () => {
  const response = await login()
  assert.equal(response.statusCode, 200)
  assert.match(cookie.value, /^kucun_session=/)
  const me = await app.inject({
    method: 'GET',
    url: '/api/v1/auth/me',
    headers: { cookie: cookie.value },
  })
  assert.equal(me.statusCode, 200)
  assert.equal(me.json().user.username, 'admin')
})

test('bootstrap 返回工作区 / 文档 / 计划形状', async () => {
  const response = await app.inject({
    method: 'GET',
    url: '/api/v1/bootstrap',
    headers: { cookie: cookie.value },
  })
  assert.equal(response.statusCode, 200)
  const body = response.json()
  assert.equal(body.workspace.id, 'default')
  assert.equal(body.workspace.factVersion, 0)
  assert.equal(body.activeSnapshot, null)
  assert.deepEqual(body.plans, {})
  assert.deepEqual(body.drafts, {})
  assert.equal(body.documents.importState.dataDate, '2026-11-30')
  assert.deepEqual(body.ledger.shards, [])
  assert.deepEqual(body.snapshots, [])
})

test('documents / plans 按 key 与增量读取', async () => {
  const doc = await app.inject({
    method: 'GET',
    url: '/api/v1/documents/importState',
    headers: { cookie: cookie.value },
  })
  assert.equal(doc.statusCode, 200)
  assert.equal(doc.json().value.businessDate, '2026-12-01')

  const missing = await app.inject({
    method: 'GET',
    url: '/api/v1/documents/nope',
    headers: { cookie: cookie.value },
  })
  assert.equal(missing.statusCode, 404)

  db.prepare(
    'INSERT INTO plans (workspace_id, sku_id, quantity, revision, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('default', 'SKU-1', 12, 3, nowIso(), 'admin')

  const full = await app.inject({
    method: 'GET',
    url: '/api/v1/plans',
    headers: { cookie: cookie.value },
  })
  assert.deepEqual(full.json().plans, { 'SKU-1': 12 })
  assert.equal(full.json().revision, 3)

  const none = await app.inject({
    method: 'GET',
    url: '/api/v1/plans?since=3',
    headers: { cookie: cookie.value },
  })
  assert.deepEqual(none.json().plans, {})
})

test('非 GET 请求校验 Origin', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/logout',
    headers: { origin: 'http://evil.example', cookie: cookie.value },
  })
  assert.equal(response.statusCode, 403)
})

test('注销后会话立即失效', async () => {
  const out = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/logout',
    headers: { origin: 'http://localhost:5173', cookie: cookie.value },
  })
  assert.equal(out.statusCode, 200)
  const after = await app.inject({
    method: 'GET',
    url: '/api/v1/bootstrap',
    headers: { cookie: cookie.value },
  })
  assert.equal(after.statusCode, 401)
})

test('登录失败过多会被限流', async () => {
  let last = null
  for (let index = 0; index < 7; index += 1) {
    last = await login(`bad-password-${index}`)
  }
  assert.equal(last.statusCode, 429)
})

test.after(async () => {
  await app.close()
  // Windows 上 SQLite 文件句柄要等 close 之后才释放；清理失败不影响测试结论。
  try {
    db.close()
  } catch {}
  try {
    fs.rmSync(TMP, { recursive: true, force: true })
  } catch {}
})
