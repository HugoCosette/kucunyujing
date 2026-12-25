import { newIdempotencyKey } from '@/purchase/ids.js'

// 导入提交（server 模式）：把「快照 + 明细湖分片 + 导入状态 + 分表快照 + 自动作废」合成一次请求。
// 服务端负责原子落库（文件 tmp→rename、单事务、失败回滚），前端不再分次写入。

function toBase64(bytes) {
  let binary = ''
  const CHUNK = 0x8000
  for (let index = 0; index < bytes.length; index += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + CHUNK))
  }
  return btoa(binary)
}

export async function getImportLock() {
  const response = await fetch('/api/v1/imports/lock', { credentials: 'same-origin' })
  if (!response.ok) return null
  const body = await response.json()
  return body?.lock ?? null
}

/** 本端刚提交过的版本号：SSE 回推时据此判断「是不是我自己导的」 */
export let lastCommittedFactVersion = 0

/** 本端正在等响应的导入提交数：SSE 广播可能比 POST 响应先到，这时也算「自己导的」 */
let pendingCommits = 0

export function isOwnCommitPending() {
  return pendingCommits > 0
}

/** 开始清洗就占锁（别人此时点导入会立刻被拦） */
export async function acquireImportLock() {
  const response = await fetch('/api/v1/imports/lock', {
    method: 'POST',
    credentials: 'same-origin',
  })
  if (!response.ok) {
    let message = '其他人正在导入，请等 TA 完成后再试'
    try {
      message = (await response.json())?.error?.message ?? message
    } catch {
      // 非 JSON 错误体
    }
    throw new Error(message)
  }
  return (await response.json())?.lock ?? null
}

export async function releaseImportLock() {
  try {
    await fetch('/api/v1/imports/lock', { method: 'DELETE', credentials: 'same-origin' })
  } catch {
    // 断网时锁会按 10 分钟 TTL 自动过期
  }
}

export async function commitImportBundle({
  snapshot = null,
  ledgerShards = [],
  keepFrom = '',
  splitSource = undefined,
  importState = undefined,
  autoVoidOrderIds = [],
  replaceActive = false,
  idempotencyKey = '',
} = {}) {
  const body = {
    idempotencyKey: idempotencyKey || newIdempotencyKey(),
    // 手动保存（添加 SKU / 改库存）：覆盖当前快照，不新建
    replaceActive,
    snapshot: snapshot
      ? {
          hash: snapshot.hash,
          bytesBase64: toBase64(snapshot.bytes),
          itemCount: snapshot.itemCount,
          skuCount: snapshot.skuCount,
          saleSkuCount: snapshot.saleSkuCount,
          source: snapshot.source ?? 'import',
        }
      : null,
    ledger: { shards: ledgerShards.map((shard) => ({ month: shard.month, rows: shard.rows })), keepFrom },
    splitSource,
    importState,
    autoVoidOrderIds,
  }

  pendingCommits += 1
  try {
    const response = await fetch('/api/v1/imports', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    if (!response.ok) {
      let message = `导入写入失败（${response.status}）`
      try {
        const payload = await response.json()
        message = payload?.error?.message ?? message
      } catch {
        // 非 JSON 错误体
      }
      const error = new Error(message)
      error.code = response.status
      throw error
    }
    return markCommitted(await response.json())
  } finally {
    pendingCommits -= 1
  }
}

/** 提交成功后记下版本号（避免自己导入后又被自己触发的刷新打断） */
export function markCommitted(result) {
  lastCommittedFactVersion = Number(result?.factVersion) || 0
  return result
}
