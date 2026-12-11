import fs from 'node:fs'

import { requireAuth } from '../auth.js'
import { composeOrdersDocument } from '../orders.js'
import { listManualSkus } from '../manualSkus.js'
import {
  ensureDirs,
  getWorkspace,
  listDocuments,
  listLedgerEntries,
  listPlans,
  listSnapshots,
  readDocument,
  readSnapshotMeta,
  resolveDataFile,
} from '../store.js'

function errorBody(code, message) {
  return { error: { code, message } }
}

const SNAPSHOT_ID = /^[A-Za-z0-9_-]{1,64}$/
const MONTH = /^\d{4}-\d{2}$/

function snapshotMetaOf(id) {
  const row = readSnapshotMeta(id)
  if (!row) return null
  return {
    id: row.id,
    hash: row.hash,
    itemCount: row.item_count ?? 0,
    skuCount: row.sku_count ?? 0,
    saleSkuCount: row.sale_sku_count ?? 0,
    size: row.size ?? 0,
    source: row.source ?? 'import',
    createdAt: row.created_at,
    createdBy: row.created_by,
  }
}

// 读取类接口（步骤 2 的全部范围）：登录后一次性拿到首屏需要的全部数据，其余按需增量。
export default async function readRoutes(app) {
  app.addHook('preHandler', requireAuth)

  // 首屏一次取回：工作区、当前快照、文档、计划、草稿、明细湖索引、快照列表
  app.get('/bootstrap', async () => {
    ensureDirs()
    const workspace = getWorkspace()
    const snapshots = listSnapshots()
    const { plans, meta } = listPlans()
    // 订单走「按单据 + 到货 + 修订」的表，但前端仍然只认 documents.purchaseOrders 这一份文档；
    // 这里在服务端组装好下发，前端 normalizeOrders 不用改。
    const ordersDocument = composeOrdersDocument()
    const documents = { ...listDocuments(), purchaseOrders: ordersDocument }
    const ledger = listLedgerEntries()
    return {
      serverTime: new Date().toISOString(),
      workspace: {
        id: workspace.id,
        name: workspace.name,
        factVersion: workspace.fact_version,
        activeSnapshotId: workspace.active_snapshot_id,
        updatedAt: workspace.updated_at,
      },
      activeSnapshot: workspace.active_snapshot_id
        ? snapshotMetaOf(workspace.active_snapshot_id)
        : null,
      snapshots,
      documents,
      plans,
      plansMeta: meta,
      drafts: ordersDocument.drafts,
      ledger: { shards: ledger },
      manualSkus: listManualSkus(),
    }
  })

  app.get('/documents/:key', async (request, reply) => {
    const key = String(request.params.key ?? '')
    const value = readDocument(key)
    if (value === null) return reply.code(404).send(errorBody('NOT_FOUND', `文档 ${key} 不存在`))
    return { key, value }
  })

  // 增量拉取计划：since 是上次见到的 revision 上界（省略则全量）
  app.get('/plans', async (request) => {
    const since = Number(request.query?.since ?? 0)
    const { plans, meta } = listPlans()
    if (!Number.isFinite(since) || since <= 0) return { plans, meta, revision: maxRevision(meta) }
    const changed = {}
    const changedMeta = {}
    for (const [skuId, info] of Object.entries(meta)) {
      if (info.revision > since) {
        changed[skuId] = plans[skuId] ?? 0
        changedMeta[skuId] = info
      }
    }
    return { plans: changed, meta: changedMeta, revision: maxRevision(meta) }
  })

  app.get('/drafts', async () => ({ drafts: {} }))

  app.get('/snapshots', async () => ({ snapshots: listSnapshots() }))

  // 手工层单独一个读接口：不依赖 bootstrap 缓存形状，客户端启动时直接拉一次
  app.get('/manual-skus', async () => ({ manualSkus: listManualSkus() }))

  app.get('/snapshots/:id', async (request, reply) => {
    const id = String(request.params.id ?? '')
    if (!SNAPSHOT_ID.test(id)) return reply.code(400).send(errorBody('BAD_REQUEST', '非法快照 ID'))
    const row = readSnapshotMeta(id)
    if (!row) return reply.code(404).send(errorBody('NOT_FOUND', '快照不存在'))
    let file
    try {
      file = resolveDataFile(row.file_path)
    } catch {
      return reply.code(400).send(errorBody('BAD_REQUEST', '快照路径非法'))
    }
    if (!fs.existsSync(file)) {
      return reply.code(410).send(errorBody('GONE', '快照文件已丢失，请在设置里重新导入'))
    }
    reply.header('Content-Type', 'application/octet-stream')
    // 快照会被「原地替换」（添加 SKU / 手动改库存），URL 不变 → 必须禁缓存，
    // 否则刷新后浏览器读到 1 小时前的旧文件，表现为「加的 SKU 消失」「导入后还是旧数据」
    reply.header('Cache-Control', 'no-store, must-revalidate')
    return reply.send(fs.createReadStream(file))
  })

  app.get('/ledger', async () => ({ shards: listLedgerEntries() }))

  app.get('/ledger/:month', async (request, reply) => {
    const month = String(request.params.month ?? '')
    if (!MONTH.test(month)) return reply.code(400).send(errorBody('BAD_REQUEST', '非法月份'))
    const entry = listLedgerEntries().find((item) => item.month === month)
    if (!entry) return reply.code(404).send(errorBody('NOT_FOUND', '该月分片不存在'))
    let file
    try {
      file = resolveDataFile(entry.filePath)
    } catch {
      return reply.code(400).send(errorBody('BAD_REQUEST', '分片路径非法'))
    }
    if (!fs.existsSync(file)) return reply.code(410).send(errorBody('GONE', '该月分片文件已丢失'))
    reply.header('Content-Type', 'application/octet-stream')
    // 分片按日覆盖写入，URL 不变 → 同样禁缓存
    reply.header('Cache-Control', 'no-store, must-revalidate')
    return reply.send(fs.createReadStream(file))
  })

  app.get('/health/ready', async () => ({ ready: true }))
}

function maxRevision(meta) {
  return Object.values(meta ?? {}).reduce((max, info) => Math.max(max, info?.revision ?? 0), 0)
}
