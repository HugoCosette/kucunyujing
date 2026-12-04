import { ref } from 'vue'

// 调试模式：允许导入比现有数据日更早的表（数据湖与业务日会一起回退）。
// 业务上没有「数据日回退」的合法用途（补缺天走「补导销售表Excel」，它不动日期），
// 所以默认拒绝；这个开关只给测试重放用。
//
// 只放 localStorage：这是本机临时态，**不进「导出全部数据」、不进备份、不写 JSON**——
// 跟着备份跑到别人机器上，会让人莫名其妙拿到「可以回退」的权限。

const STORAGE_KEY = 'kucunyujing.debugMode'

function readStored() {
  try {
    return globalThis.localStorage?.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export const debugMode = ref(readStored())

export function setDebugMode(value) {
  const next = Boolean(value)
  debugMode.value = next
  try {
    if (next) globalThis.localStorage?.setItem(STORAGE_KEY, '1')
    else globalThis.localStorage?.removeItem(STORAGE_KEY)
  } catch {
    // 隐私模式写不进去：本次会话照常生效，刷新后回到关闭
  }
  return next
}

export function toggleDebugMode() {
  return setDebugMode(!debugMode.value)
}

export function useDebugMode() {
  return { debugMode, setDebugMode, toggleDebugMode }
}
