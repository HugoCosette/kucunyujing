import { requireAuth } from '../auth.js'
import { currentSeq, frame, since, subscribe } from '../events.js'

// SSE 变更流：一条长连接，服务端主动推；浏览器断线自动重连（EventSource 内置）。
export default async function eventRoutes(app) {
  app.addHook('preHandler', requireAuth)

  app.get('/events', async (request, reply) => {
    const lastId = Number(request.headers['last-event-id'] ?? request.query?.lastEventId ?? 0)

    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Nginx 侧也别缓冲
      'X-Accel-Buffering': 'no',
    })
    reply.raw.write('retry: 3000\n\n')

    // 断线重连：能补就补，落后太多就让客户端重新 bootstrap
    const missed = since(lastId)
    if (missed === null) {
      reply.raw.write(
        frame({ id: currentSeq(), type: 'sync', at: new Date().toISOString(), reason: 'history-lost' }),
      )
    } else {
      for (const event of missed) reply.raw.write(frame(event))
    }

    const unsubscribe = subscribe(reply.raw)
    const keepAlive = setInterval(() => {
      try {
        reply.raw.write(': keep-alive\n\n')
      } catch {
        // 连接已断，close 事件会清理
      }
    }, 25000)

    // 必须监听「响应」的 close：GET 请求体一读完 request 就会触发 close，
    // 挂 request.raw 会让连接刚建立就被关掉（浏览器表现为 ERR_CONNECTION_RESET、每 3 秒重连）。
    reply.raw.on('close', () => {
      clearInterval(keepAlive)
      unsubscribe()
    })
  })
}
