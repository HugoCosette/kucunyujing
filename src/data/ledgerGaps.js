import { addDaysToDateKey } from '@/utils/dayRange'
import {
  LEDGER_ACTIVE_MONTHS,
  monthOfDay,
  monthShift,
  readSalesLedgerIgnore,
  readSalesLedgerSummary,
} from './salesLedger.js'

/**
 * 启用窗口（数据日往前 12 个整月）内还缺哪些天，以及湖里有多少天晚于数据日。
 * 只读分片索引与忽略清单，不解压正文，导入 / 补导结束时顺手算一次。
 *
 * 缺的天会被引擎按 0 计——隔几天才导一次、只带了昨天那天的明细时，
 * 中间那几天就会让加权月销量偏低，所以要主动报出来。
 *
 * @param {string} dataDate 数据日（YYYY-MM-DD）
 * @returns {Promise<null | { count: number, from: string, to: string, days: string[], lateDays: string[] }>}
 *   数据日非法或湖读不出来时返回 null（不影响导入本身）。
 */
export async function readLedgerGaps(dataDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dataDate ?? ''))) return null
  try {
    const summary = await readSalesLedgerSummary()
    const lateDays = summary.days.filter((day) => day > dataDate)
    if (!summary.days.length) return { count: 0, from: '', to: '', days: [], lateDays }

    const activeFrom = `${monthShift(monthOfDay(dataDate), -(LEDGER_ACTIVE_MONTHS - 1))}-01`
    // 比湖内最早天还早的天不是「导漏了」，是这份数据本来就没有，留给「销售数据不足一年」去说
    const from = summary.from > activeFrom ? summary.from : activeFrom
    const dataDays = new Set(summary.days)
    const ignored = new Set(await readSalesLedgerIgnore())
    const days = []
    for (let day = from; day <= dataDate; day = addDaysToDateKey(day, 1)) {
      if (!dataDays.has(day) && !ignored.has(day)) days.push(day)
    }
    return {
      count: days.length,
      from: days[0] ?? '',
      to: days[days.length - 1] ?? '',
      days,
      lateDays,
    }
  } catch (error) {
    console.warn('统计明细湖缺口失败，跳过提示', error)
    return null
  }
}
