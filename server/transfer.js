import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'

import { listManualSkus } from './manualSkus.js'
import { composeOrdersDocument } from './orders.js'
import { db, nowIso, transaction } from './db.js'
import { env } from './env.js'
import { summarizeRows, writeFileAtomic } from './imports.js'
import { getWorkspace, listDocuments, listLedgerEntries, listPlans, readSnapshotMeta, resolveDataFile } from './store.js'

// 全量备份 / 恢复（步骤 6 §9 数据迁移）：文件格式与单机版「导出全部数据」完全一致（TRANSFER_VERSION = 2），
// 所以「单机版导出的 JSON 直接传到服务器恢复」「服务器导出的 JSON 在单机版导入回来」都能走通。
//
// 一致性：文件先落盘（fsync + rename），再一个事务替换全部业务表；事务失败数据库回到恢复前，
// 这一轮多写的快照 / 分片文件交给启动时的孤儿清理。

const APP_TAG = 'kucunyujing'
export const TRANSFER_VERSION = 2
const MONTH = /^\d{4}-\d{2}$/
const BATCH_CODE = /^PO-(\d{8})-(\d+)$/

// 单机版导出里这些字段就是 documents 的 key（同名直传，不用翻译）
const DOC_KEYS = [
  'importState',
  'purchaseSettings',
  'stockingProfiles',
  'manualSkus',
  'hiddenSkus',
  'cleaningDictionary',
  'salesLedgerIndex',
  'salesLedgerIgnore',
  'salesLedgerHolidays',
  'splitSourceSnapshot',
  'importDiff',
]

function bad(message) {
  return Object.assign(new Error(message), { statusCode: 400 })
}

function base64OfFile(relative) {
  const absolute = resolveDataFile(relative)
  if (!fs.existsSync(absolute)) return ''
  return fs.readFileSync(absolute).toString('base64')
}

/** 导出：与单机版 exportAllData() 同形 */
export function exportTransfer({ workspaceId = env.workspaceId } = {}) {
  const workspace = getWorkspace()
  const activeId = workspace?.active_snapshot_id ?? ''
  const meta = activeId ? readSnapshotMeta(activeId, workspaceId) : null
  const snapshot = meta
    ? {
        id: meta.id,
        hash: meta.hash,
        createdAt: meta.created_at,
        itemCount: meta.item_count ?? 0,
        skuCount: meta.sku_count ?? 0,
        saleSkuCount: meta.sale_sku_count ?? 0,
        source: meta.source ?? 'import',
        bytes: base64OfFile(meta.file_path),
      }
    : null

  const docs = listDocuments(null, workspaceId)
  const { plans } = listPlans(workspaceId)
  const undoHistory = {}
  for (const row of db
    .prepare(
      'SELECT sku_id, previous_qty, at FROM plan_undo WHERE workspace_id = ? AND used_at IS NULL ORDER BY at',
    )
    .all(workspaceId)) {
    undoHistory[row.sku_id] = { previousQty: row.previous_qty, at: row.at }
  }

  const shards = listLedgerEntries(workspaceId).map((entry) => ({
    month: entry.month,
    rowCount: entry.rowCount,
    days: entry.days,
    minDay: entry.minDay,
    maxDay: entry.maxDay,
    bytes: entry.bytes,
    updatedAt: entry.updatedAt,
    rows: base64OfFile(entry.filePath),
  }))

  return {
    app: APP_TAG,
    version: TRANSFER_VERSION,
    exportedAt: nowIso(),
    workspace: {
      activeSnapshotId: activeId || null,
      plans,
      undoHistory,
      updatedAt: workspace?.updated_at ?? null,
    },
    snapshot,
    orders: composeOrdersDocument(workspaceId),
    // 手工层（手动添加的 SKU）：单机版没有这一层，多一个字段单机版导入时会忽略；
    // 没有它的话「备份 → 恢复」会把手动加的 SKU 弄丢。
    manualSkuRows: listManualSkus(workspaceId),
    salesLedger: {
      shards,
      index: docs.salesLedgerIndex ?? null,
      ignore: docs.salesLedgerIgnore ?? null,
    },
    ...Object.fromEntries(DOC_KEYS.filter((key) => key !== 'salesLedgerIndex' && key !== 'salesLedgerIgnore').map((key) => [key, docs[key] ?? null])),
  }
}

function text(value) {
  return value === null || value === undefined ? '' : String(value)
}

function restoreOrders(document, workspaceId, at) {
  const orders = Array.isArray(document?.orders) ? document.orders : []
  const insertOrder = db.prepare(
    `INSERT INTO orders (id, workspace_id, batch_id, batch_code, sku_id, product, color, factory_id, factory_name,
       assignee, quantity, quantity_mode, vat_count, kg_per_vat, note, status, submitted_at, month,
       cancelled_at, updated_at, updated_by, revision)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const insertReceipt = db.prepare(
    `INSERT INTO order_receipts (id, order_id, qty, at, by, voided_at, restored_at, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const insertRevision = db.prepare(
    `INSERT INTO order_revisions (id, order_id, at, by, before_json, after_json, note)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  const batchSeq = new Map()

  for (const order of orders) {
    const id = text(order?.id).trim()
    if (!id) continue
    const batchId = text(order?.batchId) || id
    const batchCode = text(order?.batchCode)
    insertOrder.run(
      id,
      workspaceId,
      batchId,
      batchCode,
      text(order.skuId),
      text(order.product),
      text(order.color),
      text(order.factoryId),
      text(order.factoryName),
      text(order.assignee),
      Number(order.quantity) || 0,
      text(order.quantityMode) === 'vat' ? 'vat' : 'kg',
      order.vatCount === null || order.vatCount === undefined ? null : Number(order.vatCount),
      order.kgPerVat === null || order.kgPerVat === undefined ? null : Number(order.kgPerVat),
      text(order.note),
      text(order.status) || 'active',
      text(order.submittedAt) || at,
      text(order.month),
      order.cancelledAt ? text(order.cancelledAt) : null,
      text(order.updatedAt) || text(order.submittedAt) || at,
      text(order.updatedBy) || null,
      Number(order.revision) || 0,
    )
    for (const receipt of order.receipts ?? []) {
      if (!receipt?.id) continue
      insertReceipt.run(
        text(receipt.id),
        id,
        Number(receipt.qty) || 0,
        text(receipt.at) || at,
        text(receipt.by),
        receipt.voidedAt ? text(receipt.voidedAt) : null,
        receipt.restoredAt ? text(receipt.restoredAt) : null,
        text(receipt.note),
      )
    }
    for (const revision of order.revisions ?? []) {
      insertRevision.run(
        text(revision?.id) || `rev-${crypto.randomBytes(8).toString('hex')}`,
        id,
        text(revision?.at) || at,
        text(revision?.by),
        revision?.before === undefined ? null : JSON.stringify(revision.before),
        revision?.after === undefined ? null : JSON.stringify(revision.after),
        text(revision?.note),
      )
    }
    // 批次号按日重新对齐：恢复后同一天再下单不能撞号
    const matched = BATCH_CODE.exec(batchCode)
    if (matched) {
      const day = matched[1]
      const seq = Number(matched[2]) || 0
      batchSeq.set(day, Math.max(batchSeq.get(day) ?? 0, seq))
    }
  }

  const insertDraft = db.prepare(
    `INSERT INTO order_drafts (workspace_id, sku_id, entries_json, revision, updated_at, updated_by)
     VALUES (?, ?, ?, 0, ?, NULL)`,
  )
  for (const [skuId, entries] of Object.entries(document?.drafts ?? {})) {
    if (!Array.isArray(entries) || !entries.length) continue
    insertDraft.run(workspaceId, skuId, JSON.stringify(entries), at)
  }

  const upsertCounter = db.prepare(
    `INSERT INTO batch_counters (workspace_id, day, seq) VALUES (?, ?, ?)
     ON CONFLICT(workspace_id, day) DO UPDATE SET seq = MAX(batch_counters.seq, excluded.seq)`,
  )
  for (const [day, seq] of batchSeq) upsertCounter.run(workspaceId, day, seq)

  return { orders: orders.length, drafts: Object.keys(document?.drafts ?? {}).length }
}

/**
 * 恢复：整体替换业务数据（账号、会话、审计不动）。
 * 返回各层数量，供日志与界面核对。
 */
export function restoreTransfer(payload, { userId, userName, workspaceId = env.workspaceId } = {}) {
  if (!payload || typeof payload !== 'object') throw bad('备份内容不是 JSON 对象')
  if (payload.app !== APP_TAG) throw bad('不是本系统导出的数据文件')
  if (Number(payload.version) > TRANSFER_VERSION) throw bad('备份文件版本比服务器新，请先升级服务器')

  const at = nowIso()
  const writtenFiles = []

  let snapshotId = ''
  let snapshotPath = ''
  let snapshotHash = ''
  let snapshotSize = 0
  if (payload.snapshot?.bytes) {
    const bytes = Buffer.from(String(payload.snapshot.bytes), 'base64')
    if (!bytes.length) throw bad('备份里的快照内容为空')
    snapshotId = `snap-${crypto.randomBytes(9).toString('hex')}`
    snapshotPath = path.join('snapshots', `${snapshotId}.json.gz`)
    snapshotSize = writeFileAtomic(path.join(env.dataDir, snapshotPath), bytes)
    writtenFiles.push(path.join(env.dataDir, snapshotPath))
    snapshotHash =
      text(payload.snapshot.hash) ||
      crypto.createHash('sha256').update(gunzipQuiet(bytes) ?? bytes).digest('hex')
  }

  const shardEntries = []
  for (const shard of payload.salesLedger?.shards ?? []) {
    const month = text(shard?.month)
    if (!MONTH.test(month)) throw bad(`分片月份非法：${month}`)
    const gz = Buffer.from(String(shard?.rows ?? ''), 'base64')
    if (!gz.length) continue
    const raw = gunzipQuiet(gz)
    if (!raw) throw bad(`分片 ${month} 解压失败，备份文件可能已损坏`)
    let rows
    try {
      rows = JSON.parse(raw.toString('utf8'))
    } catch {
      throw bad(`分片 ${month} 不是合法的行数组`)
    }
    if (!Array.isArray(rows)) throw bad(`分片 ${month} 不是合法的行数组`)
    const filePath = path.join('ledger', `${month}.json.gz`)
    const size = writeFileAtomic(path.join(env.dataDir, filePath), gz)
    writtenFiles.push(path.join(env.dataDir, filePath))
    const summary = summarizeRows(rows)
    shardEntries.push({
      month,
      filePath,
      rowCount: rows.length,
      days: summary.days,
      minDay: summary.minDay,
      maxDay: summary.maxDay,
      bytes: size,
    })
  }

  const previousFiles = db
    .prepare("SELECT file_path FROM snapshots WHERE workspace_id = ? AND source != 'seed'")
    .all(workspaceId)
    .map((row) => row.file_path)
    .concat(
      db
        .prepare('SELECT file_path FROM ledger_shards WHERE workspace_id = ?')
        .all(workspaceId)
        .map((row) => row.file_path),
    )

  const counts = transaction(() => {
    // 业务数据整体替换；账号 / 会话 / 登录限流 / 审计 / 批次计数器一起清空
    for (const table of [
      'order_receipts',
      'order_revisions',
      'orders',
      'order_drafts',
      'plans',
      'plan_undo',
      'documents',
      'snapshots',
      'ledger_shards',
      'import_locks',
      'idempotency_keys',
      'batch_counters',
      'manual_skus',
    ]) {
      if (table === 'order_receipts' || table === 'order_revisions') {
        db.prepare(
          `DELETE FROM ${table} WHERE order_id IN (SELECT id FROM orders WHERE workspace_id = ?)`,
        ).run(workspaceId)
        continue
      }
      if (table === 'batch_counters') {
        db.prepare('DELETE FROM batch_counters WHERE workspace_id = ?').run(workspaceId)
        continue
      }
      if (table === 'snapshots') {
        // 内置种子快照永远留着（列表第一位、不可删），只清掉导入产生的快照
        db.prepare("DELETE FROM snapshots WHERE workspace_id = ? AND source != 'seed'").run(workspaceId)
        continue
      }
      db.prepare(`DELETE FROM ${table} WHERE workspace_id = ?`).run(workspaceId)
    }

    const docs = {}
    for (const key of DOC_KEYS) {
      // 湖索引与忽略清单在单机版备份里是 salesLedger 的子字段，兼容两种写法
      const value =
        payload[key] ??
        (key === 'salesLedgerIndex' ? payload.salesLedger?.index : undefined) ??
        (key === 'salesLedgerIgnore' ? payload.salesLedger?.ignore : undefined)
      if (value === undefined || value === null) continue
      docs[key] = value
      db.prepare(
        `INSERT INTO documents (workspace_id, key, value_json, revision, updated_at, updated_by)
         VALUES (?, ?, ?, 1, ?, ?)`,
      ).run(workspaceId, key, JSON.stringify(value), at, userId ?? null)
    }

    if (snapshotId) {
      db.prepare(
        `INSERT INTO snapshots (id, workspace_id, hash, file_path, item_count, sku_count, sale_sku_count, size, source, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        snapshotId,
        workspaceId,
        snapshotHash,
        snapshotPath,
        Number(payload.snapshot.itemCount) || 0,
        Number(payload.snapshot.skuCount) || 0,
        Number(payload.snapshot.saleSkuCount) || 0,
        snapshotSize,
        'import',
        text(payload.snapshot.createdAt) || at,
        userName || userId || null,
      )
    }

    for (const entry of shardEntries) {
      db.prepare(
        `INSERT INTO ledger_shards (workspace_id, month, file_path, row_count, days_json, min_day, max_day, bytes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        workspaceId,
        entry.month,
        entry.filePath,
        entry.rowCount,
        JSON.stringify(entry.days),
        entry.minDay,
        entry.maxDay,
        entry.bytes,
        at,
      )
    }

    const insertPlan = db.prepare(
      `INSERT INTO plans (workspace_id, sku_id, quantity, revision, updated_at, updated_by)
       VALUES (?, ?, ?, 1, ?, ?)`,
    )
    let planCount = 0
    for (const [skuId, quantity] of Object.entries(payload.workspace?.plans ?? {})) {
      const value = Number(quantity)
      if (!skuId || !Number.isFinite(value) || value <= 0) continue
      insertPlan.run(workspaceId, skuId, value, at, userName || userId || null)
      planCount += 1
    }

    const insertUndo = db.prepare(
      'INSERT INTO plan_undo (id, workspace_id, user_id, sku_id, previous_qty, at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    for (const [skuId, undo] of Object.entries(payload.workspace?.undoHistory ?? {})) {
      if (!skuId) continue
      insertUndo.run(
        `undo-${crypto.randomBytes(8).toString('hex')}`,
        workspaceId,
        userId ?? 'restore',
        skuId,
        Number(undo?.previousQty) || 0,
        text(undo?.at) || at,
      )
    }

    const orderCounts = restoreOrders(payload.orders, workspaceId, at)

    // 手工层：备份里有就整层替换（老备份没有这个字段就保持空）
    const insertManual = db.prepare(
      `INSERT INTO manual_skus (workspace_id, sku_id, payload_json, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    let manualCount = 0
    for (const item of Array.isArray(payload.manualSkuRows) ? payload.manualSkuRows : []) {
      const skuId = text(item?.skuId).trim()
      if (!skuId) continue
      const copy = { ...item }
      delete copy.skuId
      delete copy.createdAt
      delete copy.updatedAt
      delete copy.createdBy
      insertManual.run(
        workspaceId,
        skuId,
        JSON.stringify(copy),
        text(item.createdAt) || at,
        text(item.updatedAt) || at,
        text(item.createdBy) || null,
      )
      manualCount += 1
    }

    db.prepare(
      `UPDATE workspaces SET active_snapshot_id = ?, fact_version = fact_version + 1, updated_at = ? WHERE id = ?`,
    ).run(snapshotId || null, at, workspaceId)

    return {
      documents: Object.keys(docs).length,
      plans: planCount,
      orders: orderCounts.orders,
      drafts: orderCounts.drafts,
      manualSkus: manualCount,
      ledgerShards: shardEntries.length,
      snapshot: Boolean(snapshotId),
    }
  })

  // 提交成功后再删旧文件：中途失败不影响可回滚性
  const keep = new Set([snapshotPath, ...shardEntries.map((entry) => entry.filePath)].filter(Boolean))
  for (const relative of previousFiles) {
    if (!relative || keep.has(relative)) continue
    try {
      fs.unlinkSync(resolveDataFile(relative))
    } catch {
      // 删不掉留给孤儿清理
    }
  }

  return { ...counts, bytesWritten: writtenFiles.length }
}

function gunzipQuiet(buffer) {
  try {
    return gunzipSync(buffer)
  } catch {
    return null
  }
}
