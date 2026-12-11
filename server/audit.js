import { db } from './db.js'
import { env } from './env.js'

// 操作历史：只读、只按需取一页。审计量按年算是几十 MB，但绝不能整表下发。
// 关键词只搜 action / target_id / user_name —— detail_json 里是摘要，扫它意义不大还慢。

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

function dayStartIso(day) {
  return new Date(`${day}T00:00:00`).toISOString()
}

function dayEndIso(day) {
  return new Date(`${day}T23:59:59.999`).toISOString()
}

function parseDetail(raw) {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export function listAudit(options = {}) {
  const {
    from = '',
    to = '',
    userId = '',
    action = '',
    targetType = '',
    keyword = '',
    limit = DEFAULT_LIMIT,
    offset = 0,
    workspaceId = env.workspaceId,
  } = options

  const where = ['workspace_id = ?']
  const params = [workspaceId]

  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) {
    where.push('at >= ?')
    params.push(dayStartIso(from))
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    where.push('at <= ?')
    params.push(dayEndIso(to))
  }
  if (userId) {
    where.push('user_id = ?')
    params.push(userId)
  }
  if (action) {
    where.push('action = ?')
    params.push(action)
  }
  if (targetType) {
    where.push('target_type = ?')
    params.push(targetType)
  }
  const word = String(keyword ?? '').trim()
  if (word) {
    where.push('(action LIKE ? OR target_id LIKE ? OR user_name LIKE ?)')
    params.push(`%${word}%`, `%${word}%`, `%${word}%`)
  }

  const clause = where.join(' AND ')
  const size = Math.min(Math.max(Number(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT)
  const skip = Math.max(Number(offset) || 0, 0)

  const total = db.prepare(`SELECT COUNT(*) AS c FROM audit_log WHERE ${clause}`).get(...params)?.c ?? 0
  const items = db
    .prepare(
      `SELECT id, user_id, user_name, action, target_type, target_id, detail_json, ip, at
       FROM audit_log WHERE ${clause} ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, size, skip)
    .map((row) => ({
      id: row.id,
      userId: row.user_id ?? '',
      userName: row.user_name ?? '',
      action: row.action,
      targetType: row.target_type ?? '',
      targetId: row.target_id ?? '',
      detail: parseDetail(row.detail_json),
      ip: row.ip ?? '',
      at: row.at,
    }))

  return { items, total, limit: size, offset: skip, hasMore: skip + items.length < total }
}

/** 筛选下拉用的动作清单（按出现次数倒序，只给有记录的） */
export function auditActions(workspaceId = env.workspaceId) {
  return db
    .prepare(
      `SELECT action, COUNT(*) AS count FROM audit_log WHERE workspace_id = ?
       GROUP BY action ORDER BY count DESC, action`,
    )
    .all(workspaceId)
    .map((row) => ({ action: row.action, count: row.count ?? 0 }))
}

/** 保留策略：把早于 cutoff 的审计归档成 JSON 后从主表删除（保留登录类？一并归档） */
export function archiveAuditBefore(cutoffIso, workspaceId = env.workspaceId) {
  const rows = db
    .prepare('SELECT * FROM audit_log WHERE workspace_id = ? AND at < ? ORDER BY at')
    .all(workspaceId, cutoffIso)
  if (!rows.length) return { rows: [], removed: 0 }
  const items = rows.map((row) => ({
    id: row.id,
    userId: row.user_id ?? '',
    userName: row.user_name ?? '',
    action: row.action,
    targetType: row.target_type ?? '',
    targetId: row.target_id ?? '',
    detail: parseDetail(row.detail_json),
    ip: row.ip ?? '',
    at: row.at,
  }))
  db.prepare('DELETE FROM audit_log WHERE workspace_id = ? AND at < ?').run(workspaceId, cutoffIso)
  return { rows: items, removed: items.length }
}
