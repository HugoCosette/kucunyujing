// 本机账号：用户名随意填，全团队共用一个口令。
//
// 定位：这是「别让闲人误入」的门槛，不是强身份认证。
// 真正的写入身份记在云端每行的 updated_by 上（就是这里的用户名），
// 所以它决定的是"这笔记账算谁的"，而不是权限。
// 用户名存在本机浏览器（等价于长期 cookie），换机要重新填一次。
const ACCOUNT_KEY = 'kucunyujing.account'

export const ACCESS_PASSWORD = 'beihuo'

export function readAccount() {
  try {
    const raw = window.localStorage.getItem(ACCOUNT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    const name = String(parsed?.name ?? '').trim()
    return name ? { name } : null
  } catch {
    return null
  }
}

// 上次填过的用户名，用于登录框预填（登出后也保留，省得每次都敲）。
export function readLastUserName() {
  try {
    return String(window.localStorage.getItem(`${ACCOUNT_KEY}.last`) ?? '')
  } catch {
    return ''
  }
}

export function signIn(name, password) {
  const clean = String(name ?? '').trim().slice(0, 32)
  if (!clean) throw new Error('请填写用户名')
  if (String(password ?? '') !== ACCESS_PASSWORD) throw new Error('密码不对，请向管理员确认')
  try {
    window.localStorage.setItem(ACCOUNT_KEY, JSON.stringify({ name: clean, at: new Date().toISOString() }))
    window.localStorage.setItem(`${ACCOUNT_KEY}.last`, clean)
  } catch {
    // 隐私模式：本次会话仍可用，只是下次要重填
  }
  return { name: clean }
}

export function signOut() {
  try {
    window.localStorage.removeItem(ACCOUNT_KEY)
  } catch {
    // 忽略
  }
}

export function currentAccountName() {
  return readAccount()?.name ?? ''
}
