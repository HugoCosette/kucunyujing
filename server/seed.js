import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { db, nowIso, transaction } from './db.js'
import { env } from './env.js'
import { getWorkspace } from './store.js'

// 服务端内置种子（步骤 5A）：把「导入一次真实数据」的产物（快照 + 明细湖分片 + 导入态）
// 打包成 server/seed/，空库启动或清空后自动装回去。
// 装种子 = 一次普通导入的结果，不重算口径、不改清洗与湖的逻辑。

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const SEED_DIR = path.join(HERE, 'seed')

function seedMetaPath() {
  return path.join(SEED_DIR, 'seed.json')
}

export function seedAvailable() {
  return fs.existsSync(seedMetaPath())
}

/** 工作区是不是「空的」：没快照、没分片、没导入态 */
export function isWorkspaceEmpty(workspaceId = env.workspaceId) {
  const workspace = getWorkspace()
  if (!workspace || workspace.active_snapshot_id) return false
  const count = (sql) => db.prepare(sql).get(workspaceId).c
  return (
    count('SELECT count(*) c FROM snapshots WHERE workspace_id = ?') === 0 &&
    count('SELECT count(*) c FROM ledger_shards WHERE workspace_id = ?') === 0 &&
    count("SELECT count(*) c FROM documents WHERE workspace_id = ? AND key = 'importState'") === 0
  )
}

function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.copyFileSync(from, to)
}

/** 把 server/seed/ 装进当前工作区；不是空库就跳过（绝不覆盖使用中的数据） */
/** 只装湖（种子湖 + 索引 + 忽略基线），不动快照。
 *  口径：销售明细湖最原始的状态就是「种子湖 + 忽略列表」，任何时候都不要空。 */
export function installSeedLake(workspaceId = env.workspaceId) {
  if (!seedAvailable()) return { installed: false, reason: 'no-seed' }
  const meta = JSON.parse(fs.readFileSync(seedMetaPath(), 'utf8'))
  const at = meta.capturedAt || nowIso()

  const shards = []
  for (const shard of meta.shards ?? []) {
    const rel = path.join('ledger', `${shard.month}.json.gz`)
    copyFile(path.join(SEED_DIR, 'ledger', `${shard.month}.json.gz`), path.join(env.dataDir, rel))
    shards.push({ ...shard, filePath: rel })
  }

  transaction(() => {
    for (const shard of shards) {
      db.prepare(
        `INSERT OR REPLACE INTO ledger_shards (workspace_id, month, file_path, row_count, days_json, min_day, max_day, bytes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        workspaceId,
        shard.month,
        shard.filePath,
        shard.rowCount ?? 0,
        JSON.stringify(shard.days ?? []),
        shard.minDay ?? '',
        shard.maxDay ?? '',
        shard.bytes ?? 0,
        at,
      )
    }
    db.prepare(
      `INSERT OR REPLACE INTO documents (workspace_id, key, value_json, revision, updated_at, updated_by)
       VALUES (?, 'salesLedgerIndex', ?, 1, ?, 'seed')`,
    ).run(
      workspaceId,
      JSON.stringify({
        version: 1,
        updatedAt: at,
        entries: shards.map((shard) => ({
          month: shard.month,
          rowCount: shard.rowCount ?? 0,
          days: shard.days ?? [],
          minDay: shard.minDay ?? '',
          maxDay: shard.maxDay ?? '',
          bytes: shard.bytes ?? 0,
          updatedAt: at,
        })),
      }),
      at,
    )
  })

  return { installed: true, months: shards.length }
}

export function installSeed(workspaceId = env.workspaceId) {
  if (!seedAvailable()) return { installed: false, reason: 'no-seed' }
  // 只装一次：装过 / 被人为清空过都记在 documents.seedState，重启不再装回来
  const seededBefore = db
    .prepare('SELECT value_json FROM documents WHERE workspace_id = ? AND key = ?')
    .get(workspaceId, 'seedState')
  if (seededBefore) return { installed: false, reason: 'seeded-before' }
  if (!isWorkspaceEmpty(workspaceId)) return { installed: false, reason: 'not-empty' }

  const meta = JSON.parse(fs.readFileSync(seedMetaPath(), 'utf8'))
  const at = meta.capturedAt || nowIso()

  const snapshotRel = path.join('snapshots', `${meta.snapshot.id}.json.gz`)
  copyFile(path.join(SEED_DIR, meta.snapshot.file), path.join(env.dataDir, snapshotRel))

  const shards = []
  for (const shard of meta.shards ?? []) {
    const rel = path.join('ledger', `${shard.month}.json.gz`)
    copyFile(path.join(SEED_DIR, 'ledger', `${shard.month}.json.gz`), path.join(env.dataDir, rel))
    shards.push({ ...shard, filePath: rel })
  }

  transaction(() => {
    db.prepare(
      `INSERT OR REPLACE INTO snapshots (id, workspace_id, hash, file_path, item_count, sku_count, sale_sku_count, size, source, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'seed', ?, 'seed')`,
    ).run(
      meta.snapshot.id,
      workspaceId,
      meta.snapshot.hash,
      snapshotRel,
      meta.snapshot.itemCount ?? 0,
      meta.snapshot.skuCount ?? 0,
      meta.snapshot.saleSkuCount ?? 0,
      meta.snapshot.size ?? 0,
      at,
    )

    for (const shard of shards) {
      db.prepare(
        `INSERT OR REPLACE INTO ledger_shards (workspace_id, month, file_path, row_count, days_json, min_day, max_day, bytes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        workspaceId,
        shard.month,
        shard.filePath,
        shard.rowCount ?? 0,
        JSON.stringify(shard.days ?? []),
        shard.minDay ?? '',
        shard.maxDay ?? '',
        shard.bytes ?? 0,
        at,
      )
    }

    const writeDoc = (key, value) => {
      db.prepare(
        `INSERT OR REPLACE INTO documents (workspace_id, key, value_json, revision, updated_at, updated_by)
         VALUES (?, ?, ?, 1, ?, 'seed')`,
      ).run(workspaceId, key, JSON.stringify(value ?? null), at)
    }
    if (meta.importState) writeDoc('importState', meta.importState)
    writeDoc('salesLedgerIndex', {
      version: 1,
      updatedAt: at,
      entries: shards.map((shard) => ({
        month: shard.month,
        rowCount: shard.rowCount ?? 0,
        days: shard.days ?? [],
        minDay: shard.minDay ?? '',
        maxDay: shard.maxDay ?? '',
        bytes: shard.bytes ?? 0,
        updatedAt: at,
      })),
    })

    db.prepare(
      'UPDATE workspaces SET active_snapshot_id = ?, fact_version = fact_version + 1, updated_at = ? WHERE id = ?',
    ).run(meta.snapshot.id, at, workspaceId)

      // 记下「种子已装过」，之后即使库被清空，重启也不会自动装回来
      db.prepare(
        `INSERT OR REPLACE INTO documents (workspace_id, key, value_json, revision, updated_at, updated_by)
         VALUES (?, 'seedState', ?, 1, ?, 'seed')`,
      ).run(workspaceId, JSON.stringify({ installedAt: at, snapshotId: meta.snapshot.id }), at)
    })

  const workspace = getWorkspace()
  return {
    installed: true,
    snapshotId: meta.snapshot.id,
    months: shards.length,
    factVersion: workspace?.fact_version ?? 0,
  }
}
