import { ref } from 'vue'
import { localDateKey } from './dayRange.js'

// 业务日时钟：导入哪一天的数据，就按“数据截止日 + 1 天”办公，不再看系统时间。
// 订单确认 / 撤销 / 到货都用它打时间戳，保证测试连续导入历史数据时，日期和待排期对得上。
export const businessDate = ref('')

export function setBusinessDate(value) {
  businessDate.value = String(value ?? '').trim()
}

export function businessNowIso() {
  const base = businessDate.value
  if (!/^\d{4}-\d{2}-\d{2}$/.test(base)) return new Date().toISOString()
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
  return local.toISOString()
}

export function businessMonthKey() {
  return (businessDate.value || localDateKey()).slice(0, 7)
}

export function businessTodayKey() {
  return businessDate.value || localDateKey()
}
