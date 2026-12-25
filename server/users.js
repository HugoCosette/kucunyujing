import { destroyUserSessions, hashPassword, newId, verifyPassword } from './auth.js'
import { db, nowIso } from './db.js'
import { env } from './env.js'

// 账号管理（本期单角色 admin）：账号必须分开建，操作历史才知道「谁」。
// 停用 / 改密一律注销该账号的全部会话——下一次写操作就是 401，不会留着旧页面继续改数据。

export const MIN_PASSWORD_LENGTH = 6
const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{3,32}$/
const ALLOWED_ROLES = new Set(['admin'])

function bad(message) {
  return Object.assign(new Error(message), { statusCode: 400 })
}

function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sessionCount: row.session_count ?? 0,
    lastSeenAt: row.last_seen_at ?? '',
  }
}

export function listUsers() {
  return db
    .prepare(
      `SELECT u.*,
         (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS session_count,
         (SELECT MAX(s.last_seen_at) FROM sessions s WHERE s.user_id = u.id) AS last_seen_at
       FROM users u
       ORDER BY u.created_at, length(u.username), u.username`,
    )
    .all(nowIso())
    .map(publicUser)
}

export function getUser(id) {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(String(id ?? ''))
  return row ? publicUser(row) : null
}

function enabledCount() {
  return db.prepare('SELECT COUNT(*) AS c FROM users WHERE enabled = 1').get()?.c ?? 0
}

function checkPassword(password) {
  const text = String(password ?? '')
  if (text.length < MIN_PASSWORD_LENGTH) {
    throw bad(`密码至少 ${MIN_PASSWORD_LENGTH} 位`)
  }
  return text
}

export function createUser({ username, displayName, password, role = 'admin' }) {
  const name = String(username ?? '').trim()
  if (!USERNAME_PATTERN.test(name)) {
    throw bad('账号只能是 3–32 位字母、数字、点、下划线或短横线')
  }
  const label = String(displayName ?? '').trim() || name
  if (label.length > 40) throw bad('显示名最多 40 个字符')
  if (!ALLOWED_ROLES.has(String(role))) throw bad('角色只能是 admin')
  const secret = checkPassword(password)

  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(name)
  if (exists) throw Object.assign(new Error(`账号 ${name} 已存在`), { statusCode: 409 })

  const id = newId('usr')
  const at = nowIso()
  db.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, role, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(id, name, label, hashPassword(secret), String(role), at, at)
  return getUser(id)
}

/**
 * 改显示名 / 停用启用 / 重置密码。停用或改密会注销该账号全部会话。
 * 两名护栏：不能停用自己；不能把最后一个可用账号停掉（否则谁也进不来）。
 */
export function updateUser(id, patch = {}, { actorId = '' } = {}) {
  const key = String(id ?? '')
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(key)
  if (!row) throw Object.assign(new Error('账号不存在'), { statusCode: 404 })

  const next = { displayName: row.display_name, enabled: Boolean(row.enabled), role: row.role }
  let password = ''
  if (patch.displayName !== undefined) {
    const label = String(patch.displayName ?? '').trim()
    if (!label || label.length > 40) throw bad('显示名需为 1–40 个字符')
    next.displayName = label
  }
  if (patch.role !== undefined) {
    if (!ALLOWED_ROLES.has(String(patch.role))) throw bad('角色只能是 admin')
    next.role = String(patch.role)
  }
  if (patch.password !== undefined) password = checkPassword(patch.password)
  if (patch.enabled !== undefined) {
    next.enabled = Boolean(patch.enabled)
    if (!next.enabled) {
      if (key === String(actorId)) throw bad('不能停用当前登录的账号')
      if (row.enabled && enabledCount() <= 1) throw bad('至少保留一个可用账号，否则谁也进不来')
    }
  }

  db.prepare(
    'UPDATE users SET display_name = ?, enabled = ?, role = ?, password_hash = ?, updated_at = ? WHERE id = ?',
  ).run(
    next.displayName,
    next.enabled ? 1 : 0,
    next.role,
    password ? hashPassword(password) : row.password_hash,
    nowIso(),
    key,
  )
  if (password || !next.enabled) destroyUserSessions(key)
  return { ...getUser(key), passwordReset: Boolean(password) }
}

/** 本人改密码：先验旧密码；成功后注销其它会话，当前会话保留 */
export function changeOwnPassword(userId, { currentPassword, newPassword, sessionId = '' }) {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(String(userId ?? ''))
  if (!row) throw Object.assign(new Error('账号不存在'), { statusCode: 404 })
  if (!verifyPassword(currentPassword, row.password_hash)) {
    throw Object.assign(new Error('当前密码不正确'), { statusCode: 403 })
  }
  const next = checkPassword(newPassword)
  db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(
    hashPassword(next),
    nowIso(),
    row.id,
  )
  if (sessionId) db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(row.id, sessionId)
  else destroyUserSessions(row.id)
  return { ok: true }
}

/** 危险操作二次确认：service 端只认账号密码，不认前端弹窗 */
export function verifyUserPassword(userId, password) {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(String(userId ?? ''))
  if (!row?.enabled) return false
  return verifyPassword(password, row.password_hash)
}

export function activeUsers(workspaceId = env.workspaceId) {
  return listUsers(workspaceId).filter((user) => user.enabled)
}
