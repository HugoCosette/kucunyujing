import { addDaysToDateKey } from '../utils/dayRange.js'

/**
 * 基线日期：数据日 = 内置基线快照的数据日，业务日 = 数据日 + 1，已结算 = 数据日。
 *
 * 清空 / 首装把工作区重置到「内置基线」时，这三件事必须一起写：
 * 只改数据日、留着旧的 settledDataDate，下一次导入会因为「不比已结算日新」而不结算，
 * 订单会永远卡在「已下单」；只改业务日、留着旧数据日，导入校验又会把更早的表判成回退。
 */
export function baselineImportState(day) {
  const one = /^\d{4}-\d{2}-\d{2}$/.test(String(day ?? '')) ? String(day) : ''
  return {
    dataDate: one,
    businessDate: one ? addDaysToDateKey(one, 1) : '',
    settledDataDate: one,
  }
}
