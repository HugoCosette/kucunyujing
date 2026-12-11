import { ElMessageBox } from 'element-plus'
import { isServerMode } from '@/data/repo'

// 危险操作的统一确认框（§3.7 护栏 1）。
// 服务端模式：必须输入当前账号密码，返回密码给调用方随请求带上（服务端会再验一次）；
// 本机模式：没有账号体系，退化成普通二次确认，返回空字符串。
// 用户点取消时抛错，调用方按 ElMessageBox 的老习惯 try/catch 即可。

export async function confirmDanger({ title, message, confirmButtonText = '确认执行' }) {
  if (!isServerMode) {
    await ElMessageBox.confirm(message, title, {
      type: 'warning',
      confirmButtonText,
      cancelButtonText: '取消',
    })
    return ''
  }

  const { value } = await ElMessageBox.prompt(message, title, {
    type: 'warning',
    confirmButtonText,
    cancelButtonText: '取消',
    inputType: 'password',
    inputPlaceholder: '当前账号密码',
    inputValidator: (input) => (String(input ?? '').trim() ? true : '请输入密码'),
  })
  return String(value ?? '').trim()
}

/** 只取密码（已在外层确认过影响范围时用） */
export async function promptPassword(message = '请输入当前账号密码确认。', title = '确认身份') {
  if (!isServerMode) return ''
  const { value } = await ElMessageBox.prompt(message, title, {
    confirmButtonText: '确认',
    cancelButtonText: '取消',
    inputType: 'password',
    inputPlaceholder: '当前账号密码',
    inputValidator: (input) => (String(input ?? '').trim() ? true : '请输入密码'),
  })
  return String(value ?? '').trim()
}
