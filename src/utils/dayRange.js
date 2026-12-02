// 自然日边界：业务日来自导入的数据，不读系统时间。
// 订单的 submittedAt 是 ISO（UTC），用本地零点转 ISO 后可直接做字符串比较。

/** 本地自然日标识（YYYY-MM-DD）。 */
export function localDateKey(value = new Date()) {
  const date = new Date(value)
  const pad = (part) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** YYYY-MM-DD + N 天，仍是本地自然日键。 */
export function addDaysToDateKey(dateKey, days = 1) {
  const [year, month, day] = String(dateKey ?? '').split('-').map(Number)
  const date = new Date(year, month - 1, day + days)
  return localDateKey(date)
}

/** 指定自然日（YYYY-MM-DD）的 00:00 → 次日 00:00（ISO）。 */
export function dayRangeOf(dateKey) {
  const [year, month, day] = String(dateKey ?? '').split('-').map(Number)
  const start = new Date(year, month - 1, day)
  const end = new Date(year, month - 1, day + 1)
  return { from: start.toISOString(), to: end.toISOString() }
}
