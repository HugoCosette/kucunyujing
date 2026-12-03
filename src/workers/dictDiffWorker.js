import { readSalesLedgerIndex, readSalesLedgerShard } from '@/data/salesLedger'
import { buildDictionaryDiff, createLedgerAggregator } from '@/utils/dictDiff'

// 差异对照放 Worker 里：要解压一年的明细（几十万行），主线程只收聚合后的差异行。
// 字典由主线程传进来（用哪份生效字典，页面已经知道），避免 Worker 再加载一遍 2 MB 的字典资源。
self.onmessage = async (event) => {
  const data = event.data ?? {}
  if (data.type !== 'audit') return
  try {
    const entries = await readSalesLedgerIndex()
    if (!entries.length) {
      self.postMessage({ type: 'done', result: null, months: 0 })
      return
    }
    const aggregator = createLedgerAggregator()
    let rowCount = 0
    for (let index = 0; index < entries.length; index += 1) {
      const month = entries[index].month
      const shard = await readSalesLedgerShard(month)
      for (const values of shard?.rows ?? []) aggregator.add(values)
      rowCount += shard?.rows?.length ?? 0
      self.postMessage({
        type: 'progress',
        percent: Math.round(((index + 1) / entries.length) * 85),
        message: `读取 ${month}`,
      })
    }
    self.postMessage({ type: 'progress', percent: 92, message: '比对产品资料…' })
    const skus = aggregator.finish()
    const result = buildDictionaryDiff({
      skus,
      productMaster: data.productMaster ?? [],
      rates: data.rates ?? [],
    })
    self.postMessage({ type: 'done', result, rowCount, months: entries.length })
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : '差异对照计算失败',
    })
  }
}
