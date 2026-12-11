import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

import { db, nowIso, transaction } from './db.js'
import { env, paths } from './env.js'
import { audit, getWorkspace } from './store.js'

// 导入提交（步骤 4）：一次请求 = 一份新事实层。
// 顺序刻意是「文件先落盘 → 再提交数据库」：
//   1) 快照 / 明细湖分片写到临时文件，fsync 后 rename（原子替换，不会读到半份）；
//   2) 一个 SQLite 事务里写快照元信息、分片索引、导入状态、分表快照、自动作废、fact_version+1；
//   3) 事务失败 → 删除这一轮新写的文件，数据库回到导入前。
// 任何一步失败都不会出现「数据库说导入了、文件却不在」或反过来的半份状态。

const LOCK_TTL_MS = 10 * 60 * 1000
const SNAPSHOT_ID = /^[A-Za-z0-9_-]{1,64}$/
const MONTH = /^\d{4}-\d{2}$/

class ImportError extends Error {
  constructor(message, statusCode = 400, code = 'BAD_REQUEST') {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

/** 写文件：临时文件 → fsync → rename，失败时清掉临时文件 */
export function writeFileAtomic(target, bytes) {
  ensureDir(path.dirname(target))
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

function removeQuietly(target) {
  try {
    fs.unlinkSync(target)
  } catch {
    // 文件不存在就算了
  }
}

function toBuffer(base64) {
  if (typeof base64 !== 'string' || !base64) throw new ImportError('缺少快照内容')
  const buffer = Buffer.from(base64, 'base64')
  if (!buffer.length) throw new ImportError('快照内容为空')
  return buffer
}

// ---------------------------------------------------------------------------
// 导入锁：同一时间只允许一个人导入，别人只读
// ---------------------------------------------------------------------------

export function readImportLock(workspaceId = env.workspaceId) {
  const row = db.prepare('SELECT * FROM import_locks WHERE workspace_id = ?').get(workspaceId)
  if (!row) return null
  const expiresAt = Date.parse(row.expires_at)
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    db.prepare('DELETE FROM import_locks WHERE workspace_id = ?').run(workspaceId)
    return null
  }
  return {
    ownerUserId: row.owner_user_id,
    ownerName: row.owner_name ?? '',
    startedAt: row.started_at,
    expiresAt: row.expires_at,
    phase: row.phase ?? '',
    progress: row.progress ?? 0,
  }
}

export function acquireImportLock({ userId, userName, workspaceId = env.workspaceId }) {
  const current = readImportLock(workspaceId)
  if (current && current.ownerUserId !== userId) {
    throw new ImportError(
      `${current.ownerName || '其他人'}正在导入（${current.startedAt}），请等 TA 完成后再导入`,
      409,
      'IMPORT_LOCKED',
    )
  }
  const at = nowIso()
  db.prepare(
    `INSERT INTO import_locks (workspace_id, owner_user_id, owner_name, started_at, expires_at, phase, progress)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET
       owner_user_id = excluded.owner_user_id, owner_name = excluded.owner_name,
       started_at = excluded.started_at, expires_at = excluded.expires_at,
       phase = excluded.phase, progress = excluded.progress`,
  ).run(
    workspaceId,
    userId ?? '',
    userName ?? '',
    at,
    new Date(Date.now() + LOCK_TTL_MS).toISOString(),
    'committing',
    1,
  )
}

export function releaseImportLock(workspaceId = env.workspaceId) {
  db.prepare('DELETE FROM import_locks WHERE workspace_id = ?').run(workspaceId)
}

// ---------------------------------------------------------------------------
// 提交
// ---------------------------------------------------------------------------

function ledgerEntryOf(month, rowCount, days, minDay, maxDay, bytes, updatedAt) {
  return { month, rowCount, days, minDay, maxDay, bytes, updatedAt }
}

// 湖里的行是数组（列顺序 = SALES_LEDGER_FIELDS：品名/颜色/单位/出库数量/做账日期/客户），
// 补导等场景也可能传对象。两种形状都要能取出日期。
const LEDGER_DAY_INDEX = 4

function rowDay(row) {
  if (Array.isArray(row)) return String(row[LEDGER_DAY_INDEX] ?? '').slice(0, 10)
  return String(row?.做账日期 ?? row?.dataDay ?? '').slice(0, 10)
}

export function summarizeRows(rows) {
  const days = new Set()
  let minDay = ''
  let maxDay = ''
  for (const row of rows) {
    const day = rowDay(row)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
    days.add(day)
    if (!minDay || day < minDay) minDay = day
    if (!maxDay || day > maxDay) maxDay = day
  }
  return { days: [...days].sort(), minDay, maxDay }
}

/**
 * 提交一次导入。body 结构（客户端 src/data/importCommit.js 生成）：
 * {
 *   idempotencyKey,
 *   snapshot: { hash, bytesBase64, itemCount, skuCount, saleSkuCount, source },
 *   ledger: { shards: [{ month, rows }], keepFrom },
 *   splitSource, importState, autoVoidOrderIds
 * }
 */
export function commitImport(body, { userId, userName, workspaceId = env.workspaceId }) {
  const snapshot = body?.snapshot ?? null
  const isLedgerOnly = !snapshot
  const hash = snapshot ? String(snapshot.hash ?? '').trim() : ''
  if (!isLedgerOnly && !hash) throw new ImportError('快照缺少内容哈希')
  if (isLedgerOnly && !Array.isArray(body?.ledger?.shards)) {
    throw new ImportError('既没有快照也没有明细湖分片')
  }

  const key = String(body?.idempotencyKey ?? '').trim()
  if (key) {
    const cached = db
      .prepare('SELECT response_json FROM idempotency_keys WHERE key = ? AND workspace_id = ?')
      .get(key, workspaceId)
    if (cached) return { ...JSON.parse(cached.response_json), replayed: true }
  }

  const shards = Array.isArray(body?.ledger?.shards) ? body.ledger.shards : []
  for (const shard of shards) {
    if (!MONTH.test(String(shard?.month ?? ''))) throw new ImportError(`分片月份非法：${shard?.month}`)
    if (!Array.isArray(shard.rows)) throw new ImportError(`分片 ${shard.month} 缺少行`)
  }
  const keepFrom = String(body?.ledger?.keepFrom ?? '').trim()
  if (keepFrom && !MONTH.test(keepFrom)) throw new ImportError('keepFrom 月份非法')

  acquireImportLock({ userId, userName, workspaceId })

  const writtenFiles = []
  const removedFiles = []
  try {
    // 1) 快照：命中同一内容哈希就复用，不重复占磁盘；只有分片（补导）时整段跳过
    const existing = isLedgerOnly
      ? null
      : db
          .prepare('SELECT * FROM snapshots WHERE workspace_id = ? AND hash = ? ORDER BY created_at DESC LIMIT 1')
          .get(workspaceId, hash)
    let snapshotId = existing?.id ?? ''
    let snapshotPath = existing?.file_path ?? ''
    let snapshotSize = existing?.size ?? 0
    const at = nowIso()

    // 手动保存（添加 SKU / 改库存）：覆盖当前快照而不是新建一条，
    // 走和导入完全相同的「文件 tmp→rename + 单事务 + 版本号」逻辑。
    const replaceTarget =
      !isLedgerOnly && body?.replaceActive === true
        ? db
            .prepare('SELECT * FROM snapshots WHERE workspace_id = ? AND id = ?')
            .get(workspaceId, getWorkspace()?.active_snapshot_id ?? '') ?? null
        : null
    if (replaceTarget) {
      snapshotId = replaceTarget.id
      snapshotPath = replaceTarget.file_path
      snapshotSize = replaceTarget.size ?? 0
    }

    if (!isLedgerOnly && (!existing || replaceTarget)) {
      if (!replaceTarget) {
        snapshotId = `snap-${crypto.randomBytes(9).toString('hex')}`
        snapshotPath = path.join('snapshots', `${snapshotId}.json.gz`)
      }
      const bytes = toBuffer(snapshot.bytesBase64)
      snapshotSize = writeFileAtomic(path.join(env.dataDir, snapshotPath), bytes)
      writtenFiles.push(path.join(env.dataDir, snapshotPath))
    }

    // 2) 明细湖分片
    const shardEntries = []
    for (const shard of shards) {
      const rows = shard.rows
      const gz = gzipSync(Buffer.from(JSON.stringify(rows), 'utf8'))
      const filePath = path.join('ledger', `${shard.month}.json.gz`)
      const absolute = path.join(env.dataDir, filePath)
      const size = writeFileAtomic(absolute, gz)
      writtenFiles.push(absolute)
      const { days, minDay, maxDay } = summarizeRows(rows)
      shardEntries.push({ ...ledgerEntryOf(shard.month, rows.length, days, minDay, maxDay, size, at), filePath })
    }

    // 3) 数据库事务
    const result = transaction(() => {
      if (replaceTarget) {
        // 覆盖当前快照：只更新内容元信息，id / created_at 不变
        db.prepare(
          `UPDATE snapshots SET hash = ?, size = ?, item_count = ?, sku_count = ?, sale_sku_count = ?
           WHERE workspace_id = ? AND id = ?`,
        ).run(
          hash,
          snapshotSize,
          Number(snapshot.itemCount) || 0,
          Number(snapshot.skuCount) || 0,
          Number(snapshot.saleSkuCount) || 0,
          workspaceId,
          replaceTarget.id,
        )
      } else if (!isLedgerOnly && !existing) {
        db.prepare(
          `INSERT INTO snapshots (id, workspace_id, hash, file_path, item_count, sku_count, sale_sku_count, size, source, created_at, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          snapshotId,
          workspaceId,
          hash,
          snapshotPath,
          Number(snapshot.itemCount) || 0,
          Number(snapshot.skuCount) || 0,
          Number(snapshot.saleSkuCount) || 0,
          snapshotSize,
          String(snapshot.source ?? 'import'),
          at,
          userName || userId || null,
        )
      }

      for (const entry of shardEntries) {
        db.prepare(
          `INSERT INTO ledger_shards (workspace_id, month, file_path, row_count, days_json, min_day, max_day, bytes, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(workspace_id, month) DO UPDATE SET
             file_path = excluded.file_path, row_count = excluded.row_count, days_json = excluded.days_json,
             min_day = excluded.min_day, max_day = excluded.max_day, bytes = excluded.bytes,
             updated_at = excluded.updated_at`,
        ).run(
          workspaceId,
          entry.month,
          entry.filePath,
          entry.rowCount,
          JSON.stringify(entry.days),
          entry.minDay,
          entry.maxDay,
          entry.bytes,
          entry.updatedAt,
        )
      }

      // 4) 裁剪更早的分片（存 16 个月）
      if (keepFrom) {
        const stale = db
          .prepare('SELECT month, file_path FROM ledger_shards WHERE workspace_id = ? AND month < ?')
          .all(workspaceId, keepFrom)
        for (const row of stale) {
          db.prepare('DELETE FROM ledger_shards WHERE workspace_id = ? AND month = ?').run(workspaceId, row.month)
          const absolute = path.join(env.dataDir, row.file_path)
          removeQuietly(absolute)
          removedFiles.push(absolute)
        }
      }

      // 5) 整份文档：导入状态 / 分表快照 / 湖索引
      const writeDoc = (docKey, value) => {
        db.prepare(
          `INSERT INTO documents (workspace_id, key, value_json, revision, updated_at, updated_by)
           VALUES (?, ?, ?, 1, ?, ?)
           ON CONFLICT(workspace_id, key) DO UPDATE SET
             value_json = excluded.value_json, revision = documents.revision + 1,
             updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        ).run(workspaceId, docKey, JSON.stringify(value ?? null), at, userId ?? null)
      }

      if (body.importState !== undefined) writeDoc('importState', body.importState)
      if (body.splitSource !== undefined) writeDoc('splitSourceSnapshot', body.splitSource)

      const allShards = db
        .prepare(
          `SELECT month, row_count, days_json, min_day, max_day, bytes, updated_at
           FROM ledger_shards WHERE workspace_id = ? ORDER BY month`,
        )
        .all(workspaceId)
      writeDoc('salesLedgerIndex', {
        version: 1,
        updatedAt: at,
        entries: allShards.map((row) => ({
          month: row.month,
          rowCount: row.row_count ?? 0,
          days: row.days_json ? JSON.parse(row.days_json) : [],
          minDay: row.min_day ?? '',
          maxDay: row.max_day ?? '',
          bytes: row.bytes ?? 0,
          updatedAt: row.updated_at,
        })),
      })

      // 6) 自动作废（导入时判定「昨日已下单没进排期」）
      const voidIds = (Array.isArray(body.autoVoidOrderIds) ? body.autoVoidOrderIds : []).filter(Boolean)
      let autoVoided = 0
      for (const orderId of voidIds) {
        const changed = db
          .prepare(
            `UPDATE orders SET status = 'cancelled', cancelled_at = ?, updated_at = ?, updated_by = ?
             WHERE workspace_id = ? AND id = ? AND status = 'active'`,
          )
          .run(at, at, userName || userId || null, workspaceId, orderId)
        autoVoided += changed.changes ?? 0
      }

      // 7) 工作区：切到新快照 + 事实版本 +1（只有分片时保留当前快照）
      db.prepare(
        `UPDATE workspaces SET active_snapshot_id = COALESCE(?, active_snapshot_id),
           fact_version = fact_version + 1, updated_at = ? WHERE id = ?`,
      ).run(isLedgerOnly ? null : snapshotId, at, workspaceId)
      const workspace = db.prepare('SELECT fact_version FROM workspaces WHERE id = ?').get(workspaceId)

      const response = {
        snapshotId,
        snapshotHash: hash,
        factVersion: workspace?.fact_version ?? 0,
        at,
        ledger: { entries: allShards.length },
        autoVoided,
      }
      if (key) {
        db.prepare(
          'INSERT OR REPLACE INTO idempotency_keys (key, workspace_id, response_json, created_at) VALUES (?, ?, ?, ?)',
        ).run(key, workspaceId, JSON.stringify(response), at)
      }
      return response
    })

    audit({
      userId,
      userName,
      action: 'import.commit',
      targetType: 'snapshot',
      targetId: result.snapshotId,
      detail: {
        dataDate: body?.importState?.dataDate ?? '',
        businessDate: body?.importState?.businessDate ?? '',
        shards: shardEntries.length,
        autoVoided: result.autoVoided,
        factVersion: result.factVersion,
      },
    })
    return result
  } catch (error) {
    // 事务已回滚：把这一轮新写的文件删掉，别留孤儿
    for (const file of writtenFiles) removeQuietly(file)
    throw error
  } finally {
    releaseImportLock(workspaceId)
  }
}

/** 启动时清理：数据库里没有记录的快照 / 分片文件（上次崩在写文件之后） */
export function cleanupOrphanFiles(workspaceId = env.workspaceId) {
  let removed = 0
  const snapshotFiles = new Set(
    db
      .prepare('SELECT file_path FROM snapshots WHERE workspace_id = ?')
      .all(workspaceId)
      .map((row) => row.file_path),
  )
  const shardFiles = new Set(
    db
      .prepare('SELECT file_path FROM ledger_shards WHERE workspace_id = ?')
      .all(workspaceId)
      .map((row) => row.file_path),
  )
  for (const dir of [paths.snapshots, paths.ledger]) {
    if (!fs.existsSync(dir)) continue
    const relativeDir = path.relative(env.dataDir, dir)
    for (const name of fs.readdirSync(dir)) {
      const relative = path.join(relativeDir, name)
      // 临时文件直接删；正式文件只有在数据库里没有记录时才删
      if (name.endsWith('.tmp')) {
        removeQuietly(path.join(dir, name))
        removed += 1
        continue
      }
      const known = dir === paths.snapshots ? snapshotFiles : shardFiles
      if (known.has(relative)) continue
      removeQuietly(path.join(dir, name))
      removed += 1
    }
  }
  return removed
}

export { ImportError, SNAPSHOT_ID }
