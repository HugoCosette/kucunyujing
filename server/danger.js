import { audit } from './store.js'
import { verifyUserPassword } from './users.js'

// 危险操作二次确认（§3.7 护栏 1）：服务端只认当前账号密码。
// 前端弹窗只是提示，真正拦截在这里——知道 URL 也绕不过去。

export const PASSWORD_REQUIRED = 'PASSWORD_REQUIRED'
export const PASSWORD_INVALID = 'PASSWORD_INVALID'

export function requireDangerPassword(request, action) {
  const password = String(request.body?.password ?? '')
  if (!password) {
    throw Object.assign(new Error('这是危险操作，请输入当前账号密码确认'), {
      statusCode: 428,
      code: PASSWORD_REQUIRED,
    })
  }
  if (!verifyUserPassword(request.user?.id, password)) {
    audit({
      userId: request.user?.id ?? null,
      userName: request.user?.displayName ?? '',
      action: 'danger.password_failed',
      targetType: 'danger',
      targetId: String(action ?? ''),
      detail: { action: action ?? '' },
      ip: request.ip,
    })
    throw Object.assign(new Error('密码不正确，操作已取消'), {
      statusCode: 403,
      code: PASSWORD_INVALID,
    })
  }
}
