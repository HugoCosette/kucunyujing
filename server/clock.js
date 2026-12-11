import { readDocument } from './store.js'

// 业务日时钟：数据日 + 1，不看系统日期（与 src/utils/businessClock.js 同一口径）。
// 订单 / 撤销 / 到货的时间戳必须在服务端统一打：多台电脑时钟不一致时，
// 「昨日已下单」的结算区间和自动作废都按这个时间判断。
// 时:分:秒 取服务器当前时间，日期取业务日。

function pad(value) {
  return String(value).padStart(2, '0')
}

function localDateKey(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

export function businessDate(workspaceId) {
  const state = readDocument('importState', workspaceId)
  const base = String(state?.businessDate ?? '')
  return /^\d{4}-\d{2}-\d{2}$/.test(base) ? base : ''
}

/** 本地时间的 ISO 字面量（带时区偏移）。
 *  不能直接用 toISOString()：它转 UTC，凌晨 0–8 点会把日期退回前一天，
 *  而「业务日」是本地日期，结算区间也按本地日算。 */
function localIso(now) {
  const pad = (value, width = 2) => String(value).padStart(width, '0')
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}Z`
  )
}

export function businessNowIso(workspaceId, now = new Date()) {
  const base = businessDate(workspaceId)
  if (!base) return localIso(now)
  const [year, month, day] = base.split('-').map(Number)
  return localIso(
    new Date(year, month - 1, day, now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds()),
  )
}

export function businessMonthKey(workspaceId) {
  return (businessDate(workspaceId) || localDateKey()).slice(0, 7)
}

/** 批次号里的日期段：业务日的 YYYYMMDD；没有导入过数据时退回系统日期 */
export function businessDayKey(workspaceId) {
  return (businessDate(workspaceId) || localDateKey()).replace(/-/g, '')
}
