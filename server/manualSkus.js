import { db, nowIso } from './db.js'
import { env } from './env.js'

// 手工层（manual_skus）：手动添加的 SKU 按 skuId 单独存，和快照分离。
// 主面板 = 快照行 + 手工行（+ 需安排层），导入与切快照都不会动这一层。

class ManualSkuError extends Error {
  constructor(message, statusCode = 400, code = 'BAD_REQUEST') {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

export function listManualSkus(workspaceId = env.workspaceId) {
  try {
    return db
      .prepare(
        'SELECT sku_id, payload_json, created_at, updated_at, created_by FROM manual_skus WHERE workspace_id = ? ORDER BY created_at',
      )
      .all(workspaceId)
      .map((row) => ({
        ...JSON.parse(row.payload_json),
        skuId: row.sku_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        createdBy: row.created_by ?? '',
      }))
  } catch (error) {
    // 老库（迁移没跑到 0003）不应该让整份 bootstrap 500：手工层当空处理
    console.warn('读取手工层失败，按空处理', error?.message ?? error)
    return []
  }
}

export function upsertManualSku(item, { userId = null, userName = '', workspaceId = env.workspaceId } = {}) {
  const skuId = String(item?.skuId ?? '').trim()
  if (!skuId) throw new ManualSkuError('缺少 skuId')
  const payload = { ...item }
  delete payload.createdAt
  delete payload.updatedAt
  delete payload.createdBy

  const at = nowIso()
  const existing = db
    .prepare('SELECT created_at FROM manual_skus WHERE workspace_id = ? AND sku_id = ?')
    .get(workspaceId, skuId)
  db.prepare(
    `INSERT INTO manual_skus (workspace_id, sku_id, payload_json, created_at, updated_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, sku_id) DO UPDATE SET
       payload_json = excluded.payload_json, updated_at = excluded.updated_at, created_by = excluded.created_by`,
  ).run(
    workspaceId,
    skuId,
    JSON.stringify(payload),
    existing?.created_at ?? at,
    at,
    userName || userId || null,
  )
  return { skuId, created: !existing, at }
}

export function removeManualSku(skuId, { workspaceId = env.workspaceId } = {}) {
  const id = String(skuId ?? '').trim()
  if (!id) throw new ManualSkuError('缺少 skuId')
  const changed = db
    .prepare('DELETE FROM manual_skus WHERE workspace_id = ? AND sku_id = ?')
    .run(workspaceId, id)
  return { skuId: id, deleted: (changed.changes ?? 0) > 0 }
}

export { ManualSkuError }
