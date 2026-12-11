import fs from 'node:fs'
import path from 'node:path'

import { db, nowIso, transaction } from './db.js'
import { env, paths } from './env.js'

// 工作区与文档的统一读写：所有查询都带 workspace_id（本期只有一个，但表结构留着多租户的路）。

export function ensureDirs() {
  for (const dir of Object.values(paths)) fs.mkdirSync(dir, { recursive: true })
}

export function ensureWorkspace() {
  const existing = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(env.workspaceId)
  if (existing) return existing
  const at = nowIso()
  db.prepare(
    'INSERT INTO workspaces (id, name, fact_version, active_snapshot_id, created_at, updated_at) VALUES (?, ?, 0, NULL, ?, ?)',
  ).run(env.workspaceId, env.workspaceName, at, at)
  return db.prepare('SELECT * FROM workspaces WHERE id = ?').get(env.workspaceId)
}

export function getWorkspace() {
  return db.prepare('SELECT * FROM workspaces WHERE id = ?').get(env.workspaceId)
}

export function readDocument(key, workspaceId = env.workspaceId) {
  const row = db
    .prepare('SELECT value_json FROM documents WHERE workspace_id = ? AND key = ?')
    .get(workspaceId, key)
  if (!row) return null
  try {
    return JSON.parse(row.value_json)
  } catch {
    return null
  }
}

export function listDocuments(keys = null, workspaceId = env.workspaceId) {
  const rows = keys
    ? db
        .prepare(
          `SELECT key, value_json FROM documents WHERE workspace_id = ? AND key IN (${keys
            .map(() => '?')
            .join(',')})`,
        )
        .all(workspaceId, ...keys)
    : db.prepare('SELECT key, value_json FROM documents WHERE workspace_id = ?').all(workspaceId)
  const out = {}
  for (const row of rows) {
    try {
      out[row.key] = JSON.parse(row.value_json)
    } catch {
      out[row.key] = null
    }
  }
  return out
}

export function writeDocument(key, value, userId = null, workspaceId = env.workspaceId) {
  return transaction(() => {
    db.prepare(
      `INSERT INTO documents (workspace_id, key, value_json, revision, updated_at, updated_by)
       VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT(workspace_id, key) DO UPDATE SET
         value_json = excluded.value_json,
         revision = documents.revision + 1,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
    ).run(workspaceId, key, JSON.stringify(value ?? null), nowIso(), userId)
    return readDocument(key, workspaceId)
  })
}

export function listPlans(workspaceId = env.workspaceId) {
  const rows = db
    .prepare('SELECT sku_id, quantity, revision, updated_at, updated_by FROM plans WHERE workspace_id = ?')
    .all(workspaceId)
  const plans = {}
  const meta = {}
  for (const row of rows) {
    if (Number.isFinite(row.quantity) && row.quantity > 0) plans[row.sku_id] = row.quantity
    meta[row.sku_id] = { revision: row.revision, updatedAt: row.updated_at, updatedBy: row.updated_by }
  }
  return { plans, meta }
}

export function listSnapshots(workspaceId = env.workspaceId) {
  return db
    .prepare(
      `SELECT id, hash, item_count, sku_count, sale_sku_count, size, source, created_at, created_by
       FROM snapshots WHERE workspace_id = ? ORDER BY created_at DESC`,
    )
    .all(workspaceId)
    .map((row) => ({
      id: row.id,
      hash: row.hash,
      itemCount: row.item_count ?? 0,
      skuCount: row.sku_count ?? 0,
      saleSkuCount: row.sale_sku_count ?? 0,
      size: row.size ?? 0,
      source: row.source ?? 'import',
      createdAt: row.created_at,
      createdBy: row.created_by,
    }))
}

export function readSnapshotMeta(id, workspaceId = env.workspaceId) {
  return db
    .prepare('SELECT * FROM snapshots WHERE workspace_id = ? AND id = ?')
    .get(workspaceId, id)
}

export function listLedgerEntries(workspaceId = env.workspaceId) {
  return db
    .prepare(
      `SELECT month, file_path, row_count, days_json, min_day, max_day, bytes, updated_at
       FROM ledger_shards WHERE workspace_id = ? ORDER BY month`,
    )
    .all(workspaceId)
    .map((row) => ({
      month: row.month,
      filePath: row.file_path,
      rowCount: row.row_count ?? 0,
      days: row.days_json ? JSON.parse(row.days_json) : [],
      minDay: row.min_day ?? '',
      maxDay: row.max_day ?? '',
      bytes: row.bytes ?? 0,
      updatedAt: row.updated_at,
    }))
}

/** 写一条审计（失败不抛：审计不该把业务请求带崩） */
export function audit({ workspaceId = env.workspaceId, userId = null, userName = '', action, targetType = '', targetId = '', detail = null, ip = '' }) {
  try {
    db.prepare(
      `INSERT INTO audit_log (id, workspace_id, user_id, user_name, action, target_type, target_id, detail_json, ip, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `aud-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      workspaceId,
      userId,
      userName,
      action,
      targetType,
      targetId,
      detail ? JSON.stringify(detail) : null,
      ip,
      nowIso(),
    )
  } catch (error) {
    console.warn('写审计失败', error?.message ?? error)
  }
}

/** 清空工作区：导入数据 / 需安排 / 订单 / 文档 / 快照 / 明细湖全清，账号与会话保留。
 *  文件删掉、数据库一次事务提交；fact_version 抬一位让所有客户端重新拉一次空事实层。 */
export function resetWorkspace({ userId = null, userName = '', workspaceId = env.workspaceId } = {}) {
  const at = nowIso()
  transaction(() => {
    // order_receipts / order_revisions 由外键级联删除
    db.prepare('DELETE FROM orders WHERE workspace_id = ?').run(workspaceId)
    db.prepare('DELETE FROM order_drafts WHERE workspace_id = ?').run(workspaceId)
    db.prepare('DELETE FROM plans WHERE workspace_id = ?').run(workspaceId)
    db.prepare('DELETE FROM plan_undo WHERE workspace_id = ?').run(workspaceId)
    db.prepare('DELETE FROM documents WHERE workspace_id = ?').run(workspaceId)
    db.prepare('DELETE FROM snapshots WHERE workspace_id = ?').run(workspaceId)
    db.prepare('DELETE FROM ledger_shards WHERE workspace_id = ?').run(workspaceId)
    db.prepare('DELETE FROM import_locks WHERE workspace_id = ?').run(workspaceId)
    db.prepare('DELETE FROM idempotency_keys WHERE workspace_id = ?').run(workspaceId)
    // 记下「这次是人为清空」：内置种子只在首次空库时装一次，清空后重启不再装回来
    db.prepare(
      `INSERT OR REPLACE INTO documents (workspace_id, key, value_json, revision, updated_at, updated_by)
       VALUES (?, 'seedState', ?, 1, ?, ?)`,
    ).run(workspaceId, JSON.stringify({ clearedAt: at, by: userName || '' }), at, userId ?? null)
    db.prepare(
      'UPDATE workspaces SET active_snapshot_id = NULL, fact_version = fact_version + 1, updated_at = ? WHERE id = ?',
    ).run(at, workspaceId)
  })

  let files = 0
  for (const dir of [paths.snapshots, paths.ledger]) {
    if (!fs.existsSync(dir)) continue
    for (const name of fs.readdirSync(dir)) {
      if (name === '.gitkeep') continue
      try {
        fs.unlinkSync(path.join(dir, name))
        files += 1
      } catch {
        // 删不掉的文件留给启动时的孤儿清理
      }
    }
  }

  audit({ userId, userName, action: 'workspace.reset', targetType: 'workspace', targetId: workspaceId })
  const workspace = getWorkspace()
  return { ok: true, files, factVersion: workspace?.fact_version ?? 0, at }
}

/** 快照 / 分片文件的落点，并保证不逃出 dataDir */
export function resolveDataFile(relative) {
  const target = path.resolve(env.dataDir, relative)
  const root = path.resolve(env.dataDir)
  if (!target.startsWith(root + path.sep)) throw new Error('非法的数据文件路径')
  return target
}
