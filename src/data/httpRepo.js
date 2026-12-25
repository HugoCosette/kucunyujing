import { gunzipSync } from 'fflate'
import { undoHistoryForPlans } from './serialize.js'

export {
  DOC_KEY_CLEANING_DICTIONARY,
  DOC_KEY_IMPORT_DIFF,
  DOC_KEY_IMPORT_STATE,
  DOC_KEY_ORDERS,
  DOC_KEY_SALES_LEDGER_HOLIDAYS,
  DOC_KEY_SALES_LEDGER_IGNORE,
  DOC_KEY_SALES_LEDGER_INDEX,
  DOC_KEY_SPLIT_SOURCE_SNAPSHOT,
  META_KEY_SNAPSHOT_INDEX,
  META_KEY_WORKSPACE,
} from './repoKeys.js'

// 服务端（HTTP）适配器：与 indexedDbRepo.js 实现同一套契约，由 repo.js 按 VITE_DATA_MODE 选择。
//
// 步骤 2 只做「读取」：bootstrap / 文档 / 计划 / 快照 / 明细湖分片。
// 写接口（计划、草稿、订单、设置、导入）在步骤 3–4 落地，这里先明确抛错，
// 绝不允许「看起来保存成功、其实没写进服务器」。

const BASE = '/api/v1'

// 设置类在服务端是两份文档，前端仍按 localStorage 的 key 调，适配器负责翻译。
const SETTING_DOC_KEYS = {
  'stocking-config:v4': 'stockingProfiles',
  'stocking-manual:v1': 'manualSkus',
  'stocking-hidden:v1': 'hiddenSkus',
  'purchase-settings:v1': 'purchaseSettings',
}

// 允许客户端直接写的文档（与服务端 PUT /documents/:key 的白名单一致）
const WRITABLE_DOCS = new Set(
  Object.values(SETTING_DOC_KEYS).concat([
    'cleaningDictionary',
    'salesLedgerIgnore',
    'salesLedgerIndex',
    'salesLedgerHolidays',
    'splitSourceSnapshot',
    'importDiff',
  ]),
)

let state = null
let loading = null

function notImplemented(what) {
  return new Error(`服务端模式下的${what}将在步骤 3 接入，当前请用本机模式（dataMode=local）`)
}

async function request(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, {
    credentials: 'same-origin',
    ...options,
  })
  if (response.status === 401) {
    const error = new Error('未登录或登录已过期')
    error.code = 'UNAUTHORIZED'
    throw error
  }
  if (!response.ok) {
    let message = `请求失败（${response.status}）`
    try {
      const body = await response.json()
      message = body?.error?.message ?? message
    } catch {
      // 非 JSON 错误体，保留默认文案
    }
    const error = new Error(message)
    error.code = response.status
    throw error
  }
  return response
}

async function requestJson(path, options) {
  const response = await request(path, options)
  return response.json()
}

/** 首屏数据只拉一次；后续读接口都从这份缓存里取 */
export async function loadServerRepo() {
  if (state) return state
  if (loading) return loading
  loading = (async () => {
    const data = await requestJson('/bootstrap')
    state = {
      workspace: data.workspace ?? {},
      activeSnapshot: data.activeSnapshot ?? null,
      snapshots: Array.isArray(data.snapshots) ? data.snapshots : [],
      documents: data.documents ?? {},
      plans: data.plans ?? {},
      plansMeta: data.plansMeta ?? {},
      drafts: data.drafts ?? {},
      ledger: data.ledger ?? { shards: [] },
    }
    loading = null
    return state
  })().catch((error) => {
    loading = null
    throw error
  })
  return loading
}

async function ensure() {
  return state ?? loadServerRepo()
}

/** 收到服务端变更通知后让缓存失效，下次读取重新拉 */
export function invalidateServerRepo() {
  state = null
}

export function isIndexedDbAvailable() {
  return true
}

// ---- meta ----

export async function readMeta(key) {
  const data = await ensure()
  if (key === 'workspace') {
    const plans = data.plans ?? {}
    return {
      activeSnapshotId: data.workspace.activeSnapshotId ?? null,
      plans,
      // 与 SSE 同步同一口径：撤销栈不存服务端，按「已采纳、撤销即清零」重建
      undoHistory: undoHistoryForPlans(plans),
      updatedAt: data.workspace.updatedAt ?? null,
    }
  }
  if (key === 'snapshots') return data.snapshots
  return null
}

export async function writeMeta(key, value) {
  if (key !== 'workspace') throw notImplemented('元信息写入')
  const data = await ensure()

  // 历史快照切换：服务端单独一个接口（不能混在 plans 差分里）
  const nextActive = value?.activeSnapshotId ?? null
  if (nextActive && nextActive !== data.workspace?.activeSnapshotId) {
    await requestJson('/workspace/active-snapshot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: nextActive }),
    })
    data.workspace.activeSnapshotId = nextActive
  }

  // 计划层按 SKU 合并：只提交这次真正变化的 SKU，绝不整份覆盖
  const next = value?.plans ?? {}
  const changed = {}
  const skuIds = new Set([...Object.keys(data.plans ?? {}), ...Object.keys(next)])
  for (const skuId of skuIds) {
    const before = Number(data.plans?.[skuId] ?? 0)
    const after = Number(next[skuId] ?? 0)
    if (before !== after) changed[skuId] = after
  }
  if (Object.keys(changed).length) {
    await requestJson('/plans', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plans: changed }),
    })
    for (const [skuId, qty] of Object.entries(changed)) {
      if (qty > 0) data.plans[skuId] = qty
      else delete data.plans[skuId]
    }
  }
  return value
}

// ---- documents ----

export async function readDocument(key) {
  const data = await ensure()
  return data.documents?.[key] ?? null
}

async function putDocument(key, value) {
  await requestJson(`/documents/${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value }),
  })
  if (state) state.documents = { ...state.documents, [key]: value }
}

// 快照写入：服务端只支持「覆盖当前快照」（添加 SKU / 手动改库存）；
// 新建快照走导入（POST /imports），切换走 workspace 接口。
export async function writeSnapshot(record) {
  const data = await ensure()
  const activeId = data.workspace?.activeSnapshotId ?? ''
  if (!activeId) throw new Error('服务端还没有激活的快照，请先导入一次')
  if (record?.id && record.id !== activeId) {
    // 导入路径自己会建快照，这里只处理「原地更新」
    return record
  }
  const bytes = record?.bytes instanceof Uint8Array ? record.bytes : new Uint8Array(0)
  let binary = ''
  const CHUNK = 0x8000
  for (let index = 0; index < bytes.length; index += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + CHUNK))
  }
  await requestJson('/snapshots/active', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hash: record.hash,
      bytesBase64: btoa(binary),
      itemCount: record.itemCount,
      skuCount: record.skuCount,
      saleSkuCount: record.saleSkuCount,
    }),
  })
  invalidateServerRepo()
  return record
}

export async function listManualSkus() {
  // 直接拉专用接口：bootstrap 的缓存形状可能落后（例如服务器热更新过），不能依赖它
  try {
    const body = await requestJson('/manual-skus')
    return Array.isArray(body?.manualSkus) ? body.manualSkus : []
  } catch {
    return []
  }
}

/** ????????????????? */
export async function saveManualSku(item) {
  await requestJson('/manual-skus', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(item),
  })
  invalidateServerRepo()
  return true
}

/** ???? SKU?????????????? */
export async function removeManualSku(skuId) {
  await requestJson(`/manual-skus/${encodeURIComponent(skuId)}`, { method: 'DELETE' })
  invalidateServerRepo()
  return true
}

export async function setActiveSnapshot(id) {
  await requestJson('/workspace/active-snapshot', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotId: id }),
  })
  invalidateServerRepo()
  return true
}

export async function deleteSnapshot(id, password = '') {
  const result = await requestJson(`/snapshots/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  })
  invalidateServerRepo()
  return result
}

export async function writeDocument(key, value) {
  // 订单与草稿是按 SKU / 按单据落库的（store 每次改动单独调接口），整份文档不再上传
  if (key === 'purchaseOrders') return value
  if (!WRITABLE_DOCS.has(key)) throw notImplemented(`文档 ${key} 的写入`)
  await putDocument(key, value)
  return value
}

export async function deleteDocument(key) {
  const docKey = SETTING_DOC_KEYS[key] ?? key
  if (!WRITABLE_DOCS.has(docKey)) throw notImplemented('文档删除')
  await putDocument(docKey, null)
}

// ---- snapshots ----

export async function listSnapshots() {
  const data = await ensure()
  return data.snapshots
}

export async function readSnapshot(id) {
  if (!id) return null
  const data = await ensure()
  const meta =
    data.snapshots.find((entry) => entry.id === id) ??
    (data.activeSnapshot?.id === id ? data.activeSnapshot : null)
  if (!meta) return null
  const response = await request(`/snapshots/${encodeURIComponent(id)}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  return { ...meta, bytes }
}


export async function clearAll(password = '') {
  await requestJson('/workspace/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  })
  invalidateServerRepo()
}

// ---- ledger ----

export async function listLedgerShards() {
  const data = await ensure()
  return data.ledger?.shards ?? []
}

export async function readLedgerShard(month) {
  if (!month) return null
  const data = await ensure()
  const entry = (data.ledger?.shards ?? []).find((shard) => shard.month === month)
  if (!entry) return null
  const response = await request(`/ledger/${encodeURIComponent(month)}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  let rows = []
  try {
    rows = JSON.parse(new TextDecoder().decode(gunzipSync(bytes)))
  } catch {
    rows = []
  }
  return { ...entry, rows: Array.isArray(rows) ? rows : [] }
}

export async function writeLedgerShard() {
  throw notImplemented('明细湖写入')
}

export async function deleteLedgerShard() {
  throw notImplemented('明细湖删除')
}

export async function clearLedgerShards() {
  throw notImplemented('明细湖清空')
}

// ---- settings ----
// 读取保持同步：设置类调用方（loadSettings / loadProfiles / loadManualSkus ...）是同步的。
// bootstrap 已经把这几份文档拉进缓存，这里只做 JSON 反序列化。

export function readSettingText(key) {
  const docKey = SETTING_DOC_KEYS[key]
  if (!docKey || !state) return null
  const value = state.documents?.[docKey]
  if (value === undefined || value === null) return null
  return JSON.stringify(value)
}

export function writeSettingText(key, text) {
  const docKey = SETTING_DOC_KEYS[key]
  if (!docKey) return Promise.reject(notImplemented(`设置 ${key} 的写入`))
  const value = text === null || text === undefined ? null : JSON.parse(text)
  return putDocument(docKey, value).then(() => true)
}

export function removeSettingText(key) {
  return writeSettingText(key, 'null')
}

// ---- storage ----

export async function estimateStorage() {
  return null
}

export async function isPersistentStorage() {
  return false
}

export async function requestPersistentStorage() {
  return false
}
