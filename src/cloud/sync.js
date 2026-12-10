// 云端同步：本机 IndexedDB 是工作副本，云数据库是共享真源。
//
// 设计要点（v2 重写）：
//   * 不再整份文档覆盖推送——那是单机 last-write-wins 的直接搬运，多人下会丢单 / 串数据。
//   * 按业务动作的原子边界走专用 RPC：
//       - 采纳 / 撤销需安排  → kucun_set_plans（按 skuId 改 plans + undoHistory）
//       - 草稿编辑           → kucun_set_drafts（按 skuId）
//       - 订单增删改 / 到货  → kucun_patch_orders（按订单 id）
//       - 确认下单           → kucun_submit_order（订单 + 删草稿 + 清 plans/undo 一次事务）
//       - 其余整份文档       → kucun_batch（设置 / importState / importDiff / 快照 / 明细湖）
//   * 拉取用 kucun_read_state 从细粒度表重建 workspace 与订单文档，保证与云端一致。
import { cloud, cloudEnabled } from './client.js'
import { readAccount } from './account.js'
import {
  LEDGER_ORIGIN_IMPORT,
  LEDGER_ORIGIN_SEED,
  addLedgerQueueMonths,
  monthsToDrop,
  rebuildLedgerIndexLocal,
  writeLedgerQueue,
} from '../data/ledgerIndex.js'
import { saveInventoryViewState } from '../stores/inventoryView.js'
import {
  STORE_DOCUMENTS,
  STORE_META,
  STORE_SALES_LEDGER,
  STORE_SNAPSHOTS,
  dbClear,
  dbDelete,
  dbGet,
  dbGetAll,
  dbPut,
} from '../data/db.js'

// 单次请求携带的分片大小（base64 字符数）。快照压缩后常见 1~2 MB，
// 整包塞进一次 JSON 请求会被网关按体积拒掉，导致"导入成功但云端没有快照"。
const BLOB_CHUNK = 200000

const SETTINGS_KEYS = [
  'stocking-config:v4',
  'stocking-manual:v1',
  'stocking-hidden:v1',
  'purchase-settings:v1',
]

const VERSION_KEY = 'kucunyujing.cloudVersion'

// 云端没有时必须保留本机副本、并补推给云端的文档。
// 忽略清单是**团队共识**（春节没出库）：任何一台设备清空重灌种子都会写上它，
// 但只要云端还没有这份文档，别的端一拉就会被整体清空成「没有忽略」。
const LOCAL_ONLY_DOC_KEYS = ['salesLedgerIgnore']

// 未推完的改动落本机：断网 / 关浏览器都不丢。
// 只存"小"操作（需安排、草稿、订单、设置这些结构化数据）；
// 快照与明细湖是几 MB 的 base64，塞不进 localStorage，也不该塞——
// 它们只在导入那几秒出现，导入本身要用户在线等待，失败会明确报错再导一次。
const QUEUE_KEY = 'kucunyujing.pendingOps'
const QUEUE_MAX_CHARS = 1500000
const QUEUE_OP_MAX_CHARS = 200000

// 网络错误的重试窗口：不按次数丢，按时间丢。
// 原来"失败 3 次就放弃"在断网时会直接抹掉用户的编辑，这是不可接受的。
const RETRY_WINDOW_MS = 10 * 60 * 1000
const RETRY_DELAY_MS = 5000

// 这些是"服务器看懂了但拒绝"的错误（数据非法、越权、字段不存在），重试没有意义。
const CLIENT_ERROR =
  /invalid input syntax|null value in column|violates|syntax error|does not exist|permission denied|cannot cast|out of range|value too long|duplicate key|not a team member/i

function errorText(error) {
  return String(error?.message || error || '')
}

// 判断是否值得重试。默认重试：宁可多重试几次，也不要静默丢用户的改动。
function isRetryable(error) {
  const message = errorText(error)
  if (CLIENT_ERROR.test(message)) return false
  const status = Number(error?.status ?? error?.statusCode ?? error?.code)
  if (Number.isFinite(status) && status >= 400 && status < 500) {
    return status === 408 || status === 429
  }
  return true
}

function readVersionMarker() {
  try {
    return Number(window.sessionStorage.getItem(VERSION_KEY) ?? 0) || 0
  } catch {
    return 0
  }
}

function writeVersionMarker(version) {
  try {
    window.sessionStorage.setItem(VERSION_KEY, String(version))
  } catch {
    // 隐私模式忽略
  }
}

// 把还没推上去的改动存到 localStorage，避免断网 / 误关页面时丢失。
function persistQueue() {
  try {
    const small = queue.filter(
      (op) => op.kind !== 'snapshot' && op.kind !== 'shard' && JSON.stringify(op).length <= QUEUE_OP_MAX_CHARS,
    )
    if (!small.length) {
      window.localStorage.removeItem(QUEUE_KEY)
      return
    }
    const text = JSON.stringify(small)
    if (text.length > QUEUE_MAX_CHARS) return
    window.localStorage.setItem(QUEUE_KEY, text)
  } catch {
    // 配额不足 / 隐私模式：放弃持久化，但队列仍在内存里，本次会话照样会重试
  }
}

// 启动时把上次没推完的改动接回来，排在队列最前面（保持先后顺序）。
function restoreQueue() {
  try {
    const raw = window.localStorage.getItem(QUEUE_KEY)
    if (!raw) return 0
    window.localStorage.removeItem(QUEUE_KEY)
    const ops = JSON.parse(raw)
    if (!Array.isArray(ops) || !ops.length) return 0
    queue = [...ops, ...queue]
    return ops.length
  } catch {
    return 0
  }
}

let suppressPush = 0
let queue = []
let flushTimer = 0
let flushing = false
// 离线时的退避点：到了这个时间才允许再试，避免每 2 秒轮询都在打同一个失败请求。
let retryAt = 0
let lastVersion = 0
let pollTimer = 0
let reloadPending = false
let session = null
let actor = ''
let actorName = ''

export function isSuppressingPush() {
  return suppressPush > 0 || !cloudEnabled
}

export async function withoutPush(fn) {
  suppressPush += 1
  try {
    return await fn()
  } finally {
    suppressPush -= 1
    // 抑制期间排队的用户操作，解除后补推。
    if (!isSuppressingPush() && queue.length) scheduleFlush(120)
  }
}

function toBase64(bytes) {
  if (!bytes) return ''
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < view.length; i += chunk) {
    binary += String.fromCharCode.apply(null, view.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function fromBase64(text) {
  const binary = atob(String(text ?? ''))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function unwrap({ data, error }) {
  if (error) throw error
  return data
}

// ---------------------------------------------------------------------------
// 身份
// ---------------------------------------------------------------------------

export async function getSession() {
  if (!cloudEnabled) return null
  // 身份来自本机账号（用户名），不再走 WorkBuddy OAuth：
  // 数据库按 updated_by 记录操作人，数据库访问用匿名角色。
  const account = readAccount()
  if (!account) return null
  session = account
  actor = account.name
  actorName = account.name
  return account
}

export function currentActor() {
  return actorName || '未登记'
}

// 成员表只服务于旧的 WorkBuddy 登录体系；现在按用户名记账，不需要登记。
export async function ensureMember() {
  return undefined
}

// ---------------------------------------------------------------------------
// 推送队列：按 op 类型分发到对应 RPC
// ---------------------------------------------------------------------------

// 推送调度只有一个入口。定时器回调里必须先把 flushTimer 归零，
// 否则它留下一个永不为 0 的旧 id，后续 enqueue 全部不会再排推送
// （表现：每次加载后只有第一笔改动能同步，其余静默丢弃）。
function scheduleFlush(delay) {
  if (flushTimer) return
  flushTimer = window.setTimeout(() => {
    flushTimer = 0
    void flush()
  }, delay)
}

function enqueue(op) {
  if (!cloudEnabled) return
  // 注意：写入期间（例如正在从云端重建本地副本）不要丢弃用户的操作——
  // 之前这里 return 会把"恰好在这 1~2 秒内点下的删除"无声吞掉，云端永远收不到。
  queue.push(op)
  persistQueue()
  if (!isSuppressingPush()) scheduleFlush(120)
}

// 诊断：把"客户端到底有没有发出这次写入"记到云端，便于远程定位（失败静默，不递归）。
export function logDiag(kind, detail) {
  if (!cloudEnabled) return
  try {
    void cloud.database
      .rpc('kucun_diag_log', { p_who: actor || actorName || '?', p_kind: kind, p_detail: String(detail ?? '') })
      .catch(() => {})
  } catch {
    // 忽略
  }
}

async function pushOne(op) {
  switch (op.kind) {
    case 'plans':
      return Number(
        unwrap(
          await cloud.database.rpc('kucun_set_plans', {
            p_plans: op.plans ?? {},
            p_undo: op.undo ?? {},
            p_clear_skus: op.clearSkus ?? [],
            actor,
          }),
        ),
      )
    case 'drafts':
      return Number(
        unwrap(
          await cloud.database.rpc('kucun_set_drafts', {
            p_sku: op.sku,
            p_entries: op.entries,
            actor,
          }),
        ),
      )
    case 'orders':
      return Number(
        unwrap(
          await cloud.database.rpc('kucun_patch_orders', {
            p_updates: op.updates ?? [],
            p_delete_ids: op.deleteIds ?? [],
            actor,
          }),
        ),
      )
    case 'submit':
      return Number(
        unwrap(
          await cloud.database.rpc('kucun_submit_order', {
            p_orders: op.orders ?? [],
            p_skus: op.skus ?? [],
            actor,
          }),
        ),
      )
    case 'snapshot': {
      const record = op.record ?? {}
      const id = String(record.id ?? '')
      if (!id) return 0
      // 二进制内容分片上传（先清旧分片，再逐片写），元数据最后写一次并自增版本号。
      unwrap(await cloud.database.rpc('kucun_blob_begin', { p_kind: 'snapshot', p_id: id, actor }))
      const text = String(record.bytes ?? '')
      for (let offset = 0, seq = 0; offset < text.length; offset += BLOB_CHUNK, seq += 1) {
        unwrap(
          await cloud.database.rpc('kucun_blob_chunk', {
            p_kind: 'snapshot',
            p_id: id,
            p_seq: seq,
            p_chunk: text.slice(offset, offset + BLOB_CHUNK),
            actor,
          }),
        )
      }
      return Number(
        unwrap(
          await cloud.database.rpc('kucun_batch', {
            ops: [{ kind: 'snapshot', record: { ...record, bytes: '' } }],
            actor,
          }),
        ),
      )
    }
    case 'shard': {
      const record = op.record ?? {}
      const month = String(record.month ?? '')
      if (!month) return 0
      unwrap(await cloud.database.rpc('kucun_blob_begin', { p_kind: 'shard', p_id: month, actor }))
      const text = String(record.rows ?? '')
      for (let offset = 0, seq = 0; offset < text.length; offset += BLOB_CHUNK, seq += 1) {
        unwrap(
          await cloud.database.rpc('kucun_blob_chunk', {
            p_kind: 'shard',
            p_id: month,
            p_seq: seq,
            p_chunk: text.slice(offset, offset + BLOB_CHUNK),
            actor,
          }),
        )
      }
      return Number(
        unwrap(
          await cloud.database.rpc('kucun_batch', {
            ops: [{ kind: 'shard', record: { ...record, rows: '' } }],
            actor,
          }),
        ),
      )
    }
    case 'active_snapshot':
      return Number(unwrap(await cloud.database.rpc('kucun_set_snapshot', { p_id: op.id, actor })))
    case 'kv':
    case 'delete_kv':
    case 'delete_snapshot':
    case 'delete_shard':
    case 'clear_shards':
    case 'clear_all':
      return Number(unwrap(await cloud.database.rpc('kucun_batch', { ops: [op], actor })))
    default:
      return 0
  }
}

async function flush() {
  if (!cloudEnabled || flushing || !queue.length) return
  if (retryAt && Date.now() < retryAt) return
  if (!actor) await getSession()
  if (!actor) {
    logDiag('no-actor', `queue=${queue.length}`)
    return
  }
  flushing = true
  const ops = queue.splice(0)
  let version = 0
  let offline = false
  try {
    for (const op of ops) {
      try {
        version = Math.max(version, await pushOne(op))
        if (op.kind === 'orders' && (op.deleteIds ?? []).length) {
          logDiag('orders-ok', `deleted ${(op.deleteIds ?? []).join(',')}`)
        }
      } catch (error) {
        const message = errorText(error)

        // ① 服务器明确拒绝（数据非法 / 越权）：重试没用，丢弃并说清楚是哪一类。
        if (!isRetryable(error)) {
          console.error('云端拒绝这一项，已跳过', op.kind, error)
          logDiag(`reject:${op.kind}`, message)
          showSyncStatus(`有一项改动被服务器拒绝（${op.kind}），已跳过，请检查数据后重做`, true)
          continue
        }

        // ② 网络类错误：绝不丢弃。按时间窗持续重试，期间改动同时存在内存与 localStorage。
        const since = Number(op.failedSince ?? Date.now())
        if (Date.now() - since > RETRY_WINDOW_MS) {
          console.error('离线超过重试窗口，放弃这一项', op.kind, error)
          logDiag(`offline-drop:${op.kind}`, message)
          showSyncStatus(
            `离线超过 ${Math.round(RETRY_WINDOW_MS / 60000)} 分钟，「${op.kind}」未能同步，请联网后重做这一项`,
            true,
          )
          continue
        }
        offline = true
        if (!op.failedSince) logDiag(`retry:${op.kind}`, message)
        queue.push({ ...op, failedSince: since, attempts: Number(op.attempts ?? 0) + 1 })
      }
    }
    if (version > lastVersion) {
      lastVersion = version
      writeVersionMarker(lastVersion)
    }
  } finally {
    flushing = false
    persistQueue()
    if (offline) {
      retryAt = Date.now() + RETRY_DELAY_MS
      showSyncStatus('离线：改动已暂存本机，联网后会自动补推', false)
    } else if (!queue.length) {
      retryAt = 0
      clearSyncStatus()
    }
    if (queue.length) scheduleFlush(offline ? RETRY_DELAY_MS : 300)
  }
  return queue.length === 0
}

// ---- 面向 repo.js 的通用推送（设置 / 导入状态 / 快照 / 明细湖） ----

export function pushKV(scope, key, value) {
  // workspace / purchaseOrders 有细粒度专用通道，不应从这里整份覆盖。
  if (scope === 'meta' && key === 'workspace') return
  if (scope === 'documents' && key === 'purchaseOrders') return
  enqueue({ kind: 'kv', scope, key, value })
}

export function pushKVDelete(scope, key) {
  enqueue({ kind: 'delete_kv', scope, key })
}

export function pushSnapshot(record) {
  enqueue({ kind: 'snapshot', record: { ...record, bytes: toBase64(record.bytes) } })
}

// 当前使用中的快照指针。它不在 plans 细粒度表里，必须单独推，否则别人（以及刷新后的自己）
// 不知道要用哪份快照，只能退回种子数据。
export function pushActiveSnapshot(id) {
  if (!cloudEnabled) return
  enqueue({ kind: 'active_snapshot', id: id ?? null })
}

export function pushSnapshotDelete(id) {
  enqueue({ kind: 'delete_snapshot', id })
}

export function pushShard(record) {
  enqueue({ kind: 'shard', record: { ...record, rows: toBase64(record.rows) } })
}

export function pushShardDelete(month) {
  enqueue({ kind: 'delete_shard', month })
}

export function pushClearShards() {
  enqueue({ kind: 'clear_shards' })
}

export function pushSetting(key, value) {
  pushKV('settings', key, value)
}

export function pushClearAll() {
  enqueue({ kind: 'clear_all' })
}

// ---- 面向业务动作的细粒度推送 ----

// 采纳 / 撤销需安排：plans 与 undoHistory 一次事务写入，按 skuId 定位。
export function pushPlans(plans, undo, clearSkus = []) {
  if (!cloudEnabled) return
  enqueue({ kind: 'plans', plans, undo, clearSkus })
}

// 草稿编辑：按 skuId 覆盖；entries 为空表示删除该 SKU 草稿。
export function pushDrafts(skuId, entries) {
  if (!cloudEnabled) return
  enqueue({ kind: 'drafts', sku: skuId, entries })
}

// 订单增删改 / 到货：按订单 id 更新或删除。
export function pushOrders(updates = [], deleteIds = []) {
  if (!cloudEnabled) return
  if (deleteIds.length) logDiag('orders-delete', `enqueue ${deleteIds.join(',')}`)
  enqueue({ kind: 'orders', updates, deleteIds })
}

// 确认下单：订单流水 + 删草稿 + 清 plans/undoHistory，服务端一次事务完成。
export function pushSubmitOrder(orders, skuIds) {
  if (!cloudEnabled) return
  enqueue({ kind: 'submit', orders, skus: skuIds })
}

export async function flushNow() {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = 0
  }
  await flush()
  return queue.length === 0
}

// ---------------------------------------------------------------------------
// 拉取与刷新
// ---------------------------------------------------------------------------

function canReload() {
  // 只在有弹窗挡着的时候让路——刷新会把正在编辑的弹窗抽走。
  // 注意：不要因为输入框聚焦就不刷新。之前那样写，用户点过「查找」输入框后
  // 这个账号就再也不会同步了（表现为别人下的单永远看不到）。
  const overlay = document.querySelector('.el-overlay')
  if (overlay && overlay.getClientRects().length > 0) return false
  return true
}

async function reloadFromCloud() {
  if (queue.length) logDiag('reload-drop', `queue=${queue.length}`)
  queue = [] // 未推完的本地改动丢弃，以云端为准
  persistQueue()
  const [kvs, state, snapshots, shards, blobs] = await Promise.all([
    unwrap(await cloud.database.from('kucun_kv').select('*')),
    unwrap(await cloud.database.rpc('kucun_read_state')),
    unwrap(await cloud.database.from('kucun_snapshots').select('*')),
    unwrap(await cloud.database.from('kucun_shards').select('*')),
    unwrap(await cloud.database.from('kucun_blobs').select('kind,id,seq,chunk')),
  ])

  // 分片按 (kind, id) 归组后按 seq 拼回原始 base64。
  const blobGroups = new Map()
  for (const row of blobs ?? []) {
    const key = `${row.kind}:${row.id}`
    const list = blobGroups.get(key)
    if (list) list.push(row)
    else blobGroups.set(key, [row])
  }
  const readBlob = (kind, id) => {
    const list = blobGroups.get(`${kind}:${id}`)
    if (!list) return null
    return list
      .slice()
      .sort((a, b) => Number(a.seq) - Number(b.seq))
      .map((row) => row.chunk)
      .join('')
  }

  // documents 会被整体清空重建。云端没有的文档不能连本机那份一起丢：
  // 最典型的是「缺天忽略清单」—— 春节那 14 天如果只在清空过的那台设备上有，
  // 别的端一拉就变回「缺 21 天」（实测差异正好是 14 天）。留下来并补推给云端。
  const keepLocalDocs = []
  for (const key of LOCAL_ONLY_DOC_KEYS) {
    const hasCloud = (kvs ?? []).some((row) => row.scope === 'documents' && row.key === key)
    if (hasCloud) continue
    const local = await dbGet(STORE_DOCUMENTS, key)
    if (local?.value) keepLocalDocs.push(local)
  }

  await withoutPush(async () => {
    await Promise.all([dbClear(STORE_META), dbClear(STORE_DOCUMENTS)])
    // 云端没有的那几份文档，清空后立刻写回本机，并补推让其它端也拿到。
    for (const row of keepLocalDocs) {
      await dbPut(STORE_DOCUMENTS, row)
      pushKV('documents', row.key, row.value)
    }
    // 云端一份快照都没有时，不要把本机已有的快照删掉——那通常意味着「本机导了但没传上去」，
    // 清掉就等于把唯一一份数据销毁了。指针为空时页面不会用它，留着无害。
    if ((snapshots ?? []).length > 0) await dbClear(STORE_SNAPSHOTS)
    // 明细湖不清空，按月份合并（见下方 shards 循环）：无条件清空会把内置种子一起抹掉，
    // 云端只有几个月真实数据时，清空本机后日历就只剩那几个月。
    for (const row of kvs ?? []) {
      if (row.scope === 'settings' && SETTINGS_KEYS.includes(row.key)) {
        try {
          window.localStorage.setItem(row.key, JSON.stringify(row.value))
        } catch {
          // 忽略
        }
      } else if (row.scope === 'meta' && row.key === 'workspace') {
        // workspace 的 activeSnapshotId 保留，plans / undoHistory 由细粒度表重建。
        await dbPut(STORE_META, {
          key: 'workspace',
          value: {
            activeSnapshotId: row.value?.activeSnapshotId ?? null,
            plans: state?.workspace?.plans ?? {},
            undoHistory: state?.workspace?.undoHistory ?? {},
            updatedAt: new Date().toISOString(),
          },
          updatedAt: row.updated_at ?? null,
        })
      } else if (row.scope === 'documents' && row.key === 'purchaseOrders') {
        await dbPut(STORE_DOCUMENTS, {
          key: 'purchaseOrders',
          value: {
            version: row.value?.version ?? 2,
            orders: state?.orders ?? [],
            drafts: state?.drafts ?? {},
            // 必须打上"本次拉取时间"：启动时 bootstrap 会拿这个时间戳和 localStorage 里的旧缓存比新旧，
            // 留 null 就会被几十秒前的旧缓存判为更旧，从而把刚拉下来的云端订单整份覆盖回去。
            updatedAt: new Date().toISOString(),
          },
          updatedAt: row.updated_at ?? null,
        })
      } else if (row.scope === 'meta' || row.scope === 'documents') {
        await dbPut(row.scope === 'meta' ? STORE_META : STORE_DOCUMENTS, {
          key: row.key,
          value: row.value,
          updatedAt: row.updated_at ?? null,
        })
      }
    }
    // 若云端还没有 workspace / purchaseOrders 文档，也要把细粒度状态写进去。
    const hasWorkspace = (kvs ?? []).some((r) => r.scope === 'meta' && r.key === 'workspace')
    if (!hasWorkspace) {
      await dbPut(STORE_META, {
        key: 'workspace',
        value: {
          activeSnapshotId: null,
          plans: state?.workspace?.plans ?? {},
          undoHistory: state?.workspace?.undoHistory ?? {},
          updatedAt: new Date().toISOString(),
        },
        updatedAt: new Date().toISOString(),
      })
    }
    const hasOrders = (kvs ?? []).some((r) => r.scope === 'documents' && r.key === 'purchaseOrders')
    if (!hasOrders) {
      await dbPut(STORE_DOCUMENTS, {
        key: 'purchaseOrders',
        value: {
          version: 2,
          orders: state?.orders ?? [],
          drafts: state?.drafts ?? {},
          updatedAt: new Date().toISOString(),
        },
        updatedAt: new Date().toISOString(),
      })
    }
    for (const row of snapshots ?? []) {
      // 快照字节以分片形式存在 kucun_blobs；旧数据可能还留在 bytes 列，两者取其一。
      const raw = readBlob('snapshot', row.id) ?? row.bytes ?? ''
      await dbPut(STORE_SNAPSHOTS, {
        id: row.id,
        hash: row.hash,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        source: row.source,
        itemCount: row.item_count ?? 0,
        skuCount: row.sku_count ?? 0,
        saleSkuCount: row.sale_sku_count ?? 0,
        size: row.size ?? 0,
        bytes: fromBase64(raw),
      })
    }
    for (const row of shards ?? []) {
      const raw = readBlob('shard', row.month) ?? row.rows ?? ''
      await dbPut(STORE_SALES_LEDGER, {
        month: row.month,
        rows: fromBase64(raw),
        rowCount: row.row_count ?? 0,
        days: row.days ?? [],
        minDay: row.min_day ?? '',
        maxDay: row.max_day ?? '',
        bytes: row.bytes ?? 0,
        // 来源要跟着分片走：种子也上云了，界面要能区分「演示底稿」与「真实导入」。
        origin: row.origin === LEDGER_ORIGIN_SEED ? LEDGER_ORIGIN_SEED : LEDGER_ORIGIN_IMPORT,
        dirty: false,
        updatedAt: row.updated_at ?? null,
      })
    }
    // 明细湖按月份**合并**，不是整体覆盖：
    //   云端有的月 → 以云端为准（上面已 upsert）；
    //   云端没有的月 → 本机是种子就留着（演示底稿），本机是真实数据则跟随云端删除。
    const cloudMonths = new Set((shards ?? []).map((row) => row.month))
    const localEntries = ((await dbGetAll(STORE_SALES_LEDGER)) ?? []).map((record) => ({
      month: record?.month,
      origin: record?.origin,
    }))
    for (const month of monthsToDrop(localEntries, cloudMonths)) {
      await dbDelete(STORE_SALES_LEDGER, month)
    }
    // 云端有哪些月，就以云端为准重置队列（真实分片已对齐，没有「待上传」这回事）；
    // 云端一片都没有时不动队列 —— 那说明本机导了还没推上去，队列正是用来续传的。
    if ((shards ?? []).length) await writeLedgerQueue([])
    // 本机有、云端没有的种子月：这是「云端还缺底稿」的过渡态（种子刚上云那阵，
    // 或云端被清空过）。入队交给主线程补推，别在刷新前同步上传拖慢页面。
    // 只补 seed：真实分片云端没有就该删（上面 monthsToDrop），不能反向覆盖云端。
    const seedOnly = localEntries
      .filter((entry) => entry.month && entry.origin === LEDGER_ORIGIN_SEED && !cloudMonths.has(entry.month))
      .map((entry) => entry.month)
    if (seedOnly.length) await addLedgerQueueMonths(seedOnly)
    // 索引只是分片的派生缓存：分片刚落进来，就按本机分片重建一次索引。
    // 云端那份索引可能是旧导入方留下的（推送顺序上索引晚于分片），
    // 沿用它算「缺 N 天」就会出现「数据日跟上了、缺天数没跟上」。
    // 这里只写本机：各端各自重建，别为一份缓存互相抬版本号。
    try {
      await rebuildLedgerIndexLocal()
    } catch (error) {
      console.warn('按云端分片重建明细湖索引失败，本次按空湖处理', error)
    }
  })

  const version = unwrap(await cloud.database.from('kucun_version').select('version').eq('id', 1).maybeSingle())
  lastVersion = Number(version?.version ?? lastVersion)
  writeVersionMarker(lastVersion)
  // 刷新会重建视图组件，先把当前的筛选/展开/滚动存起来，启动时取回。
  saveInventoryViewState()
  window.location.reload()
}

let importBanner = null
let syncStatusEl = null
let reloadPendingSince = 0

function showSyncStatus(text, isError = false) {
  if (!syncStatusEl) {
    syncStatusEl = document.createElement('div')
    syncStatusEl.style.cssText =
      'position:fixed;bottom:14px;right:14px;z-index:99997;padding:6px 12px;border-radius:6px;font-size:12px;line-height:1.4;box-shadow:0 2px 8px rgba(0,0,0,.08);pointer-events:none'
    document.body.appendChild(syncStatusEl)
  }
  syncStatusEl.textContent = text
  syncStatusEl.style.background = isError ? '#fef0f0' : '#f4f4f5'
  syncStatusEl.style.border = `1px solid ${isError ? '#fbc4c4' : '#e9e9eb'}`
  syncStatusEl.style.color = isError ? '#c45656' : '#606266'
}

function clearSyncStatus() {
  syncStatusEl?.remove()
  syncStatusEl = null
}

function showImportBanner(name) {
  if (!name) {
    importBanner?.remove()
    importBanner = null
    return
  }
  if (!importBanner) {
    importBanner = document.createElement('div')
    importBanner.style.cssText =
      'position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:99998;padding:8px 18px;border-radius:6px;background:#fef0f0;border:1px solid #fbc4c4;color:#c45656;font-size:13px;box-shadow:0 2px 8px rgba(0,0,0,.06)'
    document.body.appendChild(importBanner)
  }
  importBanner.textContent = `${name} 正在导入数据，请稍候…`
}

// 有未推完的本地改动时不要刷新：刷新会清空推送队列，
// 上传中的快照 / 刚导入的文档会被丢掉。宁可晚几秒，也不能丢数据。
function pushBusy() {
  return flushing || queue.length > 0
}

async function poll() {
  if (!cloudEnabled || !actor) return
  try {
    const lock = unwrap(
      await cloud.database.from('kucun_import_lock').select('holder,holder_name,expires_at').eq('id', 1).maybeSingle(),
    )
    const active = lock?.holder && lock?.holder !== actor && new Date(lock.expires_at) > new Date()
    showImportBanner(active ? lock.holder_name : '')
    const row = unwrap(await cloud.database.from('kucun_version').select('version').eq('id', 1).maybeSingle())
    const remote = Number(row?.version ?? 0)
    if (remote > readVersionMarker()) {
      if (!reloadPending) reloadPendingSince = Date.now()
      reloadPending = true
      if (canReload() && !pushBusy()) {
        reloadPending = false
        clearSyncStatus()
        await reloadFromCloud()
        return
      }
      // 被弹窗或未推完的改动挡住超过 6 秒，明确告诉用户为什么还没更新。
      if (Date.now() - reloadPendingSince > 6000) {
        showSyncStatus('有新数据待同步：请先关闭当前弹窗')
      }
    } else {
      reloadPending = false
      clearSyncStatus()
    }
  } catch (error) {
    console.warn('轮询云端版本失败', error)
    showSyncStatus('与服务器连接异常，正在重试（检查网络后刷新）', true)
  }
}

// ---- 明细湖：待上传队列的续传与自愈 ----
let ledgerFlushAt = 0
let ledgerHealed = false

export function startPolling() {
  if (!cloudEnabled || pollTimer) return
  pollTimer = window.setInterval(() => {
    // 兜底：队列里有东西却没在推（例如定时器被系统节流丢掉），这里补一次。
    if (queue.length && !flushing) void flush()
    if (reloadPending && canReload() && !pushBusy()) {
      reloadPending = false
      clearSyncStatus()
      void reloadFromCloud()
      return
    }
    // 明细湖：待上传队列续传（队列空时只是一次本机小文档读，不联网）+ 空湖自愈。
    if (!ledgerHealed) void healLedgerQueue()
    if (Date.now() - ledgerFlushAt > 15000) {
      ledgerFlushAt = Date.now()
      void flushLedgerSoon()
    }
    void poll()
  }, 2000)
}

// 动态 import 避开 sync ↔ salesLedger 的静态循环（salesLedger 需要本文件的推送函数）
async function flushLedgerSoon() {
  try {
    const { flushLedgerQueue } = await import('../data/salesLedger.js')
    await flushLedgerQueue()
  } catch (error) {
    console.warn('补推明细湖失败，下次轮询继续', error)
  }
}

/**
 * 云端明细湖已经有哪几个月。
 *
 * 用途：把本机种子补成云端底稿时，只能补云端没有的月 ——
 * 已有月可能是别的端真实导入的数据，拿演示种子覆盖等于篡改。
 */
export async function listCloudLedgerMonths() {
  if (!cloudEnabled) return []
  try {
    const rows = unwrap(await cloud.database.from('kucun_shards').select('month'))
    return (rows ?? []).map((row) => row.month).filter(Boolean)
  } catch (error) {
    console.warn('读取云端明细湖月份失败', error)
    return []
  }
}

/**
 * 读一份云端文档。忽略清单这类「先看云端有什么、再决定写什么」的场景要用，
 * 直接 pushKV 会整份覆盖掉别人手动标记的忽略天。
 */
export async function readCloudDocument(key) {
  if (!cloudEnabled) return null
  try {
    const row = unwrap(
      await cloud.database
        .from('kucun_kv')
        .select('value')
        .eq('scope', 'documents')
        .eq('key', key)
        .maybeSingle(),
    )
    return row?.value ?? null
  } catch (error) {
    console.warn(`读取云端文档 ${key} 失败`, error)
    return null
  }
}

/**
 * 自愈：本机有、云端没有的月份补推上去。
 *
 * 旧版本在 Worker 里推送（那里没有 window，cloudEnabled 恒为 false），
 * 所以「导入过、但云端一片都没有」是常态；连内置种子也一样 —— 种子灌在
 * ledgerSeedWorker 里，结果只有清空过的那台设备有 16 个月，别的端只有零散几个月。
 *
 * 只补云端没有的月：云端已有的月可能是别的端真实导入的数据，
 * 用本机种子覆盖等于篡改。缺的月补齐后，各端的销售日历就收敛成同一份。
 */
async function healLedgerQueue() {
  if (!cloudEnabled || ledgerHealed) return
  ledgerHealed = true
  try {
    const rows = unwrap(await cloud.database.from('kucun_shards').select('month'))
    const cloudMonths = new Set((rows ?? []).map((row) => row.month))
    const { pushLedgerToCloud, readSalesLedgerSummary } = await import('../data/salesLedger.js')
    const summary = await readSalesLedgerSummary()
    const mine = summary.entries.map((entry) => entry.month).filter(Boolean)
    if (!mine.length) return
    const missing = mine.filter((month) => !cloudMonths.has(month))
    if (!missing.length) return
    logDiag('ledger-heal', `cloud ${cloudMonths.size} months, push ${missing.length}`)
    await addLedgerQueueMonths(missing)
    await pushLedgerToCloud({ months: missing, includeSeed: true })
  } catch (error) {
    console.warn('明细湖空湖自愈失败', error)
  }
}

// 云端空库时把本机数据作为种子推上去。
async function seedCloudFromLocal() {
  const [metas, documents, snapshots, shards] = await Promise.all([
    dbGetAll(STORE_META),
    dbGetAll(STORE_DOCUMENTS),
    dbGetAll(STORE_SNAPSHOTS),
    dbGetAll(STORE_SALES_LEDGER),
  ])
  const activeSnapshotId = (metas ?? []).find((row) => row.key === 'workspace')?.value?.activeSnapshotId ?? null
  const ops = []
  for (const row of metas ?? []) {
    if (row.key === 'workspace') {
      ops.push({
        kind: 'plans',
        plans: row.value?.plans ?? {},
        undo: row.value?.undoHistory ?? {},
        clearSkus: [],
      })
    } else {
      ops.push({ kind: 'kv', scope: 'meta', key: row.key, value: row.value })
    }
  }
  for (const row of documents ?? []) {
    if (row.key === 'purchaseOrders') {
      const orders = row.value?.orders ?? []
      const drafts = row.value?.drafts ?? {}
      if (orders.length) ops.push({ kind: 'orders', updates: orders, deleteIds: [] })
      for (const [skuId, entries] of Object.entries(drafts)) {
        ops.push({ kind: 'drafts', sku: skuId, entries })
      }
    } else {
      ops.push({ kind: 'kv', scope: 'documents', key: row.key, value: row.value })
    }
  }
  for (const row of snapshots ?? []) {
    ops.push({ kind: 'snapshot', record: { ...row, bytes: toBase64(row.bytes) } })
  }
  for (const row of shards ?? []) {
    ops.push({ kind: 'shard', record: { ...row, rows: toBase64(row.rows) } })
  }
  for (const key of SETTINGS_KEYS) {
    try {
      const raw = window.localStorage.getItem(key)
      if (raw) ops.push({ kind: 'kv', scope: 'settings', key, value: JSON.parse(raw) })
    } catch {
      // 忽略坏缓存
    }
  }
  if (!ops.length) return
  let version = 0
  for (const op of ops) version = Math.max(version, await pushOne(op))
  lastVersion = version
  writeVersionMarker(lastVersion)
}

// 本机有快照、云端却没有可用快照时，把本机这份补传上去。
// 用于修复「早先导入只推了文档、没推快照字节」的历史数据，避免用户白导一次。
async function ensureCloudSnapshot() {
  const meta = await dbGet(STORE_META, 'workspace')
  const localId = meta?.value?.activeSnapshotId
  if (!localId) return false
  const pointer = unwrap(
    await cloud.database
      .from('kucun_kv')
      .select('value')
      .eq('scope', 'meta')
      .eq('key', 'workspace')
      .maybeSingle(),
  )
  const cloudId = pointer?.value?.activeSnapshotId ?? null
  if (cloudId) {
    const row = unwrap(
      await cloud.database.from('kucun_snapshots').select('id').eq('id', cloudId).maybeSingle(),
    )
    if (row?.id) return false // 云端已完整，无需补
  }
  const record = await dbGet(STORE_SNAPSHOTS, localId)
  if (!record?.bytes) return false
  // 走正常推送队列，让 flush 负责把版本标记推进到最新，避免自己触发的版本变化又被当成"别人的改动"。
  pushSnapshot(record)
  pushActiveSnapshot(localId)
  await flushNow()
  return true
}

export async function initSync() {
  if (!cloudEnabled) return null
  await getSession()
  if (!session) return null
  await ensureMember()

  // 先把上次没推完的改动接回来并立即补推。
  // 必须放在读版本号之前：否则一旦判定"云端更新"就去 reload，
  // reload 会清空队列，这些改动就永久消失了。
  const restored = restoreQueue()
  if (restored) {
    logDiag('restore-queue', `ops=${restored}`)
    showSyncStatus(`有 ${restored} 项改动未同步，正在补推…`, false)
    await flushNow()
  }

  const row = unwrap(await cloud.database.from('kucun_version').select('version').eq('id', 1).maybeSingle())
  const remote = Number(row?.version ?? 0)
  const marker = readVersionMarker()
  lastVersion = remote
  logDiag('boot', `cloud=${remote} marker=${marker}`)

  if (remote === 0) {
    await seedCloudFromLocal()
    await flushNow()
    return session
  }
  // 补传本机快照（如果云端缺）——必须在 reload 之前，否则会把本机这份删掉。
  if (await ensureCloudSnapshot()) {
    await flushNow()
    return session
  }
  // 注意：这里刻意不再做"补推本机独有订单"。
  // 清理存储是合法的团队操作，而任何一台还留着旧本地副本的电脑一旦启动就把它推回云端，
  // 等于把刚清掉的数据全部复活——代价远大于它能救回的那点数据。
  if (remote > marker && !queue.length) {
    await reloadFromCloud()
    return session
  }
  writeVersionMarker(remote)
  await flushNow()
  return session
}

// ---------------------------------------------------------------------------
// 导入互斥与服务器时间
// ---------------------------------------------------------------------------

export async function acquireImportLock() {
  if (!cloudEnabled) return { ok: true }
  if (!actor) await ensureMember()
  const result = unwrap(
    await cloud.database.rpc('kucun_acquire_import', {
      actor,
      actor_name: currentActor(),
      seconds: 600,
    }),
  )
  return result ?? { ok: false }
}

export async function releaseImportLock() {
  if (!cloudEnabled) return
  await cloud.database.rpc('kucun_release_import', { actor })
}

export async function serverNow() {
  if (!cloudEnabled) return new Date().toISOString()
  return unwrap(await cloud.database.rpc('kucun_now'))
}
