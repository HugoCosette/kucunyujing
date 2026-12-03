import { shallowRef } from 'vue'
import { addDaysToDateKey, localDateKey } from '@/utils/dayRange'
import {
  readSalesLedgerIgnore,
  readSalesLedgerSummary,
  writeSalesLedgerIgnore,
} from './salesLedger.js'

// 日期监测清单：用「系统日」量一下明细湖够不够一年。
// 只读分片索引（元信息里带 days），不解压任何分片，所以随时刷新都很便宜。
//
// 基准是系统日而不是业务日：这是运维提醒（「昨天该导的导了吗」），
// 导入成功与否都要能看见；业务计算仍按业务日，两者不混。

/** 期望窗口长度：过去一年 = [系统日 − 365, 系统日 − 1] */
export const COVERAGE_WINDOW_DAYS = 365

/** 两个 YYYY-MM-DD 相差多少天（后者 − 前者） */
export function daysBetween(fromDay, toDay) {
  const parse = (day) => {
    const [year, month, date] = String(day ?? '').split('-').map(Number)
    if (!year || !month || !date) return null
    return Date.UTC(year, month - 1, date)
  }
  const from = parse(fromDay)
  const to = parse(toDay)
  if (from === null || to === null) return 0
  return Math.round((to - from) / 86400000)
}

/** 期望窗口：`{ start, end }`，end 是昨天 */
export function coverageWindow(systemDay = localDateKey()) {
  return {
    start: addDaysToDateKey(systemDay, -COVERAGE_WINDOW_DAYS),
    end: addDaysToDateKey(systemDay, -1),
  }
}

function windowDays(start, end) {
  const days = []
  for (let day = start; day <= end; day = addDaysToDateKey(day, 1)) days.push(day)
  return days
}

/** 把有序的缺天列表切成连续段（缺口文案、自检用） */
function toSegments(days) {
  const segments = []
  for (const day of days) {
    const last = segments[segments.length - 1]
    if (last && addDaysToDateKey(last.to, 1) === day) {
      last.to = day
      last.days.push(day)
      last.count += 1
    } else {
      segments.push({ from: day, to: day, count: 1, days: [day] })
    }
  }
  return segments
}

/**
 * 清单本体（纯函数，可单测）：
 *   covered = 有行的日 ∪ 忽略的日，其余都是缺。
 * 日历上「缺」就是白格，点一下就能忽略或补导，所以这里不再区分单日缺口。
 * dayStatus 是热力图唯一数据源（按窗口顺序，state: data / ignored / missing / none）。
 */
export function buildSalesCoverage({ entries = [], ignoreDays = [], systemDay = localDateKey() } = {}) {
  const { start, end } = coverageWindow(systemDay)
  const allDays = windowDays(start, end)

  const dataDays = new Set()
  for (const entry of entries) {
    for (const day of entry?.days ?? []) if (day) dataDays.add(day)
  }
  const inWindow = (day) => day >= start && day <= end

  // 有数据的天优先：忽略清单里同时有数据的天不算忽略（导入已经补上了）。
  const ignored = [
    ...new Set((Array.isArray(ignoreDays) ? ignoreDays : []).filter(inWindow)),
  ]
    .filter((day) => !dataDays.has(day))
    .sort()
  const ignoredSet = new Set(ignored)

  const empty = dataDays.size === 0
  const dayStatus = allDays.map((day) => {
    if (empty) return { day, state: 'none' }
    if (dataDays.has(day)) return { day, state: 'data' }
    if (ignoredSet.has(day)) return { day, state: 'ignored' }
    return { day, state: 'missing' }
  })

  const uncoveredDays = dayStatus.filter((item) => item.state === 'missing').map((item) => item.day)
  const coveredCount = dayStatus.filter((item) => item.state === 'data' || item.state === 'ignored').length
  const sortedDataDays = [...dataDays].sort()

  return {
    systemDay,
    windowStart: start,
    windowEnd: end,
    windowDays: allDays.length,
    empty,
    ok: !empty && uncoveredDays.length === 0,
    entries,
    months: entries.length,
    rowCount: entries.reduce((sum, entry) => sum + (entry.rowCount ?? 0), 0),
    bytes: entries.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0),
    // 湖内实际区间（不限窗口）：主面板胶囊用它说明「一共攒到哪」
    from: sortedDataDays[0] ?? '',
    to: sortedDataDays[sortedDataDays.length - 1] ?? '',
    dataDayCount: dayStatus.filter((item) => item.state === 'data').length,
    coveredCount,
    ignoreDays: ignored,
    missingCount: uncoveredDays.length,
    uncoveredDays,
    missingSegments: toSegments(uncoveredDays),
    dayStatus,
  }
}

export function emptySalesCoverage(systemDay = localDateKey()) {
  return buildSalesCoverage({ entries: [], ignoreDays: [], systemDay })
}

/** 共享的清单状态：主面板页头胶囊与明细湖子面板读同一份，刷新一次两边都变。 */
export const salesCoverage = shallowRef(emptySalesCoverage())

/**
 * 重算清单：启动 / 导入成功 / 补导 / 勾选忽略 / 打开面板时调用。
 * 顺手把滑出窗口的忽略日期清掉（保留窗口内的）。
 */
export async function refreshSalesCoverage({ systemDay = localDateKey() } = {}) {
  try {
    const summary = await readSalesLedgerSummary()
    const stored = await readSalesLedgerIgnore()
    const next = buildSalesCoverage({ entries: summary.entries, ignoreDays: stored, systemDay })
    // 忽略清单自愈：滑出窗口的天、以及湖里已经有数据的天，都从落盘清单里去掉。
    if (next.ignoreDays.length !== stored.length) {
      await writeSalesLedgerIgnore(next.ignoreDays)
    }
    salesCoverage.value = next
    return next
  } catch (error) {
    console.warn('计算销售明细覆盖情况失败，按空湖处理', error)
    const fallback = emptySalesCoverage(systemDay)
    salesCoverage.value = fallback
    return fallback
  }
}
