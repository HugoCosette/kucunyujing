import path from 'node:path'
import { fileURLToPath } from 'node:url'

// 服务端配置一律来自环境变量，代码里只留本地开发的默认值。
// 生产用 /etc/kucun/kucun.env（0600），见 docs/需求文档/需求文档2.0服务器版本改造.md §8。

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_DATA_DIR = path.join(HERE, 'data')

function text(value, fallback = '') {
  const next = String(value ?? '').trim()
  return next || fallback
}

function integer(value, fallback) {
  const next = Number.parseInt(value, 10)
  return Number.isFinite(next) ? next : fallback
}

function boolean(value, fallback) {
  if (value === undefined || value === '') return fallback
  return /^(1|true|yes|on)$/i.test(String(value).trim())
}

const isProd = text(process.env.NODE_ENV, 'development') === 'production'

export const env = {
  isProd,
  port: integer(process.env.PORT, 3000),
  // 只监听本机，公网入口永远是 Nginx。
  host: text(process.env.HOST, '127.0.0.1'),
  dataDir: text(process.env.DATA_DIR, DEFAULT_DATA_DIR),
  dbPath: text(process.env.DB_PATH, path.join(DEFAULT_DATA_DIR, 'dev.db')),
  // 前端来源：生产必须配成 https://域名，非 GET 请求会按它校验 Origin / Referer。
  publicOrigin: text(process.env.PUBLIC_ORIGIN, ''),
  sessionDays: integer(process.env.SESSION_DAYS, 7),
  secureCookies: boolean(process.env.SECURE_COOKIES, isProd),
  logLevel: text(process.env.LOG_LEVEL, isProd ? 'info' : 'info'),
  workspaceId: text(process.env.WORKSPACE_ID, 'default'),
  workspaceName: text(process.env.WORKSPACE_NAME, '默认工作区'),
  // 上传上限：4 张分表清洗后的快照压缩包，留足余量。
  bodyLimit: integer(process.env.BODY_LIMIT, 256 * 1024 * 1024),
}

export const paths = {
  snapshots: path.join(env.dataDir, 'snapshots'),
  ledger: path.join(env.dataDir, 'ledger'),
  dictionary: path.join(env.dataDir, 'dictionary'),
  splitSource: path.join(env.dataDir, 'split-source'),
  uploads: path.join(env.dataDir, 'uploads'),
  archive: path.join(env.dataDir, 'archive'),
}
