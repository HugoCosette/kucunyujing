import { ref } from 'vue'
import { localDateKey } from './dayRange.js'

// 业务日时钟：导入哪一天的数据，就按“数据截止日 + 1 天”办公，不再看系统时间。
// 订单确认 / 撤销 / 到货都用它打时间戳，保证测试连续导入历史数据时，日期和待排期对得上。
export const businessDate = ref('')

export function setBusinessDate(value) {
  businessDate.value = String(value ?? '').trim()
}

// 时间戳统一用「本地墙钟 + Z 后缀」：业务日/结算区间都是按本地日期比较字符串，
// 直接用 toISOString() 会转成 UTC，凌晨 0–8 点日期会退回前一天。
function pseudoLocalIso(date) {
  const pad = (value, width = 2) => String(value).padStart(width, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}Z`
  )
}

export function businessNowIso() {
  const base = businessDate.value
  if (!/^\d{4}-\d{2}-\d{2}$/.test(base)) return pseudoLocalIso(new Date())
  const [year, month, day] = base.split('-').map(Number)
  const now = new Date()
  const local = new Date(
    year,
    month - 1,
    day,
    now.getHours(),
    now.getMinutes(),
    now.getSeconds(),
    now.getMilliseconds(),
  )
  return pseudoLocalIso(local)
}

export function businessMonthKey() {
  return (businessDate.value || localDateKey()).slice(0, 7)
}

export function businessTodayKey() {
  return businessDate.value || localDateKey()
}
