import { db, nowIso, transaction } from './db.js'
import { env } from './env.js'

// 需安排（计划层）：按 SKU 一行，后写覆盖。
// 每次写入都给该 SKU 记一条 plan_undo（按用户），撤销只回退自己上一次的值，不跨用户共享撤销栈。

function newUndoId() {
  return `undo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function applyPlans({ plans, userId, userName, workspaceId = env.workspaceId }) {
  const entries = Object.entries(plans ?? {})
  const changed = {}
  const at = nowIso()

  transaction(() => {
    for (const [rawSku, rawQty] of entries) {
      const skuId = String(rawSku ?? '').trim()
      if (!skuId) continue
      const current = db
        .prepare('SELECT quantity FROM plans WHERE workspace_id = ? AND sku_id = ?')
        .get(workspaceId, skuId)
      const currentQty = current?.quantity ?? 0
      const qty = Number(rawQty)

      db.prepare(
        'INSERT INTO plan_undo (id, workspace_id, user_id, sku_id, previous_qty, at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(newUndoId(), workspaceId, userId ?? '', skuId, currentQty, at)

      if (!Number.isFinite(qty) || qty <= 0) {
        db.prepare('DELETE FROM plans WHERE workspace_id = ? AND sku_id = ?').run(workspaceId, skuId)
        changed[skuId] = 0
        continue
      }

      db.prepare(
        `INSERT INTO plans (workspace_id, sku_id, quantity, revision, updated_at, updated_by)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT(workspace_id, sku_id) DO UPDATE SET
           quantity = excluded.quantity,
           revision = plans.revision + 1,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      ).run(workspaceId, skuId, qty, at, userName || userId || null)
      changed[skuId] = qty
    }
  })

  return { changed, at }
}

/** 撤销某 SKU 上一次计划（限本人），返回回退后的计划量 */
export function undoPlan(skuId, userId, userName, workspaceId = env.workspaceId) {
  const key = String(skuId ?? '').trim()
  if (!key) throw Object.assign(new Error('缺少 SKU 标识'), { statusCode: 400 })

  const row = db
    .prepare(
      `SELECT * FROM plan_undo WHERE workspace_id = ? AND user_id = ? AND sku_id = ? AND used_at IS NULL
       ORDER BY at DESC, id DESC LIMIT 1`,
    )
    .get(workspaceId, userId ?? '', key)
  if (!row) throw Object.assign(new Error('没有可撤销的修改'), { statusCode: 409 })

  const at = nowIso()
  const previous = Number(row.previous_qty) || 0
  transaction(() => {
    db.prepare('UPDATE plan_undo SET used_at = ? WHERE id = ?').run(at, row.id)
    if (previous > 0) {
      db.prepare(
        `INSERT INTO plans (workspace_id, sku_id, quantity, revision, updated_at, updated_by)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT(workspace_id, sku_id) DO UPDATE SET
           quantity = excluded.quantity,
           revision = plans.revision + 1,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      ).run(workspaceId, key, previous, at, userName || userId || null)
    } else {
      db.prepare('DELETE FROM plans WHERE workspace_id = ? AND sku_id = ?').run(workspaceId, key)
    }
  })

  return { skuId: key, quantity: previous }
}
