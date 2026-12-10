import {
  DOC_KEY_IMPORT_STATE,
  DOC_KEY_ORDERS,
  isIndexedDbAvailable,
  readDocument,
  readSnapshot,
  writeDocument,
  writeSnapshot,
} from './repo.js'
import { STORE_SALES_LEDGER, dbClear, dbGetAll, dbPut } from './db.js'
import { pushClearShards, pushDrafts, pushOrders, pushShard } from '@/cloud/sync.js'
import { flushWorkspace, getWorkspace, setWorkspaceRecord } from './persistence.js'
import {
  DOC_KEY_SALES_LEDGER_IGNORE,
  DOC_KEY_SALES_LEDGER_INDEX,
  DOC_KEY_SPLIT_SOURCE_SNAPSHOT,
  clearAll as clearLocalStore,
} from './indexedDbRepo.js'
import {
  readCleaningDictionaryOverride,
  writeCleaningDictionaryOverride,
} from './cleaningDictionary.js'
import { getSettings, saveSettings } from '@/purchase/persistence.js'
import { getConfig, getProfiles, saveProfiles } from '@/stocking/persistence.js'
import { loadManualSkus, saveManualSkus } from '@/stocking/manual.js'
import { loadHiddenSkus, saveHiddenSkus } from '@/stocking/hidden.js'

// 手动备份兜底：IndexedDB 只活在这一台电脑的这一个浏览器里，
// 清站点数据 / 换电脑前必须能导出成一份文件，再导入回来完整还原。
const APP_TAG = 'kucunyujing'
// v2：全量备份开始带销售明细湖（月分片 + 索引 + 忽略清单）与分表快照。
const TRANSFER_VERSION = 2

// 老版本用的是 localStorage：清空时一并清掉，避免「清完刷新又冒出来」。
const LEGACY_STORAGE_KEYS = [
  'purchase-settings:v1',
  'purchase-orders:v1',
  'stocking-config:v4',
  'stocking-manual:v1',
  'stocking-hidden:v1',
]

function toBase64(bytes) {
  let binary = ''
  const chunkSize = 0x8000
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunkSize))
  }
  return btoa(binary)
}

function fromBase64(text) {
  const binary = atob(String(text ?? ''))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

// 分表快照里的三张表各是一段 gzip 字节：JSON 里必须转 base64，
// 直接 JSON.stringify 会把 Uint8Array 变成 {"0":31,"1":139,…}，导入后解压必然失败。
function packSnapshotForJson(snapshot) {
  if (!snapshot?.sources) return snapshot ?? null
  const sources = {}
  for (const [label, bytes] of Object.entries(snapshot.sources)) {
    sources[label] = bytes ? toBase64(bytes) : null
  }
  return { ...snapshot, sources }
}

function unpackSnapshotFromJson(snapshot) {
  if (!snapshot?.sources) return snapshot ?? null
  const sources = {}
  for (const [label, value] of Object.entries(snapshot.sources)) {
    if (!value) continue
    sources[label] = typeof value === 'string' ? fromBase64(value) : new Uint8Array(value)
  }
  return { ...snapshot, sources }
}

function stamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
}

function downloadJson(fileName, value) {
  const blob = new Blob([JSON.stringify(value)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function exportAllData() {
  const workspace = getWorkspace()
  const snapshot = workspace.activeSnapshotId ? await readSnapshot(workspace.activeSnapshotId) : null
  // 明细湖分片本身已经是 gzip 字节，base64 一层就能装进 JSON（13 个月约 7–9 MB）。
  const ledgerShards = (await dbGetAll(STORE_SALES_LEDGER)).map((record) => ({
    ...record,
    rows: toBase64(record.rows ?? new Uint8Array()),
  }))
  const payload = {
    app: APP_TAG,
    version: TRANSFER_VERSION,
    exportedAt: new Date().toISOString(),
    workspace,
    snapshot: snapshot ? { ...snapshot, bytes: toBase64(snapshot.bytes ?? new Uint8Array()) } : null,
    orders: await readDocument(DOC_KEY_ORDERS),
    importState: await readDocument(DOC_KEY_IMPORT_STATE),
    purchaseSettings: getSettings(),
    stockingProfiles: getProfiles(),
    manualSkus: loadManualSkus(getConfig()),
    hiddenSkus: loadHiddenSkus(),
    cleaningDictionary: await readCleaningDictionaryOverride(),
    // 销售明细湖：分片 + 索引 + 忽略清单；没有湖时都是空数组 / null
    salesLedger: {
      shards: ledgerShards,
      index: await readDocument(DOC_KEY_SALES_LEDGER_INDEX),
      ignore: await readDocument(DOC_KEY_SALES_LEDGER_IGNORE),
    },
    splitSourceSnapshot: packSnapshotForJson(await readDocument(DOC_KEY_SPLIT_SOURCE_SNAPSHOT)),
  }
  downloadJson(`库存系统-全量数据-${stamp()}.json`, payload)
  return payload
}

export async function importAllData(text) {
  const payload = JSON.parse(text)
  if (payload?.app !== APP_TAG) throw new Error('不是本系统导出的数据文件')

  // 顺序要保证：方案文件 → 下单设置 → 手动清单（手动清单要按配置校验模式 id）。
  if (payload.stockingProfiles) await saveProfiles(payload.stockingProfiles)
  if (payload.purchaseSettings) await saveSettings(payload.purchaseSettings)
  if (payload.manualSkus) await saveManualSkus(payload.manualSkus, getConfig())
  if (payload.hiddenSkus) await saveHiddenSkus(payload.hiddenSkus)
  if (payload.cleaningDictionary) {
    await writeCleaningDictionaryOverride(payload.cleaningDictionary)
  }
  if (payload.orders) {
    await writeDocument(DOC_KEY_ORDERS, payload.orders)
    // 订单走细粒度表，writeDocument 的整份推送被短路了；不显式推一次，
    // 备份恢复就只恢复到这台机器，刷新后又被云端旧数据盖回去。
    if (Array.isArray(payload.orders.orders) && payload.orders.orders.length) {
      pushOrders(payload.orders.orders)
    }
    for (const [skuId, entries] of Object.entries(payload.orders.drafts ?? {})) {
      pushDrafts(skuId, entries)
    }
  }
  if (payload.importState) await writeDocument(DOC_KEY_IMPORT_STATE, payload.importState)

  // 明细湖：先清再写，避免旧分片残留（分片按月份为键，不清的话没被覆盖的月份会留着）。
  if (payload.salesLedger) {
    await dbClear(STORE_SALES_LEDGER)
    // 明细湖分片是直接写 IndexedDB 的，必须显式推云，否则恢复后只有本机有。
    if ((payload.salesLedger.shards ?? []).length) pushClearShards()
    for (const shard of payload.salesLedger.shards ?? []) {
      const record = { ...shard, rows: fromBase64(shard.rows) }
      await dbPut(STORE_SALES_LEDGER, record)
      pushShard(record)
    }
    if (payload.salesLedger.index) {
      await writeDocument(DOC_KEY_SALES_LEDGER_INDEX, payload.salesLedger.index)
    }
    if (payload.salesLedger.ignore) {
      await writeDocument(DOC_KEY_SALES_LEDGER_IGNORE, payload.salesLedger.ignore)
    }
  }
  if (payload.splitSourceSnapshot) {
    await writeDocument(
      DOC_KEY_SPLIT_SOURCE_SNAPSHOT,
      unpackSnapshotFromJson(payload.splitSourceSnapshot),
    )
  }

  if (payload.snapshot?.id) {
    await writeSnapshot({ ...payload.snapshot, bytes: fromBase64(payload.snapshot.bytes) })
  }
  if (payload.workspace) {
    setWorkspaceRecord(payload.workspace)
    await flushWorkspace()
  }
  return true
}

/**
 * 清空这台设备上的数据（设置里的「清除本机数据」）。
 *
 * 只清本机 IndexedDB，**绝不推 clear_all**：
 * 这个按钮的字面意思就是「把这台设备重置一下」，而云端是团队共享的真源。
 * 之前走 repo.clearAll（内含 pushClearAll）导致点一下就把云端的设置 / 分片 /
 * 快照 / 订单全删了 —— 其他端刷新后数据凭空消失，而且删掉的分片再也补不回来
 * （种子当时还在 Worker 里推不上去）。
 *
 * 清完刷新页面，启动流程会重新灌内置销售湖种子，并把种子/忽略清单补推到云端。
 */
export async function clearLocalData() {
  if (isIndexedDbAvailable()) await clearLocalStore()
  for (const key of LEGACY_STORAGE_KEYS) {
    try {
      window.localStorage.removeItem(key)
    } catch {
      // 隐私模式下 localStorage 可能不可用，忽略即可。
    }
  }
}
