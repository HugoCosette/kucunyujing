import { requireAuth } from '../auth.js'
import { publish } from '../events.js'
import { acquireImportLock, commitImport, readImportLock, releaseImportLock } from '../imports.js'

// 导入提交接口（步骤 4）：一次请求 = 一份新事实层，服务端原子落库后广播 fact。
export default async function importRoutes(app) {
  app.addHook('preHandler', requireAuth)

  // 谁在导入 / 还有多久过期：客户端据此禁用「导入分表」
  app.get('/imports/lock', async () => ({ lock: readImportLock() }))

  // 开始清洗就先占锁：这样别人点「导入分表」会立刻被拦，不用等到提交那一刻
  app.post('/imports/lock', async (request) => {
    const user = request.user
    acquireImportLock({ userId: user.id, userName: user.displayName })
    return { lock: readImportLock() }
  })

  app.post('/imports', async (request) => {
    const user = request.user
    const result = commitImport(request.body, {
      userId: user.id,
      userName: user.displayName,
    })
    publish('fact', {
      by: user.displayName,
      snapshotId: result.snapshotId,
      factVersion: result.factVersion,
      dataDate: request.body?.importState?.dataDate ?? '',
    })
    return result
  })

  // 手动释放（异常中断后兜底；正常流程在 finally 里释放）
  app.delete('/imports/lock', async () => {
    releaseImportLock()
    return { ok: true }
  })
}
