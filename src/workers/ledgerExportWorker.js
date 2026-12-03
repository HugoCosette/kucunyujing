import { SALES_LEDGER_FIELDS } from '@/cleaning/engine'
import { readSalesLedgerShard } from '@/data/salesLedger'
import { buildWorkbook } from '@/utils/xlsxWrite'

// 明细湖导出放 Worker 里：13 个月约 57 万行，buildWorkbook 会把整张表拼成 XML 再 zipSync，
// 主线程直接做会卡死甚至 OOM。这里只生成字节，下载交给主线程。
self.onmessage = async (event) => {
  const data = event.data ?? {}
  if (data.type !== 'export') return
  try {
    const months = Array.isArray(data.months) ? data.months : []
    const sheets = []
    let rowCount = 0
    for (let index = 0; index < months.length; index += 1) {
      const month = months[index]
      const shard = await readSalesLedgerShard(month)
      if (shard?.rows?.length) {
        rowCount += shard.rows.length
        sheets.push({
          name: month,
          rows: [SALES_LEDGER_FIELDS, ...shard.rows],
          widths: SALES_LEDGER_FIELDS.map((field) => (field === '做账日期' ? 12 : 16)),
        })
      }
      self.postMessage({
        type: 'progress',
        percent: Math.round(((index + 1) / Math.max(1, months.length)) * 90),
        message: `读取 ${month}`,
      })
    }
    if (!sheets.length) throw new Error('所选月份没有明细数据')
    self.postMessage({ type: 'progress', percent: 95, message: '生成 xlsx…' })
    const bytes = buildWorkbook(sheets)
    self.postMessage({ type: 'done', buffer: bytes.buffer, rowCount }, [bytes.buffer])
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : '导出失败',
    })
  }
}
