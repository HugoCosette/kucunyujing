import { isServerMode } from './repo.js'

// 登录态：只在 server 模式有意义。本机模式（单机版 / 开发降级）没有账号概念，
// guard 永远放行，页面行为与改造前完全一致。

const state = {
  user: null,
  checked: false,
}

export function currentUser() {
  return state.user
}

export function isLoggedIn() {
  return Boolean(state.user)
}

/** 首屏问一次「我是谁」；401 就当没登录，交给路由守卫跳登录页。
 *  网络失败（比如服务端正在重启）重试几次再放弃——否则一重启就把人踢回登录页。 */
export async function loadSession() {
  if (!isServerMode) return null
  if (state.checked) return state.user
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch('/api/v1/auth/me', { credentials: 'same-origin' })
      if (response.ok) {
        state.user = (await response.json()).user ?? null
        state.checked = true
        return state.user
      }
      // 服务端明确回 401：确实没登录，不再重试
      if (response.status === 401) {
        state.user = null
        state.checked = true
        return null
      }
    } catch {
      // 网络层失败：等一下再试
    }
    await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)))
  }
  state.user = null
  state.checked = true
  return null
}

export async function login(username, password) {
  const response = await fetch('/api/v1/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  if (!response.ok) {
    let message = '登录失败'
    try {
      const body = await response.json()
      message = body?.error?.message ?? message
    } catch {
      // 非 JSON
    }
    if (response.status === 429) message = `${message}（请稍后再试）`
    throw new Error(message)
  }
  const body = await response.json()
  state.user = body.user ?? null
  state.checked = true
  return state.user
}

export async function logout() {
  try {
    await fetch('/api/v1/auth/logout', { method: 'POST', credentials: 'same-origin' })
  } catch {
    // 断网也把本地登录态清掉
  }
  state.user = null
  state.checked = true
}

/** 401 时统一处理：清掉本地登录态，路由守卫会把人送回登录页 */
export function clearSession() {
  state.user = null
  state.checked = true
}
