import {
  checkLoginAllowed,
  clearLoginFailures,
  createSession,
  destroySession,
  parseCookies,
  readSession,
  recordLoginFailure,
  SESSION_COOKIE,
  sessionCookie,
  verifyPassword,
} from '../auth.js'
import { db } from '../db.js'
import { audit } from '../store.js'

function errorBody(code, message) {
  return { error: { code, message } }
}

function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
  }
}

// 登录 / 注销 / 当前用户。本期只有 admin 一种角色，账号仍要分开建（审计要「谁」）。
export default async function authRoutes(app) {
  app.post('/auth/login', async (request, reply) => {
    const body = request.body ?? {}
    const username = String(body.username ?? '').trim()
    const password = String(body.password ?? '')
    const ip = request.ip

    if (!username || !password) {
      return reply.code(400).send(errorBody('BAD_REQUEST', '请输入账号与密码'))
    }

    const gate = checkLoginAllowed(ip, username)
    if (!gate.ok) {
      reply.header('Retry-After', String(gate.retryAfter ?? 60))
      return reply.code(gate.status).send(errorBody('RATE_LIMITED', gate.reason))
    }

    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username)
    const valid = Boolean(user?.enabled) && verifyPassword(password, user.password_hash)
    if (!valid) {
      recordLoginFailure(ip, username)
      audit({
        userId: user?.id ?? null,
        userName: username,
        action: 'login_failed',
        targetType: 'user',
        targetId: username,
        ip,
      })
      return reply.code(401).send(errorBody('INVALID_CREDENTIALS', '账号或密码不正确'))
    }

    clearLoginFailures(ip, username)
    const { token, expires } = createSession(user.id, {
      ip,
      userAgent: String(request.headers['user-agent'] ?? ''),
    })
    reply.header('Set-Cookie', sessionCookie(token, { expires }))
    audit({ userId: user.id, userName: user.display_name, action: 'login', ip })
    return { user: publicUser(user) }
  })

  app.post('/auth/logout', async (request, reply) => {
    const cookies = parseCookies(request.headers.cookie)
    destroySession(cookies[SESSION_COOKIE])
    reply.header('Set-Cookie', sessionCookie('', { clear: true }))
    return { ok: true }
  })

  app.get('/auth/me', async (request, reply) => {
    const cookies = parseCookies(request.headers.cookie)
    const session = readSession(cookies[SESSION_COOKIE])
    if (!session) return reply.code(401).send(errorBody('UNAUTHORIZED', '请先登录'))
    return {
      user: {
        id: session.user_id,
        username: session.username,
        displayName: session.display_name,
        role: session.role,
      },
      expiresAt: session.expires_at,
    }
  })
}
