import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { db, nowIso, transaction } from './db.js'
import { env } from './env.js'
import { getWorkspace } from './store.js'

// 快照的三个写操作（步骤 6 补齐，之前只有导入能建快照）：
//   replaceActiveSnapshot  添加 SKU / 手动改库存 → 覆盖当前快照内容
//   activateSnapshot       历史快照切换
//   deleteSnapshot         裁剪旧快照（内置种子快照不允许删）

class SnapshotError extends Error {
  constructor(message, statusCode = 400, code = 'BAD_REQUEST') {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

function writeFileAtomic(target, bytes) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeFileSync(fd, bytes)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, target)
  return fs.statSync(target).size
}

/** 覆盖当前快照内容（快照 id 不变，只换文件与元信息） */
export function replaceActiveSnapshot(body, { workspaceId = env.workspaceId } = {}) {
  const workspace = getWorkspace()
  const id = workspace?.active_snapshot_id
  if (!id) throw new SnapshotError('当前没有激活的快照，请先导入一次', 409)

  const row = db.prepare('SELECT * FROM snapshots WHERE workspace_id = ? AND id = ?').get(workspaceId, id)
  if (!row) throw new SnapshotError('当前快照记录不存在', 404)
  if (!body?.bytesBase64) throw new SnapshotError('缺少快照内容')

  const bytes = Buffer.from(String(body.bytesBase64), 'base64')
  if (!bytes.length) throw new SnapshotError('快照内容为空')

  const absolute = path.join(env.dataDir, row.file_path)
  const size = writeFileAtomic(absolute, bytes)
  const at = nowIso()

  transaction(() => {
    db.prepare(
      `UPDATE snapshots SET hash = ?, size = ?, item_count = ?, sku_count = ?, sale_sku_count = ?, created_at = created_at
       WHERE workspace_id = ? AND id = ?`,
    ).run(
      String(body.hash ?? row.hash),
      size,
      Number(body.itemCount) || row.item_count || 0,
      Number(body.skuCount) || row.sku_count || 0,
      Number(body.saleSkuCount) || row.sale_sku_count || 0,
      workspaceId,
      id,
    )
    db.prepare(
      'UPDATE workspaces SET fact_version = fact_version + 1, updated_at = ? WHERE id = ?',
    ).run(at, workspaceId)
  })

  return { snapshotId: id, size, factVersion: getWorkspace()?.fact_version ?? 0, at }
}

/** 切到某一份历史快照 */
export function activateSnapshot(snapshotId, { workspaceId = env.workspaceId } = {}) {
  const id = String(snapshotId ?? '').trim()
  if (!id) throw new SnapshotError('缺少快照 id')
  const row = db.prepare('SELECT id FROM snapshots WHERE workspace_id = ? AND id = ?').get(workspaceId, id)
  if (!row) throw new SnapshotError('快照不存在或已被删除', 404)

  const at = nowIso()
  transaction(() => {
    db.prepare(
      'UPDATE workspaces SET active_snapshot_id = ?, fact_version = fact_version + 1, updated_at = ? WHERE id = ?',
    ).run(id, at, workspaceId)
  })
  return { snapshotId: id, factVersion: getWorkspace()?.fact_version ?? 0, at }
}

/** 删除快照（内置种子快照不允许删；正在使用的也不允许删） */
export function deleteSnapshot(snapshotId, { workspaceId = env.workspaceId } = {}) {
  const id = String(snapshotId ?? '').trim()
  if (!id) throw new SnapshotError('缺少快照 id')
  const row = db.prepare('SELECT * FROM snapshots WHERE workspace_id = ? AND id = ?').get(workspaceId, id)
  if (!row) return { deleted: false, reason: 'missing' }
  // 客户端裁剪旧快照时会连内置的一起传过来：直接跳过，不报错，免得整条导入链路失败
  if (row.source === 'seed') return { deleted: false, reason: 'builtin' }
  if (getWorkspace()?.active_snapshot_id === id) return { deleted: false, reason: 'active' }

  db.prepare('DELETE FROM snapshots WHERE workspace_id = ? AND id = ?').run(workspaceId, id)
  try {
    fs.unlinkSync(path.join(env.dataDir, row.file_path))
  } catch {
    // 文件不在就算了，启动时的孤儿清理会兜底
  }
  return { deleted: true, id }
}

export { SnapshotError }
