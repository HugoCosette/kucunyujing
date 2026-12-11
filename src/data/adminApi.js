import { clearSession } from './session.js'

// 管理类接口（操作历史 / 账号 / 备份恢复）的薄封装。
// 与 httpRepo 里的 request 同规矩：401 统一清登录态，错误文案取服务端 error.message。

const BASE = '/api/v1'

async function request(path, options = {}) {
  const { raw = false, ...init } = options
  const hasBody = init.body !== undefined
  const response = await fetch(`${BASE}${path}`, {
    credentials: 'same-origin',
    headers: hasBody ? { 'Content-Type': 'application/json', ...(init.headers ?? {}) } : { ...(init.headers ?? {}) },
    ...init,
  })
  if (response.status === 401) {
    clearSession()
    const error = new Error('未登录或登录已过期')
    error.code = 401
    throw error
  }
  if (!response.ok) {
    let message = `请求失败（${response.status}）`
    let code = response.status
    try {
      const body = await response.json()
      message = body?.error?.message ?? message
      code = body?.error?.code ?? code
    } catch {
      // 非 JSON 错误体
    }
    const error = new Error(message)
    error.code = code
    error.status = response.status
    throw error
  }
  if (raw) return response
  if (response.headers.get('content-type')?.includes('application/json')) return response.json()
  return response
}

function query(params) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value === undefined || value === null || value === '') continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

// ---- 操作历史 ----

export function fetchAudit(params) {
  return request(`/audit${query(params)}`)
}

// ---- 账号 ----

export function fetchUsers() {
  return request('/users')
}

export function createUser(payload) {
  return request('/users', { method: 'POST', body: JSON.stringify(payload) })
}

export function updateUser(id, patch) {
  return request(`/users/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) })
}

export function changeOwnPassword(currentPassword, newPassword) {
  return request('/auth/password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword }),
  })
}

// ---- 全量备份 / 恢复 ----

export async function downloadServerBackup() {
  const response = await request('/admin/export', { raw: true })
  const blob = await response.blob()
  const stamp = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  const name = `kucun-backup-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}.json`
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  return name
}

export function restoreServerBackup(data, password) {
  return request('/admin/restore-transfer', {
    method: 'POST',
    body: JSON.stringify({ password, data }),
  })
}

// ---- 下单历史按窗口取（服务端分页）----

export function fetchOrdersWindow({ from = '', to = '', status = 'all' } = {}) {
  return request(`/orders${query({ from, to, status })}`)
}
