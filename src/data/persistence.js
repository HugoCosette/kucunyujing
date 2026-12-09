import { gzipSync, strToU8 } from 'fflate'
import { hashText } from './textHash.js'
import {
  DOC_KEY_IMPORT_STATE,
  META_KEY_WORKSPACE,
  deleteSnapshot as removeSnapshot,
  estimateStorage as readStorageEstimate,
  isIndexedDbAvailable,
  isPersistentStorage,
  listSnapshots,
  readDocument,
  readMeta,
  readSnapshot,
  requestPersistentStorage,
  writeDocument,
  writeMeta,
  writeSnapshot,
} from './repo.js'
import {
  buildSnapshotText,
  collectPlanLayer,
  gunzipText,
  parseSnapshotText,
} from './serialize.js'
import { primeInventoryState } from '@/stores/inventory'
import { defaultSkuAliases } from '@/data/inventoryItems'
import { pushActiveSnapshot, pushPlans } from '../cloud/sync.js'

// 持久化的业务口径：事实层（导入数据）生成快照，计划层（需安排）按 skuId 单独存，
// 两者加载时重新挂接，互不覆盖。写入一律先落 IndexedDB，不做任何 localStorage 兜底。
// 导入快照的回滚名额：每天全量导入会新建一份，只保留最新 N 份 + 当前正在用的那份。
// 14 份 ≈ 两周回滚窗口；每份是事实层的整份副本（压缩后几 MB），要长期留底请导出 xlsx，不要靠快照。
export const MAX_SNAPSHOTS = 14

// 内存镜像：workspace 记录（当前快照 + 计划层），启动时从 IndexedDB 读回来。
const workspace = {
  activeSnapshotId: null,
  plans: {},
  undoHistory: {},
  updatedAt: null,
}

let lastError = null
let workspaceTimer = 0
let planStore = null
let ready = false

function normalizeWorkspaceRecord(record) {
  const source = record && typeof record === 'object' ? record : {}
  const plans = {}
  for (const [skuId, planned] of Object.entries(source.plans ?? {})) {
    const value = Number(planned)
    const canonicalSkuId = defaultSkuAliases.get(skuId)?.skuId ?? skuId
    if (
      String(canonicalSkuId).trim() &&
      Number.isFinite(value) &&
      value > 0 &&
      (!Object.prototype.hasOwnProperty.call(plans, canonicalSkuId) || canonicalSkuId === skuId)
    ) {
      plans[canonicalSkuId] = value
    }
  }
  const undoHistory = {}
  for (const [skuId, undo] of Object.entries(source.undoHistory ?? {})) {
    const canonicalSkuId = defaultSkuAliases.get(skuId)?.skuId ?? skuId
    if (
      !Object.prototype.hasOwnProperty.call(undoHistory, canonicalSkuId) ||
      canonicalSkuId === skuId
    ) {
      undoHistory[canonicalSkuId] = undo
    }
  }
  return {
    activeSnapshotId: source.activeSnapshotId ?? null,
    plans,
    undoHistory,
    updatedAt: source.updatedAt ?? null,
  }
}

export function getWorkspace() {
  return {
    activeSnapshotId: workspace.activeSnapshotId,
    plans: workspace.plans,
    undoHistory: workspace.undoHistory,
    updatedAt: workspace.updatedAt,
  }
}

export function getLastStorageError() {
  return lastError ? String(lastError.message ?? lastError) : ''
}

export function setWorkspaceRecord(record) {
  const next = normalizeWorkspaceRecord(record)
  workspace.activeSnapshotId = next.activeSnapshotId
  workspace.plans = next.plans
  workspace.undoHistory = next.undoHistory
  workspace.updatedAt = next.updatedAt
  seedPlanBaseline(next.plans, next.undoHistory)
  ready = true
  return getWorkspace()
}

export async function flushWorkspace() {
  if (workspaceTimer) {
    clearTimeout(workspaceTimer)
    workspaceTimer = 0
  }
  if (!isIndexedDbAvailable()) return false
  try {
    await writeMeta(META_KEY_WORKSPACE, {
      activeSnapshotId: workspace.activeSnapshotId,
      plans: workspace.plans,
      undoHistory: workspace.undoHistory,
      updatedAt: new Date().toISOString(),
    })
    return true
  } catch (error) {
    lastError = error
    console.warn('保存需安排失败', error)
    return false
  }
}

// 需安排的四个写入口（批量补货 / 行内采纳 / 撤销 / 下单页撤销）统一调这里：
// 只序列化「需安排 + 撤销快照」，几千条以内，不需要进 Worker。
// 上次已推到云端的计划层快照，用来算出变化的 skuId（细粒度同步，不整份覆盖）。
let pushedPlans = null
let pushedUndo = null

export function schedulePlanPersist(store) {
  if (store) planStore = store
  if (!planStore || !isIndexedDbAvailable()) return
  const layer = collectPlanLayer(planStore, workspace.plans)
  workspace.plans = layer.plans
  workspace.undoHistory = layer.undoHistory
  if (workspaceTimer) clearTimeout(workspaceTimer)
  workspaceTimer = window.setTimeout(() => {
    workspaceTimer = 0
    void flushWorkspace()
    pushPlanDiffToCloud()
  }, 400)
}

// 只推送变化的 skuId：改变 / 新增的写值，删除的放进 clearSkus。
// 这样两个账号同时采纳不同 SKU 时互不覆盖（云端按 skuId  UPSERT）。
function pushPlanDiffToCloud() {
  const plans = { ...workspace.plans }
  const undo = { ...workspace.undoHistory }
  const changedPlans = {}
  const changedUndo = {}
  const clearSkus = new Set()

  const keys = new Set([
    ...Object.keys(pushedPlans ?? {}),
    ...Object.keys(plans),
    ...Object.keys(pushedUndo ?? {}),
    ...Object.keys(undo),
  ])
  for (const skuId of keys) {
    const planValue = plans[skuId]
    const undoValue = undo[skuId]
    const hadPlan = Object.prototype.hasOwnProperty.call(pushedPlans ?? {}, skuId)
    const hadUndo = Object.prototype.hasOwnProperty.call(pushedUndo ?? {}, skuId)

    if (planValue !== undefined || undoValue !== undefined) {
      if (planValue !== undefined && planValue !== (pushedPlans ?? {})[skuId]) {
        changedPlans[skuId] = planValue
      }
      if (undoValue !== undefined && JSON.stringify(undoValue) !== JSON.stringify((pushedUndo ?? {})[skuId])) {
        changedUndo[skuId] = undoValue
      }
    } else if (hadPlan || hadUndo) {
      clearSkus.add(skuId)
    }
  }

  pushedPlans = { ...plans }
  pushedUndo = JSON.parse(JSON.stringify(undo))
  if (!Object.keys(changedPlans).length && !Object.keys(changedUndo).length && !clearSkus.size) return
  pushPlans(changedPlans, changedUndo, [...clearSkus])
}

// 启动时以云端拉取到的 workspace 作为 diff 基线，避免把已存在的数据误判成新增。
export function seedPlanBaseline(plans, undoHistory) {
  pushedPlans = { ...(plans ?? {}) }
  pushedUndo = JSON.parse(JSON.stringify(undoHistory ?? {}))
}

// ---------------------------------------------------------------------------
// 事实层快照：序列化在主线程、压缩在 Worker，写完裁掉第 6 份。
// ---------------------------------------------------------------------------

let worker = null
let workerSeq = 0
const pendingCompress = new Map()

function ensureWorker() {
  if (worker) return worker
  if (typeof Worker === 'undefined') return null
  try {
    worker = new Worker(new URL('../workers/persistWorker.js', import.meta.url), {
      type: 'module',
    })
  } catch (error) {
    console.warn('压缩 Worker 创建失败，改为同步压缩', error)
    return null
  }
  worker.onmessage = (event) => {
    const { id, ok, buffer, hash, message } = event.data ?? {}
    const entry = pendingCompress.get(id)
    if (!entry) return
    pendingCompress.delete(id)
    if (ok) entry.resolve({ bytes: new Uint8Array(buffer), hash })
    else entry.reject(new Error(message ?? '压缩失败'))
  }
  worker.onerror = (event) => {
    for (const [id, entry] of pendingCompress) {
      pendingCompress.delete(id)
      entry.reject(new Error(event.message || '压缩失败'))
    }
    worker?.terminate()
    worker = null
  }
  return worker
}

function compressText(text) {
  const instance = ensureWorker()
  if (!instance) {
    const bytes = gzipSync(strToU8(text), { level: 6 })
    return Promise.resolve({ bytes, hash: hashText(text) })
  }
  const id = `gz-${(workerSeq += 1)}`
  return new Promise((resolve, reject) => {
    pendingCompress.set(id, { resolve, reject })
    instance.postMessage({ id, text })
  })
}

function newSnapshotId() {
  return `snap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

let factJob = null
let factTimer = 0
let factBusy = false
let factResolvers = []

// 导入：新建一份快照；手动添加 SKU：更新当前快照。两者都走这里，避免页面各自拼口径。
// 返回 Promise<snapshotId | null>：null 表示没存住（浏览器禁用了 IndexedDB / 写入失败），调用方要提示用户。
export function persistFactLayer(
  inventoryStore,
  { createSnapshot = true, source = 'import', meta = {} } = {},
) {
  if (!isIndexedDbAvailable()) return Promise.resolve(null)
  planStore = inventoryStore
  factJob = { store: inventoryStore, createSnapshot, source, meta }
  if (factTimer) clearTimeout(factTimer)
  // 让「导入成功」的提示先渲染出来，再做 40 MB 的序列化与压缩。
  factTimer = window.setTimeout(() => {
    factTimer = 0
    void runFactJob()
  }, 120)
  return new Promise((resolve) => factResolvers.push(resolve))
}

async function runFactJob() {
  if (factBusy || !factJob) return
  factBusy = true
  const job = factJob
  factJob = null
  let snapshotId = null
  try {
    const text = buildSnapshotText(job.store, job.meta)
    const { bytes, hash } = await compressText(text)
    const now = new Date().toISOString()

    let id = job.createSnapshot ? null : workspace.activeSnapshotId
    let createdAt = now
    if (!id) {
      // 同一份文件重复导入：不新建快照，只更新时间，避免 5 个名额被同一份数据占满。
      const existing = (await listSnapshots()).find((entry) => entry.hash === hash)
      if (existing) {
        id = existing.id
        createdAt = existing.createdAt ?? now
      }
    }
    if (!id) id = newSnapshotId()

    const skuIds = new Set()
    for (const item of job.store.inventoryItems) {
      const skuId = String(item.skuId ?? '').trim()
      if (skuId) skuIds.add(skuId)
    }

    await writeSnapshot({
      id,
      hash,
      createdAt,
      updatedAt: now,
      source: job.source,
      itemCount: job.store.inventoryItems.length,
      skuCount: skuIds.size,
      saleSkuCount: job.store.salesSheet?.bySku?.size ?? 0,
      size: bytes.byteLength,
      bytes,
    })

    workspace.activeSnapshotId = id
    await flushWorkspace()
    // 「当前用哪份快照」必须单独同步：它不在 plans/undoHistory 的细粒度表里，
    // 漏推的话别人和刷新后的自己都不知道该用哪份，只能退回种子数据。
    pushActiveSnapshot(id)
    await pruneSnapshots()
    lastError = null
    snapshotId = id
    return snapshotId
  } catch (error) {
    lastError = error
    console.error('保存导入数据失败', error)
    return null
  } finally {
    factBusy = false
    const waiters = factResolvers
    factResolvers = []
    for (const resolve of waiters) resolve(snapshotId)
    if (factJob) void runFactJob()
  }
}

async function pruneSnapshots() {
  const entries = await listSnapshots()
  const keep = new Set(entries.slice(0, MAX_SNAPSHOTS).map((entry) => entry.id))
  if (workspace.activeSnapshotId) keep.add(workspace.activeSnapshotId)
  for (const entry of entries) {
    if (!keep.has(entry.id)) await removeSnapshot(entry.id)
  }
}

// ---------------------------------------------------------------------------
// 导入状态：最后一次结算日期。只用来防「同一天第二次导入」把已进排期的单再判一次作废；
// 「今日已下单」本身按自然日现算，不依赖这个日期。
// ---------------------------------------------------------------------------

export async function readImportState() {
  if (!isIndexedDbAvailable()) return null
  try {
    const record = await readDocument(DOC_KEY_IMPORT_STATE)
    return record?.dataDate || record?.businessDate || record?.settledDataDate ? record : null
  } catch (error) {
    console.warn('读取导入状态失败', error)
    return null
  }
}

export async function writeImportState(state) {
  if (!isIndexedDbAvailable()) return null
  try {
    await writeDocument(DOC_KEY_IMPORT_STATE, state ?? null)
    return state ?? null
  } catch (error) {
    lastError = error
    console.warn('保存导入状态失败', error)
    return null
  }
}

// 启动水合 / 快照切换 / 存储概览
// ---------------------------------------------------------------------------

export async function hydrateFromStorage() {
  if (!isIndexedDbAvailable()) return { supported: false, restored: false }
  ready = true
  const record = normalizeWorkspaceRecord(await readMeta(META_KEY_WORKSPACE))
  workspace.activeSnapshotId = record.activeSnapshotId
  workspace.plans = record.plans
  workspace.undoHistory = record.undoHistory
  workspace.updatedAt = record.updatedAt
  seedPlanBaseline(record.plans, record.undoHistory)

  const importState = await readImportState()
  const hasPlans = Object.keys(record.plans).length > 0
  const prime = (extra = {}) =>
    primeInventoryState({
      planLayer: hasPlans ? getWorkspace() : null,
      importState,
      ...extra,
    })

  const noSnapshot = { supported: true, restored: false }
  if (!record.activeSnapshotId) {
    // 没有导入过快照（例如只在演示数据上采纳过需安排）：事实层用种子数据，计划层照样要挂回来。
    if (hasPlans || importState) prime()
    return noSnapshot
  }

  const snapshot = await readSnapshot(record.activeSnapshotId)
  if (!snapshot?.bytes) {
    if (hasPlans || importState) prime()
    return noSnapshot
  }

  let payload = null
  try {
    payload = parseSnapshotText(gunzipText(snapshot.bytes), {
      dataDate: importState?.dataDate ?? '',
    })
  } catch (error) {
    lastError = error
    console.error('快照解压失败，仍用种子数据启动', error)
    if (hasPlans || importState) prime()
    return { supported: true, restored: false, error }
  }

  // 在挂载前把状态放好，store 创建时直接用它，不会先渲染一遍种子数据。
  // 需安排交给 store 按 skuId 挂回行上（行 id 会随快照变化，不能存 id）。
  prime({
    inventoryItems: payload.items,
    salesSheet: payload.salesSheet,
    productionRows: payload.productionRows,
  })
  return {
    supported: true,
    restored: true,
    snapshotId: record.activeSnapshotId,
    itemCount: payload.items.length,
  }
}

export async function switchSnapshot(snapshotId) {
  const record = await readSnapshot(snapshotId)
  if (!record) throw new Error('快照不存在或已被清理')
  workspace.activeSnapshotId = snapshotId
  await flushWorkspace()
  pushActiveSnapshot(snapshotId)
  return record
}

export async function deleteSnapshot(snapshotId) {
  if (snapshotId === workspace.activeSnapshotId) {
    throw new Error('当前正在使用的快照不能删除')
  }
  await removeSnapshot(snapshotId)
}

export async function getStorageSummary() {
  const supported = isIndexedDbAvailable()
  const snapshots = supported ? await listSnapshots() : []
  return {
    supported,
    ready,
    persistent: await isPersistentStorage(),
    snapshots,
    activeSnapshotId: workspace.activeSnapshotId,
    storage: supported ? await readStorageEstimate() : null,
    error: getLastStorageError(),
  }
}

export function requestPersistence() {
  return requestPersistentStorage()
}

// 页面隐藏时把还没落盘的需安排刷一次，避免「刚点采纳就关浏览器」。
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    if (workspaceTimer) void flushWorkspace()
  })
}
