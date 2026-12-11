import process from 'node:process'

import { hashPassword, newId } from '../auth.js'
import { db, migrate, nowIso } from '../db.js'
import { ensureDirs, ensureWorkspace } from '../store.js'

// 建 / 重置账号：
//   node scripts/create-admin.mjs --username admin --name "管理员"
//   密码交互输入（不回显），也可用 --password 或环境变量 KUCUN_ADMIN_PASSWORD 传（脚本化用）。
// 已存在的账号走「重置密码 + 启用」，不会重复建。

function arg(name, fallback = '') {
  const index = process.argv.indexOf(name)
  if (index < 0) return fallback
  return String(process.argv[index + 1] ?? fallback)
}

function fail(message) {
  console.error(`✗ ${message}`)
  process.exit(1)
}

function askHidden(question) {
  if (!process.stdin.isTTY) {
    // 管道输入（CI / 脚本）：直接读一行
    return new Promise((resolve) => {
      let value = ''
      process.stdin.setEncoding('utf8')
      process.stdin.on('data', (chunk) => {
        value += chunk
      })
      process.stdin.on('end', () => resolve(value.split(/\r?\n/)[0] ?? ''))
      process.stdin.resume()
    })
  }
  return new Promise((resolve) => {
    process.stdout.write(question)
    const stdin = process.stdin
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    let value = ''
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          stdin.setRawMode(false)
          stdin.pause()
          stdin.removeListener('data', onData)
          process.stdout.write('\n')
          resolve(value)
          return
        }
        if (char === '\u0003') {
          process.stdout.write('\n')
          process.exit(1)
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1)
          continue
        }
        value += char
      }
    }
    stdin.on('data', onData)
  })
}

ensureDirs()
migrate()
ensureWorkspace()

const username = arg('--username', 'admin').trim()
const displayName = arg('--name', username).trim() || username
let password = arg('--password') || process.env.KUCUN_ADMIN_PASSWORD || ''

if (!username) fail('--username 不能为空')
if (!password) {
  password = await askHidden(`为 ${username} 设置初始密码（至少 12 位，输入不回显）：`)
  if (process.stdin.isTTY && password) {
    const again = await askHidden('再输入一次确认：')
    if (again !== password) fail('两次输入的密码不一致')
  }
}
if (password.length < 12) fail('密码至少 12 位')

const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username)
const at = nowIso()

if (existing) {
  db.prepare('UPDATE users SET password_hash = ?, display_name = ?, enabled = 1, updated_at = ? WHERE id = ?').run(
    hashPassword(password),
    displayName,
    at,
    existing.id,
  )
  console.log(`✓ 已重置账号 ${username} 的密码（id=${existing.id}）`)
} else {
  const id = newId('usr')
  db.prepare(
    'INSERT INTO users (id, username, display_name, password_hash, role, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
  ).run(id, username, displayName, hashPassword(password), 'admin', at, at)
  console.log(`✓ 已创建账号 ${username}（id=${id}，角色 admin）`)
}

console.log('  首次登录后请到「配置板块 → 账号」修改密码（步骤 3 提供界面）。')
