import { shallowRef } from 'vue'
import { addDaysToDateKey, localDateKey } from '@/utils/dayRange'
import { businessDate } from '@/utils/businessClock'
import { readDocument, writeDocument } from './repo.js'
import { DOC_KEY_SALES_LEDGER_HOLIDAYS } from './repoKeys.js'
import {
  LEDGER_ACTIVE_MONTHS,
  monthOfDay,
  monthShift,
  readSalesLedgerIgnore,
  readSalesLedgerSummary,
  writeSalesLedgerIgnore,
} from './salesLedger.js'

// 日期监测清单：用「系统日」量一下明细湖够不够一年。
// 只读分片索引（元信息里带 days），不解压任何分片，所以随时刷新都很便宜。
//
// 三个窗口（与 salesLedger.js 的存储窗口、engine.mjs 的聚合窗口一一对应）：
//   存储 = 湖里全部月份（16 个月）
//   启用 = 参与计算的 13 个自然月，[数据月 − 12 的 1 号, 数据日]
//   覆盖 = 运维提醒的 [系统日 − 365, 系统日 − 1]
// 日历画的是「存储」全量，参与计算的月份用矩形虚线框圈出来；缺天只数「覆盖」窗口内的白格。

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

/** 已知节假日：这些天没有出库很正常。没数据时自动按「已忽略（蓝）」处理，
 *  只压提醒、不进引擎、不改任何数字（与手动忽略同一语义）。
 *  清单落库在 documents.salesLedgerHolidays，可在「销售明细湖 → 节假日」里维护；
 *  这里是新库 / 还没改过时的默认值。 */
export const DEFAULT_HOLIDAY_RANGES = [{ from: '2026-02-11', to: '2026-02-24', label: '春节停产' }]

/** 兼容旧引用（引擎 / 自检里按名字找过） */
export const HOLIDAY_RANGES = DEFAULT_HOLIDAY_RANGES

function holidayDaysIn(start, end, ranges) {
  const days = []
  for (const range of Array.isArray(ranges) ? ranges : []) {
    let day = range?.from
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day ?? ''))) continue
    const last = /^\d{4}-\d{2}-\d{2}$/.test(String(range?.to ?? '')) ? range.to : day
    while (day <= last) {
      if (day >= start && day <= end) days.push(day)
      day = addDaysToDateKey(day, 1)
    }
  }
  return days
}

function normalizeHolidayRanges(ranges) {
  const out = []
  for (const range of Array.isArray(ranges) ? ranges : []) {
    const from = String(range?.from ?? '').slice(0, 10)
    const to = String(range?.to ?? from).slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) continue
    out.push({
      from: from <= to ? from : to,
      to: from <= to ? to : from,
      label: String(range?.label ?? '').trim() || '节假日',
    })
  }
  return out.sort((left, right) => left.from.localeCompare(right.from))
}

/** 读节假日清单：没配过就用默认（春节） */
export async function readHolidayRanges() {
  try {
    const document = await readDocument(DOC_KEY_SALES_LEDGER_HOLIDAYS)
    if (Array.isArray(document?.ranges)) return normalizeHolidayRanges(document.ranges)
  } catch (error) {
    console.warn('读取节假日清单失败，先用默认值', error)
  }
  return DEFAULT_HOLIDAY_RANGES
}

/** 写节假日清单（整份替换）；写完记得 refreshSalesCoverage() */
export async function writeHolidayRanges(ranges) {
  const next = normalizeHolidayRanges(ranges)
  await writeDocument(DOC_KEY_SALES_LEDGER_HOLIDAYS, { ranges: next })
  return next
}

/**
 * 清单本体（纯函数，可单测）：
 *   covered = 有行的日 ∪ 忽略的日，其余都是缺。
 * 日历上「缺」就是白格，点一下就能忽略或补导，所以这里不再区分单日缺口。
 * dayStatus 是热力图唯一数据源（按全量网格顺序，state: data / ignored / missing / void / none，active 标记是否参与计算）。
 *
 * @param {string} [options.dataDate] 数据日（= 排期下单日期最大值）。缺省时上界退回湖内最大天，
 *   两者都没有才退回「系统日 − 1」（只灌了种子 / 还没导入时日历也要有框可画）。
 */
export function buildSalesCoverage({
  entries = [],
  ignoreDays = [],
  systemDay = localDateKey(),
  dataDate = '',
  holidays = DEFAULT_HOLIDAY_RANGES,
} = {}) {
  const { start, end } = coverageWindow(systemDay)
  const allDays = windowDays(start, end)

  const dataDays = new Set()
  for (const entry of entries) {
    for (const day of entry?.days ?? []) if (day) dataDays.add(day)
  }
  const inWindow = (day) => day >= start && day <= end

  // 有数据的天优先：忽略清单里同时有数据的天不算忽略（导入已经补上了）。
  // 不再只留覆盖窗口内的：窗口外的过去天同样是「没数据」，点一下忽略也要能留住。
  // 节假日（春节）没数据时自动算忽略，免得每年都手动点一遍。
  const ignoredRaw = [
    ...new Set([
      ...(Array.isArray(ignoreDays) ? ignoreDays : []),
      ...holidayDaysIn(start, end, holidays),
    ]),
  ]
    .filter((day) => day && day < systemDay && !dataDays.has(day))
    .sort()

  const sortedDataDays = [...dataDays].sort()
  const lakeFrom = sortedDataDays[0] ?? ''
  const lakeTo = sortedDataDays[sortedDataDays.length - 1] ?? ''

  // 启用窗口：上界是数据日（没有就用湖内最大天），下界是上界所在月往前 12 个整月的 1 号。
  const anchorDay =
    (/^\d{4}-\d{2}-\d{2}$/.test(String(dataDate)) ? dataDate : '') ||
    lakeTo ||
    addDaysToDateKey(systemDay, -1)
  const activeFrom = `${monthShift(monthOfDay(anchorDay), -(LEDGER_ACTIVE_MONTHS - 1))}-01`
  const activeTo = anchorDay
  const activeMonthKeys = []
  for (let month = monthOfDay(activeFrom); month <= monthOfDay(activeTo); month = monthShift(month, 1)) {
    activeMonthKeys.push(month)
  }

  // 网格 = 湖内全量 + 数据日之后（超前的天也要画），至少到昨天。
  const gridStart = lakeFrom && lakeFrom < activeFrom ? lakeFrom : activeFrom
  const gridEnd = activeTo > end ? activeTo : end
  const gridDays = windowDays(gridStart, gridEnd)

  // 日历画不到的天（早于网格起点）忽略它没有意义，顺手清掉，免得清单无限增长
  const ignored = ignoredRaw.filter((day) => day >= gridStart)
  const ignoredSet = new Set(ignored)

  const empty = dataDays.size === 0
  const isActive = (day) => day >= activeFrom && day <= activeTo
  const dayStatus = gridDays.map((day) => {
    const active = isActive(day)
    if (empty) return { day, state: 'none', active }
    if (dataDays.has(day)) return { day, state: 'data', active }
    if (ignoredSet.has(day)) return { day, state: 'ignored', active }
    // 颜色只讲事实：今天及以后是「还没到」（浅灰），过去的天没有行就是缺（白格），
    // 不分在不在最近一年 —— 把口径画进颜色会把「真缺了一天」伪装成「这天不存在」。
    return { day, state: day >= systemDay ? 'void' : 'missing', active }
  })

  // 缺口数字仍只数覆盖窗口内：窗口外的白格是历史没导，不计入「缺 N 天」
  const uncoveredDays = dayStatus
    .filter((item) => item.state === 'missing' && inWindow(item.day))
    .map((item) => item.day)
  const coveredCount = dayStatus.filter(
    (item) => (item.state === 'data' || item.state === 'ignored') && item.day >= start && item.day <= end,
  ).length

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
    from: lakeFrom,
    to: lakeTo,
    // 三个窗口：存储（湖内月份）/ 启用（参与计算）/ 覆盖（判缺与提醒）
    activeFrom,
    activeTo,
    activeMonthKeys,
    activeMonths: activeMonthKeys.length,
    dataDate: /^\d{4}-\d{2}-\d{2}$/.test(String(dataDate)) ? dataDate : lakeTo,
    gridStart,
    gridEnd,
    dataDayCount: dayStatus.filter((item) => item.state === 'data').length,
    // 湖里有行、但不在启用窗口里的天（只存档，不参与计算）
    archivedDayCount: dayStatus.filter((item) => item.state === 'data' && !item.active).length,
    coveredCount,
    ignoreDays: ignored,
    missingCount: uncoveredDays.length,
    uncoveredDays,
    missingSegments: toSegments(uncoveredDays),
    dayStatus,
  }
}

export function emptySalesCoverage(systemDay = localDateKey(), dataDate = '') {
  return buildSalesCoverage({ entries: [], ignoreDays: [], systemDay, dataDate })
}

/** 共享的清单状态：主面板页头胶囊与明细湖子面板读同一份，刷新一次两边都变。 */
export const salesCoverage = shallowRef(emptySalesCoverage())

/**
 * 重算清单：启动 / 导入成功 / 补导 / 勾选忽略 / 打开面板时调用。
 * 顺手把滑出窗口的忽略日期清掉（保留窗口内的）。
 * `dataDate` 缺省时从业务日推（数据日 = 业务日 − 1）；业务日为空（还没导入）就交给
 * buildSalesCoverage 退回「湖内最大天」，所以 6 处调用不用逐个改签名。
 */
export async function refreshSalesCoverage({ systemDay = localDateKey(), dataDate } = {}) {
  const resolvedDataDate =
    dataDate ?? (businessDate.value ? addDaysToDateKey(businessDate.value, -1) : '')
  try {
    const summary = await readSalesLedgerSummary()
    const stored = await readSalesLedgerIgnore()
    const holidays = await readHolidayRanges()
    const next = buildSalesCoverage({
      entries: summary.entries,
      ignoreDays: stored,
      systemDay,
      dataDate: resolvedDataDate,
      holidays,
    })
    next.holidays = holidays
    // 忽略清单自愈：滑出窗口的天、以及湖里已经有数据的天，都从落盘清单里去掉。
    if (next.ignoreDays.length !== stored.length) {
      await writeSalesLedgerIgnore(next.ignoreDays)
    }
    salesCoverage.value = next
    return next
  } catch (error) {
    console.warn('计算销售明细覆盖情况失败，按空湖处理', error)
    const fallback = emptySalesCoverage(systemDay, resolvedDataDate)
    salesCoverage.value = fallback
    return fallback
  }
}
