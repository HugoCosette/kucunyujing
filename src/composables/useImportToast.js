import { reactive } from 'vue'

// 全局轻提示：导入结果 / 添加 SKU / 导入被拒都用它，常驻一条、自带倒计时进度条。
// 放在模块级单例，页面切换不会把提示弄丢（拒绝可能发生在销售湖的补导里）。
const state = reactive({
  visible: false,
  tone: 'success',
  message: '',
  progress: 100,
  actionLabel: '',
})

let timer = null
let startedAt = 0
let actionHandler = null

export function showImportToast(message, action = null, { tone = 'success', duration } = {}) {
  if (timer) clearInterval(timer)
  actionHandler = action?.handler ?? null
  state.tone = tone === 'error' ? 'error' : 'success'
  state.message = String(message ?? '')
  state.actionLabel = action?.label ?? ''
  state.progress = 100
  state.visible = true
  // 带按钮的提示要留够时间看完再点；拒绝类由调用方显式给更长的倒计时
  const total = Number(duration) > 0 ? Number(duration) : state.actionLabel ? 8000 : 5000
  startedAt = Date.now()
  timer = setInterval(() => {
    const elapsed = Date.now() - startedAt
    state.progress = Math.max(0, 1 - elapsed / total) * 100
    if (elapsed >= total) hideImportToast()
  }, 50)
}

export function hideImportToast() {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  state.visible = false
  state.actionLabel = ''
  actionHandler = null
}

export function runImportToastAction() {
  const handler = actionHandler
  hideImportToast()
  handler?.()
}

export function useImportToast() {
  return { importToast: state, showImportToast, hideImportToast, runImportToastAction }
}
