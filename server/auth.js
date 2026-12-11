import crypto from 'node:crypto'

import { db, nowIso } from './db.js'
import { env } from './env.js'

// 登录与会话：密码用 scrypt 加盐哈希，会话 token 随机生成、库里只存 SHA-256。
// 没有 JWT：会话要能撤销（停用账号即时生效），也要能审计「谁在什么时候登录过」。

export const SESSION_COOKIE = 'kucun_session'
const SCRYPT_KEYLEN = 64
const SCRYPT_SALT = 16
const WINDOW_MS = 60 * 1000
const WINDOW_MAX_ATTEMPTS = 5
const LOCK_FAILS = 10
const LOCK_MS = 15 * 60 * 1000

export function hashPassword(password) {
  const salt = crypto.randomBytes(SCRYPT_SALT)
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN)
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`
}

export function verifyPassword(password, stored) {
  const parts = String(stored ?? '').split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false
  const salt = Buffer.from(parts[1], 'hex')
  const expected = Buffer.from(parts[2], 'hex')
  const actual = crypto.scryptSync(String(password), salt, expected.length)
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
}

export function newId(prefix) {
  return `${prefix}-${crypto.randomBytes(12).toString('hex')}`
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

function attemptKey(ip, username) {
  return `${ip ?? ''}|${String(username ?? '').trim().toLowerCase()}`
}

/**
 * 登录前检查：1 分钟内超过 5 次直接拒；连续失败 10 次锁 15 分钟。
 * 返回 { ok } 或 { ok:false, status, retryAfter, reason }。
 */
export function checkLoginAllowed(ip, username) {
  const key = attemptKey(ip, username)
  const row = db.prepare('SELECT * FROM login_attempts WHERE key = ?').get(key)
  if (!row) return { ok: true }
  const now = Date.now()
  if (row.locked_until && Date.parse(row.locked_until) > now) {
    return {
      ok: false,
      status: 429,
      retryAfter: Math.ceil((Date.parse(row.locked_until) - now) / 1000),
      reason: '密码连续错误次数过多，已临时锁定',
    }
  }
  if (now - Date.parse(row.first_at) < WINDOW_MS && row.count >= WINDOW_MAX_ATTEMPTS) {
    return {
      ok: false,
      status: 429,
      retryAfter: Math.ceil((WINDOW_MS - (now - Date.parse(row.first_at))) / 1000),
      reason: '登录尝试过于频繁，请稍后再试',
    }
  }
  return { ok: true }
}

export function recordLoginFailure(ip, username) {
  const key = attemptKey(ip, username)
  const now = Date.now()
  const row = db.prepare('SELECT * FROM login_attempts WHERE key = ?').get(key)
  const inWindow = row && now - Date.parse(row.first_at) < WINDOW_MS
  const count = (inWindow ? row.count : 0) + 1
  const fails = (row?.fails ?? 0) + 1
  const firstAt = inWindow ? row.first_at : new Date(now).toISOString()
  const lockedUntil = fails >= LOCK_FAILS ? new Date(now + LOCK_MS).toISOString() : null
  db.prepare(
    `INSERT INTO login_attempts (key, count, fails, first_at, locked_until) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET count = excluded.count, fails = excluded.fails,
       first_at = excluded.first_at, locked_until = excluded.locked_until`,
  ).run(key, count, fails, firstAt, lockedUntil)
}

export function clearLoginFailures(ip, username) {
  db.prepare('DELETE FROM login_attempts WHERE key = ?').run(attemptKey(ip, username))
}

/** 建会话：返回明文 token（只在这一刻存在），库里存哈希 */
export function createSession(userId, { ip = '', userAgent = '' } = {}) {
  const token = crypto.randomBytes(32).toString('base64url')
  const expires = new Date(Date.now() + env.sessionDays * 24 * 60 * 60 * 1000).toISOString()
  db.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, last_seen_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId('ses'),
    userId,
    sha256(token),
    expires,
    nowIso(),
    nowIso(),
    ip,
    userAgent.slice(0, 300),
  )
  return { token, expires }
}

export function readSession(token) {
  if (!token) return null
  const row = db
    .prepare(
      `SELECT s.*, u.username, u.display_name, u.role, u.enabled
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(sha256(token))
  if (!row) return null
  if (Date.parse(row.expires_at) <= Date.now()) {
    destroySession(token)
    return null
  }
  if (!row.enabled) return null
  return row
}

export function touchSession(sessionId) {
  db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(nowIso(), sessionId)
}

export function destroySession(token) {
  if (!token) return
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token))
}

export function destroyUserSessions(userId) {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId)
}

export function parseCookies(header) {
  const out = {}
  for (const part of String(header ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const key = part.slice(0, index).trim()
    if (!key) continue
    out[key] = decodeURIComponent(part.slice(index + 1).trim())
  }
  return out
}

export function sessionCookie(token, { expires, clear = false } = {}) {
  const parts = [
    `${SESSION_COOKIE}=${clear ? '' : token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    clear ? 'Max-Age=0' : `Max-Age=${env.sessionDays * 24 * 3600}`,
  ]
  if (!clear && expires) parts.push(`Expires=${new Date(expires).toUTCString()}`)
  if (env.secureCookies) parts.push('Secure')
  return parts.join('; ')
}

/**
 * CSRF：非 GET 请求要求 Origin（或 Referer）与本站一致。
 * 开发态放行 localhost / 127.0.0.1 的任意端口（Vite 端口经常变）。
 */
export function originAllowed(request) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return true
  const origin = request.headers.origin ?? ''
  if (!origin) return true // curl / 脚本没有 Origin，靠登录态兜底
  let host = ''
  try {
    host = new URL(origin).host
  } catch {
    return false
  }
  if (!env.isProd) {
    return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
  }
  if (env.publicOrigin) {
    try {
      return new URL(env.publicOrigin).host === host
    } catch {
      return false
    }
  }
  return host === request.headers.host
}

/** 鉴权：挂 request.user，未登录返回 401 */
export async function requireAuth(request, reply) {
  const cookies = parseCookies(request.headers.cookie)
  const session = readSession(cookies[SESSION_COOKIE])
  if (!session) {
    reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: '请先登录' } })
    return reply
  }
  request.user = {
    id: session.user_id,
    username: session.username,
    displayName: session.display_name,
    role: session.role,
  }
  request.sessionId = session.id
  touchSession(session.id)
  return undefined
}
