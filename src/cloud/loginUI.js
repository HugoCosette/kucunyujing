// 登录界面：不依赖 Pinia / 路由，挂载主应用之前就能显示。
// 用户名随意，密码全团队统一；成功后把用户名存到本机，下次直接进入。
import { readLastUserName, readAccount, signIn } from './account.js'

let overlay = null

export function hideLogin() {
  overlay?.remove()
  overlay = null
}

function field(labelText, type, value) {
  const wrap = document.createElement('label')
  wrap.style.cssText = 'display:block;text-align:left;margin-bottom:14px'
  const label = document.createElement('span')
  label.textContent = labelText
  label.style.cssText = 'display:block;font-size:13px;color:#606266;margin-bottom:6px'
  const input = document.createElement('input')
  input.type = type
  input.value = value ?? ''
  input.style.cssText =
    'width:100%;height:38px;padding:0 12px;box-sizing:border-box;border:1px solid #dcdfe6;border-radius:6px;font-size:14px;outline:none;background:#fff;color:#303133'
  wrap.append(label, input)
  return { wrap, input }
}

// 未登录时显示登录卡片，登录成功后 resolve。
export function showLogin(message = '') {
  if (overlay) return Promise.resolve(readAccount())
  return new Promise((resolve) => {
    overlay = document.createElement('div')
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:#f5f7fa;font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif'

    const card = document.createElement('div')
    card.style.cssText =
      'background:#fff;border:1px solid #e4e7ed;border-radius:12px;padding:30px 34px;width:340px;box-shadow:0 8px 24px rgba(0,0,0,.06)'

    const title = document.createElement('div')
    title.textContent = '布料备货决策系统'
    title.style.cssText = 'font-size:19px;font-weight:600;color:#303133;margin-bottom:6px;text-align:center'

    const hint = document.createElement('div')
    hint.textContent = message || '请填写用户名进入（多人共享同一份数据）'
    hint.style.cssText = 'font-size:12px;color:#909399;margin-bottom:20px;text-align:center;line-height:1.5'

    const nameField = field('用户名（随便填，用于记录操作人）', 'text', readLastUserName())
    const passField = field('密码', 'password', '')

    const error = document.createElement('div')
    error.style.cssText = 'font-size:12px;color:#f56c6c;margin-top:2px;margin-bottom:10px;min-height:16px'

    const button = document.createElement('button')
    button.textContent = '进入'
    button.style.cssText =
      'width:100%;height:40px;border:0;border-radius:6px;background:#409eff;color:#fff;font-size:14px;cursor:pointer'

    const submit = () => {
      try {
        const account = signIn(nameField.input.value, passField.input.value)
        hideLogin()
        resolve(account)
      } catch (err) {
        error.textContent = err?.message || '无法进入'
        button.disabled = false
      }
    }
    button.onclick = submit
    for (const input of [nameField.input, passField.input]) {
      input.onkeydown = (event) => {
        if (event.key === 'Enter') submit()
      }
    }

    card.append(title, hint, nameField.wrap, passField.wrap, error, button)
    overlay.appendChild(card)
    document.body.appendChild(overlay)
    nameField.input.focus()
    if (nameField.input.value) passField.input.focus()
  })
}
