import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { db } from '../db.js'
import { env } from '../env.js'
import { SEED_DIR } from '../seed.js'

// 把当前服务端的数据导出成内置种子（server/seed/）。
// 用法：先在界面上把「真实数据」导一次（例如 备货策略测试1203 的三张表），然后：
//   node scripts/export-seed.mjs
// 产出：server/seed/seed.json + snapshot.json.gz + ledger/<月>.json.gz

const HERE = path.dirname(fileURLToPath(import.meta.url))

function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true })
}

const workspace = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(env.workspaceId)
if (!workspace?.active_snapshot_id) {
  console.error('✗ 当前工作区没有激活的快照，先导入一次再导出种子')
  process.exit(1)
}

const snapshot = db.prepare('SELECT * FROM snapshots WHERE id = ?').get(workspace.active_snapshot_id)
if (!snapshot) {
  console.error('✗ 快照记录不存在')
  process.exit(1)
}

const shards = db
  .prepare('SELECT * FROM ledger_shards WHERE workspace_id = ? ORDER BY month')
  .all(env.workspaceId)
const importStateRow = db
  .prepare("SELECT value_json FROM documents WHERE workspace_id = ? AND key = 'importState'")
  .get(env.workspaceId)
const importState = importStateRow ? JSON.parse(importStateRow.value_json) : null

rmrf(SEED_DIR)
fs.mkdirSync(path.join(SEED_DIR, 'ledger'), { recursive: true })

const snapshotFile = 'snapshot.json.gz'
fs.copyFileSync(path.join(env.dataDir, snapshot.file_path), path.join(SEED_DIR, snapshotFile))

const shardMeta = []
for (const shard of shards) {
  const target = path.join(SEED_DIR, 'ledger', `${shard.month}.json.gz`)
  fs.copyFileSync(path.join(env.dataDir, shard.file_path), target)
  shardMeta.push({
    month: shard.month,
    rowCount: shard.row_count ?? 0,
    days: shard.days_json ? JSON.parse(shard.days_json) : [],
    minDay: shard.min_day ?? '',
    maxDay: shard.max_day ?? '',
    bytes: shard.bytes ?? 0,
  })
}

const meta = {
  capturedAt: new Date().toISOString(),
  dataDate: importState?.dataDate ?? '',
  importState: importState ?? undefined,
  snapshot: {
    id: `snap-seed-${crypto.createHash('sha1').update(snapshot.hash).digest('hex').slice(0, 10)}`,
    hash: snapshot.hash,
    file: snapshotFile,
    itemCount: snapshot.item_count ?? 0,
    skuCount: snapshot.sku_count ?? 0,
    saleSkuCount: snapshot.sale_sku_count ?? 0,
    size: snapshot.size ?? 0,
  },
  shards: shardMeta,
}

fs.writeFileSync(path.join(SEED_DIR, 'seed.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')

const bytes = fs
  .readdirSync(path.join(SEED_DIR, 'ledger'))
  .reduce((sum, name) => sum + fs.statSync(path.join(SEED_DIR, 'ledger', name)).size, 0)
console.log(`✓ 种子已导出到 ${path.relative(HERE, SEED_DIR)}`)
console.log(`  快照：${meta.snapshot.skuCount} 个 SKU / ${(meta.snapshot.size / 1024 / 1024).toFixed(1)} MB`)
console.log(`  明细湖：${meta.shards.length} 个月 / ${(bytes / 1024 / 1024).toFixed(1)} MB`)
console.log(`  数据日：${meta.dataDate || '(无)'}`)
