import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

// 批量开 / 重置账号（幂等，只在服务器上跑）：
//   cd /opt/kucun/app
//   node server/scripts/ensure-users.mjs --range admin1-10 --password beihuo
//   node server/scripts/ensure-users.mjs --range admin1-10 --password beihuo --disable-others
//
// 与网页「账号管理」的区别：这里按参数直接写库，用于首次下发 / 一次性铺开一批账号；
// 账号已存在时重置密码并启用（不会重复建），可选把名单以外的账号停用（踢掉它们的会话）。
// 注意：接口与网页要求新密码 ≥ 6 位，这里是管理员在服务器上直接设定的初始密码，按传入值写入，
//       建议这批人第一次登录后各自改成自己的密码（顶部账号菜单 → 修改我的密码）。

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_DIR = path.join(HERE, '..')

// 脚本不在 systemd 里跑，没有 EnvironmentFile；有 server/.env 就先读进来，
// 这样在服务器上直接 `node server/scripts/ensure-users.mjs ...` 就能连到生产库。
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const text = line.trim()
    if (!text || text.startsWith('#')) continue
    const index = text.indexOf('=')
    if (index <= 0) continue
    const key = text.slice(0, index).trim()
    if (process.env[key] !== undefined) continue
    let value = text.slice(index + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    process.env[key] = value
  }
}

loadDotEnv(path.join(SERVER_DIR, '.env'))

const { hashPassword, destroyUserSessions, newId } = await import('../auth.js')
const { db, migrate, nowIso } = await import('../db.js')
const { ensureDirs, ensureWorkspace, audit } = await import('../store.js')

const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{3,32}$/
const WEAK_PASSWORD = 6

function arg(name, fallback = '') {
  const index = process.argv.indexOf(name)
  if (index < 0) return fallback
  return String(process.argv[index + 1] ?? fallback)
}

function fail(message) {
  console.error(`✗ ${message}`)
  process.exit(1)
}

/** admin1-10 → ['admin1', … 'admin10'] */
function expandRange(spec) {
  const matched = /^(.+?)(\d+)-(\d+)$/.exec(String(spec ?? '').trim())
  if (!matched) fail('--range 格式应为 前缀N-M，例如 admin1-10')
  const [, prefix, fromText, toText] = matched
  const from = Number(fromText)
  const to = Number(toText)
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) fail('--range 的数字区间不合法')
  if (to - from + 1 > 200) fail('--range 一次最多 200 个账号')
  const width = fromText.length === toText.length ? fromText.length : 0
  const names = []
  for (let index = from; index <= to; index += 1) {
    names.push(`${prefix}${width ? String(index).padStart(width, '0') : index}`)
  }
  return names
}

ensureDirs()
migrate()
ensureWorkspace()

const rangeSpec = arg('--range')
const listSpec = arg('--usernames')
const password = arg('--password') || process.env.KUCUN_USERS_PASSWORD || ''
const namePrefix = arg('--name-prefix')
const disableOthers = process.argv.includes('--disable-others')
const dryRun = process.argv.includes('--dry-run')

const usernames = listSpec
  ? listSpec
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  : rangeSpec
    ? expandRange(rangeSpec)
    : []

if (!usernames.length) fail('用 --range admin1-10 或 --usernames a,b,c 指定账号')
if (!password) fail('用 --password 指定初始密码（也可用环境变量 KUCUN_USERS_PASSWORD）')
for (const name of usernames) {
  if (!USERNAME_PATTERN.test(name)) fail(`账号 ${name} 不合法（3–32 位字母、数字、点、下划线、短横线）`)
}

if (password.length < WEAK_PASSWORD) {
  console.warn(`! 密码只有 ${password.length} 位（不足 ${WEAK_PASSWORD} 位）：能登录，但网页「重置密码」不会接受这么短的密码`)
}

console.log(`库：${process.env.DB_PATH ?? '(默认 dev.db)'}`)
console.log(`名单：${usernames.length} 个 → ${usernames.join(', ')}`)
if (disableOthers) console.log('其它账号：会被停用并踢下线')
if (dryRun) console.log('--dry-run：只看计划，不写库\n')

const wanted = new Set(usernames)
const hash = hashPassword(password)
const at = nowIso()
const created = []
const reset = []

for (const name of usernames) {
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(name)
  const displayName = namePrefix ? `${namePrefix}${name.replace(/^\D+/, '') || name}` : name
  if (dryRun) {
    ;(existing ? reset : created).push(name)
    continue
  }
  if (existing) {
    db.prepare(
      'UPDATE users SET password_hash = ?, display_name = ?, enabled = 1, updated_at = ? WHERE id = ?',
    ).run(hash, displayName, at, existing.id)
    destroyUserSessions(existing.id)
    audit({ userId: null, userName: '服务器脚本', action: 'user.resetPassword', targetType: 'user', targetId: existing.id })
    reset.push(name)
  } else {
    const id = newId('usr')
    db.prepare(
      `INSERT INTO users (id, username, display_name, password_hash, role, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'admin', 1, ?, ?)`,
    ).run(id, name, displayName, hash, at, at)
    audit({ userId: null, userName: '服务器脚本', action: 'user.create', targetType: 'user', targetId: id })
    created.push(name)
  }
}

const disabled = []
if (disableOthers) {
  const others = db
    .prepare('SELECT id, username FROM users WHERE enabled = 1')
    .all()
    .filter((row) => !wanted.has(row.username))
  for (const row of others) {
    if (dryRun) {
      disabled.push(row.username)
      continue
    }
    db.prepare('UPDATE users SET enabled = 0, updated_at = ? WHERE id = ?').run(at, row.id)
    destroyUserSessions(row.id)
    audit({ userId: null, userName: '服务器脚本', action: 'user.update', targetType: 'user', targetId: row.id, detail: { enabled: false } })
    disabled.push(row.username)
  }
}

console.log('')
console.log(`✓ 新建 ${created.length} 个${created.length ? `：${created.join(', ')}` : ''}`)
console.log(`✓ 重置密码并启用 ${reset.length} 个${reset.length ? `：${reset.join(', ')}` : ''}`)
if (disableOthers) console.log(`✓ 停用 ${disabled.length} 个${disabled.length ? `：${disabled.join(', ')}` : ''}`)
console.log('')
console.log('下一步：打开站点用其中任意一个账号登录；建议每人第一次登录后在右上角账号菜单里改成自己的密码。')
