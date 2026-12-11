import { auditActions, listAudit } from '../audit.js'
import { requireAuth } from '../auth.js'
import { requireDangerPassword } from '../danger.js'
import { publish } from '../events.js'
import { audit } from '../store.js'
import { exportTransfer, restoreTransfer } from '../transfer.js'
import { changeOwnPassword, createUser, listUsers, updateUser } from '../users.js'

// 步骤 6 的收尾接口：操作历史、账号管理、全量备份 / 恢复。
// 单角色阶段所有登录账号都能调；以后加角色只需在这里加一层 role 判断。

function actor(request) {
  return {
    userId: request.user?.id ?? null,
    userName: request.user?.displayName ?? '',
    ip: request.ip,
  }
}

function stamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
}

export default async function adminRoutes(app) {
  app.addHook('preHandler', requireAuth)

  // ---- 操作历史 ----
  app.get('/audit', async (request) => {
    const query = request.query ?? {}
    const result = listAudit({
      from: String(query.from ?? ''),
      to: String(query.to ?? ''),
      userId: String(query.userId ?? ''),
      action: String(query.action ?? ''),
      targetType: String(query.targetType ?? ''),
      keyword: String(query.keyword ?? ''),
      limit: Number(query.limit ?? 50),
      offset: Number(query.offset ?? 0),
    })
    return { ...result, actions: auditActions() }
  })

  // ---- 账号管理 ----
  app.get('/users', async () => ({ users: listUsers() }))

  app.post('/users', async (request, reply) => {
    const { userId, userName, ip } = actor(request)
    const body = request.body ?? {}
    const user = createUser({
      username: body.username,
      displayName: body.displayName,
      password: body.password,
      role: body.role ?? 'admin',
    })
    audit({
      userId,
      userName,
      action: 'user.create',
      targetType: 'user',
      targetId: user.id,
      detail: { username: user.username, displayName: user.displayName },
      ip,
    })
    reply.code(201)
    return { user }
  })

  app.patch('/users/:id', async (request) => {
    const { userId, userName, ip } = actor(request)
    const body = request.body ?? {}
    const user = updateUser(
      request.params.id,
      { displayName: body.displayName, enabled: body.enabled, password: body.password, role: body.role },
      { actorId: userId },
    )
    audit({
      userId,
      userName,
      action: user.passwordReset ? 'user.resetPassword' : 'user.update',
      targetType: 'user',
      targetId: user.id,
      detail: {
        username: user.username,
        enabled: user.enabled,
        displayName: user.displayName,
        passwordReset: user.passwordReset,
      },
      ip,
    })
    return { user }
  })

  // 本人改密码：验旧密码，成功后其它会话失效（当前这台继续用）
  app.post('/auth/password', async (request) => {
    const { userId, userName, ip } = actor(request)
    const body = request.body ?? {}
    changeOwnPassword(userId, {
      currentPassword: body.currentPassword,
      newPassword: body.newPassword,
      sessionId: request.sessionId,
    })
    audit({ userId, userName, action: 'user.changePassword', targetType: 'user', targetId: userId ?? '', ip })
    return { ok: true }
  })

  // ---- 全量备份 / 恢复（与单机版导出文件同一格式）----
  app.get('/admin/export', async (request, reply) => {
    const { userId, userName, ip } = actor(request)
    const payload = exportTransfer()
    audit({ userId, userName, action: 'transfer.export', targetType: 'workspace', ip })
    reply.header('Content-Type', 'application/json')
    reply.header('Content-Disposition', `attachment; filename="kucun-backup-${stamp()}.json"`)
    reply.header('Cache-Control', 'no-store')
    return payload
  })

  // 恢复：整体替换业务数据（账号与会话保留），必须重输密码
  app.post('/admin/restore-transfer', async (request) => {
    requireDangerPassword(request, 'transfer.restore')
    const { userId, userName, ip } = actor(request)
    const result = restoreTransfer(request.body?.data ?? request.body?.payload ?? null, {
      userId,
      userName,
    })
    publish('fact', { by: userName, restored: true, ...result })
    audit({
      userId,
      userName,
      action: 'transfer.restore',
      targetType: 'workspace',
      detail: result,
      ip,
    })
    return result
  })
}
