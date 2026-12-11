import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

// 内置种子：空库装入、幂等、清空后重装。
// 种子目录就是仓库里的 server/seed（只读），数据目录用临时目录。

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kucun-seed-test-'))
process.env.DATA_DIR = TMP
process.env.DB_PATH = path.join(TMP, 'test.db')
process.env.NODE_ENV = 'test'
process.env.LOG_LEVEL = 'silent'

const { migrate } = await import('../db.js')
const { ensureDirs, ensureWorkspace, getWorkspace, resetWorkspace } = await import('../store.js')
const { installSeed, isWorkspaceEmpty, seedAvailable, SEED_DIR } = await import('../seed.js')
const { db } = await import('../db.js')

ensureDirs()
migrate()
ensureWorkspace()

const meta = JSON.parse(fs.readFileSync(path.join(SEED_DIR, 'seed.json'), 'utf8'))

test('仓库里带着种子', () => {
  assert.equal(seedAvailable(), true)
  assert.ok(meta.shards.length >= 12, '湖至少 12 个月')
  assert.match(meta.importState.dataDate, /^\d{4}-\d{2}-\d{2}$/, '种子必须带数据日')
})

test('空库装入种子：快照 / 分片 / 导入态都到位', () => {
  assert.equal(isWorkspaceEmpty(), true)
  const result = installSeed()
  assert.equal(result.installed, true)
  assert.equal(result.months, meta.shards.length)
  assert.equal(result.factVersion, 1)

  const workspace = getWorkspace()
  assert.equal(workspace.active_snapshot_id, meta.snapshot.id)

  // 文件真的落盘了
  assert.ok(fs.existsSync(path.join(TMP, 'snapshots', `${meta.snapshot.id}.json.gz`)))
  const firstShard = meta.shards[0]
  assert.ok(fs.existsSync(path.join(TMP, 'ledger', `${firstShard.month}.json.gz`)))

  const state = db.prepare("SELECT value_json FROM documents WHERE key = 'importState'").get()
  assert.equal(JSON.parse(state.value_json).dataDate, meta.importState.dataDate)

  const index = JSON.parse(
    db.prepare("SELECT value_json FROM documents WHERE key = 'salesLedgerIndex'").get().value_json,
  )
  assert.equal(index.entries.length, meta.shards.length)
})

test('已有数据时不再装（绝不覆盖）', () => {
  const again = installSeed()
  assert.equal(again.installed, false)
  assert.equal(again.reason, 'not-empty')
})

test('清空后重装：回到种子那一天', () => {
  resetWorkspace({ userId: null, userName: 'test' })
  assert.equal(isWorkspaceEmpty(), true)
  const result = installSeed()
  assert.equal(result.installed, true)
  const workspace = getWorkspace()
  assert.equal(workspace.active_snapshot_id, meta.snapshot.id)
  const state = db.prepare("SELECT value_json FROM documents WHERE key = 'importState'").get()
  assert.equal(JSON.parse(state.value_json).dataDate, meta.importState.dataDate)
})

test.after(() => {
  try {
    db.close()
  } catch {}
  try {
    fs.rmSync(TMP, { recursive: true, force: true })
  } catch {}
})
