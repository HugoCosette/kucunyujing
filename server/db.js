import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { env } from './env.js'

// 数据库唯一入口：打开 SQLite（WAL）、跑迁移、暴露同步查询句柄。
// 用 Node 内置 node:sqlite，不装原生模块 —— 2C2G 服务器上省掉编译依赖与 node-gyp。
// 要求 Node >= 24（Node 22 需要 --experimental-sqlite 才能用 node:sqlite）。

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = path.join(HERE, 'migrations')

fs.mkdirSync(env.dataDir, { recursive: true })
fs.mkdirSync(path.dirname(env.dbPath), { recursive: true })

export const db = new DatabaseSync(env.dbPath)

// WAL：读写不互相堵；synchronous=NORMAL 在 WAL 下足够安全且快。
db.exec('PRAGMA journal_mode = WAL')
db.exec('PRAGMA synchronous = NORMAL')
db.exec('PRAGMA foreign_keys = ON')
db.exec('PRAGMA busy_timeout = 5000')

export function migrate() {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)',
  )
  const applied = new Set(
    db.prepare('SELECT name FROM schema_migrations').all().map((row) => row.name),
  )
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort()

  const fresh = []
  for (const file of files) {
    if (applied.has(file)) continue
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8')
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(sql)
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(
        file,
        new Date().toISOString(),
      )
      db.exec('COMMIT')
      fresh.push(file)
    } catch (error) {
      db.exec('ROLLBACK')
      throw new Error(`数据库迁移失败 ${file}: ${error.message}`)
    }
  }
  return fresh
}

/** 一个事务包住多条写：任何一步抛错就整体回滚 */
export function transaction(action) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function nowIso() {
  return new Date().toISOString()
}
