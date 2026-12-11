import Fastify from 'fastify'

import { originAllowed } from './auth.js'
import { db } from './db.js'
import { env } from './env.js'
import authRoutes from './routes/auth.js'
import eventRoutes from './routes/events.js'
import importRoutes from './routes/imports.js'
import readRoutes from './routes/read.js'
import adminRoutes from './routes/admin.js'
import writeRoutes from './routes/write.js'

// 组装 Fastify 应用（不监听端口），index.js 负责启动、测试直接 import 这里。

export function buildServer({ logger } = {}) {
  const app = Fastify({
    logger: logger ?? { level: env.logLevel },
    // 生产在 Nginx 后面：request.ip 取 X-Forwarded-For，限流与审计才认得出真实来源。
    trustProxy: true,
    bodyLimit: env.bodyLimit,
  })

  // CSRF：非 GET 请求校验 Origin / Referer（详见 auth.js 的 originAllowed）
  app.addHook('preHandler', async (request, reply) => {
    if (originAllowed(request)) return undefined
    reply.code(403).send({ error: { code: 'BAD_ORIGIN', message: '请求来源不合法' } })
    return reply
  })

  app.setErrorHandler((error, request, reply) => {
    const status = Number(error.statusCode) >= 400 ? Number(error.statusCode) : 500
    if (status >= 500) request.log.error({ err: error }, 'request failed')
    reply.code(status).send({
      error: {
        code: error.code ?? (status >= 500 ? 'INTERNAL' : 'BAD_REQUEST'),
        message: status >= 500 ? '服务器内部错误' : error.message,
      },
      requestId: request.id,
    })
  })

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      error: { code: 'NOT_FOUND', message: `接口不存在：${request.method} ${request.url}` },
      requestId: request.id,
    })
  })

  app.get('/api/v1/health', async () => {
    const probe = db.prepare('SELECT 1 AS ok').get()
    return {
      ok: probe?.ok === 1,
      version: '2.0.0',
      serverTime: new Date().toISOString(),
    }
  })

  app.register(authRoutes, { prefix: '/api/v1' })
  app.register(readRoutes, { prefix: '/api/v1' })
  app.register(writeRoutes, { prefix: '/api/v1' })
  app.register(adminRoutes, { prefix: '/api/v1' })
  app.register(importRoutes, { prefix: '/api/v1' })
  app.register(eventRoutes, { prefix: '/api/v1' })
  return app
}
