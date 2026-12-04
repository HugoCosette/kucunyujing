import { gunzipSync } from 'fflate'
import {
  importMissingLedgerDays,
  importSalesLedgerShards,
  readSalesLedgerIgnore,
  writeSalesLedgerIgnore,
} from '@/data/salesLedger'

// 灌内置明细湖种子：解压 40 MB JSON 再把每个月的行压成湖分片，必须在 Worker 里做。
// 只写湖（分片 + 索引 + 缺失日忽略），不碰业务日 / 快照 / 导入态 —— 它只是把「过去一年」的原料搬进来。
// mode = 'missing'：老库升级用的「补入更早的历史」，只写湖里没有的天，不覆盖已有天。
self.onmessage = async (event) => {
  const data = event.data ?? {}
  if (data.type !== 'seed') return
  const mode = data.mode === 'missing' ? 'missing' : 'seed'
  try {
    self.postMessage({ type: 'progress', percent: 5, message: '读取内置明细…' })
    const response = await fetch(data.url)
    if (!response.ok) throw new Error(`内置明细读取失败（${response.status}）`)
    const bytes = new Uint8Array(await response.arrayBuffer())

    self.postMessage({ type: 'progress', percent: 20, message: '解压内置明细…' })
    // 生产构建是真正的 gzip 资产；开发态（Vite 静态中间件）会把 .json.gz 直接解压后返回，
    // 所以按魔数判断，两种都吃。
    const isGzip = bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
    const text = new TextDecoder().decode(isGzip ? gunzipSync(bytes) : bytes)
    const seed = JSON.parse(text)
    const shards = Array.isArray(seed.shards) ? seed.shards : []
    if (!shards.length) throw new Error('内置明细没有分片')

    self.postMessage({ type: 'progress', percent: 35, message: '写入明细湖…' })
    const result =
      mode === 'missing'
        ? await importMissingLedgerDays({ shards, keepFrom: seed.keepFrom ?? '' })
        : await importSalesLedgerShards({ shards, keepFrom: seed.keepFrom ?? '' })

    if (mode === 'missing') {
      self.postMessage({
        type: 'done',
        mode,
        months: result.months,
        addedDays: result.addedDays,
        addedRows: result.addedRows,
        skippedDays: result.skippedDays,
        rowCount: result.addedRows,
        ignoreDays: 0,
        dataDate: seed.dataDate ?? '',
        generatedAt: seed.generatedAt ?? '',
      })
      return
    }

    self.postMessage({ type: 'progress', percent: 92, message: '写入缺失日期…' })
    const ignore = [
      ...new Set([...(await readSalesLedgerIgnore()), ...(seed.ignore ?? [])]),
    ].sort()
    if (ignore.length) await writeSalesLedgerIgnore(ignore)

    self.postMessage({
      type: 'done',
      mode,
      months: result.months,
      rowCount: result.rowCount,
      ignoreDays: ignore.length,
      dataDate: seed.dataDate ?? '',
      generatedAt: seed.generatedAt ?? '',
    })
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : '写入内置明细失败',
    })
  }
}
