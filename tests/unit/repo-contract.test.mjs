// 数据访问契约测试（零依赖，node 直接跑）：node tests/unit/repo-contract.test.mjs
//
// 作用：保证「本机 IndexedDB 适配器」与「内存适配器」是同一套契约。
// Node 里没有 IndexedDB，所以行为断言跑在 memoryRepo 上；IndexedDB 适配器做结构比对
// （方法名 / 键名必须齐全）。阶段二加 httpAdapter 时，把它加进 ADAPTERS 一起比对即可。
//
// 另外守两条架构红线：
//   1. 只有 indexedDbRepo.js 可以 import ./db.js，其它数据模块必须走 repo.js；
//   2. 数据层不许 import vue / pinia / element-plus（否则 Node 侧口径没法单测）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import * as idbRepo from '../../src/data/indexedDbRepo.js'
import * as memRepo from '../../src/data/memoryRepo.js'
import * as httpRepo from '../../src/data/httpRepo.js'
import { dataMode, repo } from '../../src/data/repo.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC_DATA = path.resolve(HERE, '../../src/data')

let passed = 0
let failed = 0
const failures = []

async function ok(id, desc, fn) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failed += 1
    failures.push({ id, desc, msg: error.message })
    console.log(`FAIL ${id} ${desc}\n     ${error.message}`)
  }
}

function eq(actual, expected, label = '') {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${label} 期望 ${b}，实际 ${a}`)
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

// 假的 fetch：让 httpRepo 的行为断言能在 Node 里跑（不连真服务器）
let originalFetch = null

function installFakeFetch(handler) {
  if (!originalFetch) originalFetch = globalThis.fetch
  globalThis.fetch = async (url, options = {}) => handler(String(url), options)
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    arrayBuffer: async () => new ArrayBuffer(0),
  }
}

// 契约要求两个适配器都实现的名字（键名常量也算，避免两套 key 漂移）
const SURFACE = [
  'readMeta',
  'writeMeta',
  'readDocument',
  'writeDocument',
  'deleteDocument',
  'listSnapshots',
  'readSnapshot',
  'writeSnapshot',
  'deleteSnapshot',
  'clearAll',
  'listLedgerShards',
  'readLedgerShard',
  'writeLedgerShard',
  'deleteLedgerShard',
  'clearLedgerShards',
  'readSettingText',
  'writeSettingText',
  'removeSettingText',
  'estimateStorage',
  'isPersistentStorage',
  'requestPersistentStorage',
  'isIndexedDbAvailable',
  'META_KEY_WORKSPACE',
  'META_KEY_SNAPSHOT_INDEX',
  'DOC_KEY_ORDERS',
  'DOC_KEY_IMPORT_STATE',
  'DOC_KEY_IMPORT_DIFF',
  'DOC_KEY_CLEANING_DICTIONARY',
  'DOC_KEY_SALES_LEDGER_INDEX',
  'DOC_KEY_SALES_LEDGER_IGNORE',
  'DOC_KEY_SPLIT_SOURCE_SNAPSHOT',
]

const ADAPTERS = [
  ['indexedDbRepo', idbRepo],
  ['memoryRepo', memRepo],
  ['httpRepo', httpRepo],
]

async function main() {
  // ===== A. 结构契约 =====
  for (const [name, adapter] of ADAPTERS) {
    await ok('TC-R01', `${name} 实现契约的全部方法`, () => {
      const missing = SURFACE.filter((key) => !(key in adapter))
      eq(missing, [], `${name} 缺少`)
    })
    await ok('TC-R02', `${name} 的方法都是函数 / 常量`, () => {
      const notFunction = SURFACE.filter(
        (key) => !key.includes('KEY_') && typeof adapter[key] !== 'function',
      )
      eq(notFunction, [], `${name} 不是函数`)
      const notString = SURFACE.filter(
        (key) => key.includes('KEY_') && typeof adapter[key] !== 'string',
      )
      eq(notString, [], `${name} 不是字符串`)
    })
  }

  await ok('TC-R03', '各适配器的键名取值一致', () => {
    const keys = SURFACE.filter((key) => key.includes('KEY_'))
    for (const [name, adapter] of ADAPTERS) {
      for (const key of keys) eq(adapter[key], idbRepo[key], `${name}.${key}`)
    }
  })

  await ok('TC-R04', 'repo.js 的七段命名空间都指向当前适配器', async () => {
    eq(Object.keys(repo).sort(), [
      'documents',
      'events',
      'ledger',
      'meta',
      'settings',
      'snapshots',
      'storage',
    ])
    for (const [namespace, members] of Object.entries(repo)) {
      for (const [name, fn] of Object.entries(members)) {
        assert(typeof fn === 'function', `${namespace}.${name} 不是函数`)
      }
    }
    // 测试环境没有 VITE_DATA_MODE → 必须落在本机模式
    eq(dataMode, 'local')
    // 设置段是同步且不依赖 IndexedDB 的，用它验证「repo → 当前适配器」这条链路
    eq(repo.settings.readText('没有这个 key'), null)
  })

  // ===== B. 行为契约（跑在内存适配器上）=====
  memRepo.resetMemoryRepo()

  await ok('TC-R10', 'meta 读回写入的值，没写过返回 null', async () => {
    eq(await memRepo.readMeta('nothing'), null)
    await memRepo.writeMeta('workspace', { activeSnapshotId: 'snap-1', plans: { 'SKU-1': 10 } })
    eq((await memRepo.readMeta('workspace')).plans, { 'SKU-1': 10 })
  })

  await ok('TC-R11', 'documents 覆盖写 + 删除', async () => {
    eq(await memRepo.readDocument('orders'), null)
    await memRepo.writeDocument('orders', { orders: [] })
    await memRepo.writeDocument('orders', { orders: [{ id: 'so-1' }] })
    eq((await memRepo.readDocument('orders')).orders.length, 1, '应覆盖而不是追加')
    await memRepo.deleteDocument('orders')
    eq(await memRepo.readDocument('orders'), null)
  })

  await ok('TC-R12', '快照索引按 createdAt 倒序，写同一 id 不重复建条目', async () => {
    const write = (id, createdAt) =>
      memRepo.writeSnapshot({ id, createdAt, updatedAt: createdAt, hash: id, bytes: new Uint8Array([1]) })
    await write('snap-a', '2026-12-01T00:00:00.000Z')
    await write('snap-b', '2026-12-03T00:00:00.000Z')
    await write('snap-c', '2026-12-02T00:00:00.000Z')
    eq(
      (await memRepo.listSnapshots()).map((entry) => entry.id),
      ['snap-b', 'snap-c', 'snap-a'],
    )
    await write('snap-a', '2026-12-01T00:00:00.000Z')
    eq((await memRepo.listSnapshots()).length, 3, '同一 id 不应重复入索引')
    eq((await memRepo.readSnapshot('snap-b')).hash, 'snap-b')
    eq(await memRepo.readSnapshot(''), null)
    await memRepo.deleteSnapshot('snap-b')
    eq(
      (await memRepo.listSnapshots()).map((entry) => entry.id),
      ['snap-c', 'snap-a'],
    )
    eq(await memRepo.readSnapshot('snap-b'), null)
  })

  await ok('TC-R13', '明细湖分片按 month 读写删', async () => {
    eq(await memRepo.listLedgerShards(), [])
    await memRepo.writeLedgerShard({ month: '2026-10', rowCount: 2 })
    await memRepo.writeLedgerShard({ month: '2026-11', rowCount: 3 })
    eq((await memRepo.listLedgerShards()).length, 2)
    eq((await memRepo.readLedgerShard('2026-11')).rowCount, 3)
    eq(await memRepo.readLedgerShard(''), null)
    await memRepo.deleteLedgerShard('2026-10')
    eq((await memRepo.listLedgerShards()).map((shard) => shard.month), ['2026-11'])
  })

  await ok('TC-R14', '设置段读写删（同步语义）', () => {
    eq(memRepo.readSettingText('stocking-config:v4'), null)
    memRepo.writeSettingText('stocking-config:v4', '{"a":1}')
    eq(memRepo.readSettingText('stocking-config:v4'), '{"a":1}')
    memRepo.removeSettingText('stocking-config:v4')
    eq(memRepo.readSettingText('stocking-config:v4'), null)
  })

  await ok('TC-R15', 'clearAll 清掉元信息 / 文档 / 快照 / 明细湖', async () => {
    await memRepo.writeMeta('workspace', { plans: {} })
    await memRepo.writeDocument('orders', { orders: [] })
    await memRepo.writeSnapshot({ id: 'snap-x', createdAt: '2026-12-01', hash: 'x' })
    await memRepo.writeLedgerShard({ month: '2026-12' })
    await memRepo.clearAll()
    eq(await memRepo.readMeta('workspace'), null)
    eq(await memRepo.readDocument('orders'), null)
    eq(await memRepo.listSnapshots(), [])
    eq(await memRepo.listLedgerShards(), [])
  })

  await ok('TC-R16', 'events 段在本机模式是空实现（不抛、可退订）', () => {
    const off = repo.events.subscribe(() => {})
    repo.events.publish({ type: 'fact' })
    assert(typeof off === 'function', 'subscribe 应返回退订函数')
    off()
  })

  // ===== C. 服务端适配器的行为（用假 fetch，不依赖真实服务器）=====
  await ok('TC-R30', 'httpRepo：bootstrap 只拉一次，读接口都走缓存', async () => {
    const calls = []
    installFakeFetch((url, options) => {
      calls.push(`${options?.method ?? 'GET'} ${url}`)
      if (url.endsWith('/bootstrap')) {
        return jsonResponse({
          workspace: { id: 'default', factVersion: 0, activeSnapshotId: null, updatedAt: 'T0' },
          activeSnapshot: null,
          snapshots: [],
          documents: {
            importState: { dataDate: '2026-11-30', businessDate: '2026-12-01' },
            purchaseOrders: { version: 2, drafts: {}, orders: [] },
          },
          plans: { 'SKU-1': 10 },
          plansMeta: {},
          drafts: {},
          ledger: { shards: [] },
        })
      }
      throw new Error(`未预期的请求 ${url}`)
    })
    httpRepo.invalidateServerRepo()
    const meta = await httpRepo.readMeta('workspace')
    eq(
      meta.undoHistory,
      { 'SKU-1': { previousPlanned: 0 } },
      '服务端只有计划量：刷新时按「已采纳、撤销即清零」补撤销快照',
    )
    await httpRepo.readDocument('importState')
    await httpRepo.listSnapshots()
    eq(calls, ['GET /api/v1/bootstrap'], '三次读只应触发一次 bootstrap')
    eq(httpRepo.readSettingText('stocking-config:v4'), null, '没写过设置时返回 null')
  })

  await ok('TC-R31', 'httpRepo：写计划只提交变化的 SKU', async () => {
    const patches = []
    installFakeFetch((url, options) => {
      if (url.endsWith('/bootstrap')) {
        return jsonResponse({
          workspace: { id: 'default', factVersion: 0, activeSnapshotId: null, updatedAt: 'T0' },
          documents: { purchaseOrders: { version: 2, drafts: {}, orders: [] } },
          plans: { 'SKU-1': 10, 'SKU-2': 5 },
          plansMeta: {},
          snapshots: [],
          ledger: { shards: [] },
        })
      }
      if (url.endsWith('/plans')) {
        patches.push(JSON.parse(options.body))
        return jsonResponse({ plans: {} })
      }
      throw new Error(`未预期的请求 ${url}`)
    })
    httpRepo.invalidateServerRepo()
    await httpRepo.readMeta('workspace')
    await httpRepo.writeMeta('workspace', {
      activeSnapshotId: null,
      plans: { 'SKU-1': 10, 'SKU-2': 12, 'SKU-3': 3 },
    })
    eq(patches, [{ plans: { 'SKU-2': 12, 'SKU-3': 3 } }], '未变化的 SKU-1 不该重复提交')
  })

  await ok('TC-R32', 'httpRepo：设置走 documents，整份订单文档不再上传', async () => {
    const puts = []
    installFakeFetch((url, options) => {
      if (url.endsWith('/bootstrap')) {
        return jsonResponse({
          workspace: { id: 'default', factVersion: 0, activeSnapshotId: null, updatedAt: 'T0' },
          documents: { purchaseOrders: { version: 2, drafts: {}, orders: [] } },
          plans: {},
          plansMeta: {},
          snapshots: [],
          ledger: { shards: [] },
        })
      }
      if (url.includes('/documents/')) {
        puts.push({ url, body: JSON.parse(options.body) })
        return jsonResponse({ ok: true })
      }
      throw new Error(`未预期的请求 ${url}`)
    })
    httpRepo.invalidateServerRepo()
    await httpRepo.loadServerRepo()
    await httpRepo.writeSettingText('stocking-config:v4', JSON.stringify({ profiles: [] }))
    await httpRepo.writeDocument('purchaseOrders', { version: 2, drafts: {}, orders: [] })
    eq(puts.length, 1, '只有设置写应发请求')
    assert(puts[0].url.endsWith('/documents/stockingProfiles'), '设置 key 应翻译成服务端文档 key')
    eq(httpRepo.readSettingText('stocking-config:v4'), JSON.stringify({ profiles: [] }), '写完缓存应同步')
  })

  // ===== D. 架构红线 =====
  await ok('TC-R20', '只有 indexedDbRepo.js 可以 import ./db.js', () => {
    const offenders = fs
      .readdirSync(SRC_DATA)
      .filter((name) => name.endsWith('.js'))
      .filter((name) => name !== 'indexedDbRepo.js')
      .filter((name) => /from '\.\/db\.js'/.test(fs.readFileSync(path.join(SRC_DATA, name), 'utf8')))
    eq(offenders, [], '这些文件绕过 repo.js 直连 IndexedDB')
  })

  await ok('TC-R21', '数据模块不 import vue / pinia / element-plus', () => {
    // 这两个文件放的是「UI 状态」（响应式 ref / 开关），不是数据访问，暂留；
    // 新增到 src/data 的文件不得再带 UI 依赖。
    const UI_STATE_MODULES = new Set(['salesCoverage.js', 'debugMode.js'])
    const offenders = fs
      .readdirSync(SRC_DATA)
      .filter((name) => name.endsWith('.js'))
      .filter((name) => !UI_STATE_MODULES.has(name))
      .filter((name) => {
        const text = fs.readFileSync(path.join(SRC_DATA, name), 'utf8')
        return /from 'vue'|from 'pinia'|from 'element-plus'|from '@\/stores\//.test(text)
      })
    eq(offenders, [], '这些数据模块把 UI 依赖带进了数据层')
  })

  if (originalFetch) globalThis.fetch = originalFetch

  console.log(`\nrepo 契约：${passed} 通过，${failed} 失败`)
  if (failed) {
    console.log('失败项：')
    for (const item of failures) console.log(`- ${item.id} ${item.desc}: ${item.msg}`)
    process.exit(1)
  }
}

await main()
