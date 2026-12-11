import { buildServer } from './app.js'
import { migrate } from './db.js'
import { env } from './env.js'
import { cleanupOrphanFiles } from './imports.js'
import { installSeed } from './seed.js'
import { ensureDirs, ensureWorkspace } from './store.js'

// 启动顺序：建目录 → 跑迁移 → 保证工作区存在 → 清理孤儿文件 → 空库装种子 → 起 HTTP。
// 只监听 127.0.0.1；公网入口是 Nginx（见 docs/需求文档/需求文档2.0服务器版本改造.md §8）。

ensureDirs()
const migrated = migrate()
const workspace = ensureWorkspace()
const orphans = cleanupOrphanFiles()
const seeded = installSeed()

const app = buildServer()

try {
  await app.listen({ port: env.port, host: env.host })
  app.log.info(
    {
      port: env.port,
      host: env.host,
      dataDir: env.dataDir,
      db: env.dbPath,
      workspace: workspace.id,
      migrations: migrated,
      orphanFilesRemoved: orphans,
      seeded,
    },
    'kucun server ready',
  )
} catch (error) {
  app.log.error(error, 'failed to start')
  process.exit(1)
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    app.log.info({ signal }, 'shutting down')
    await app.close()
    process.exit(0)
  })
}
