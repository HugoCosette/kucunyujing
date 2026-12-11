// 订单类写接口的薄封装：只在 server 模式下用（local 模式走 store 里的本地实现）。
// 所有调用都返回服务端组装好的订单对象（含 receipts / revisions），调用方直接回填 store。

async function request(path, options = {}) {
  const hasBody = options.body !== undefined
  const response = await fetch(`/api/v1${path}`, {
    credentials: 'same-origin',
    // 只有带 body 才声明 JSON：DELETE 无 body 时带上这个头会被 Fastify 判 400
    headers: hasBody ? { 'Content-Type': 'application/json', ...(options.headers ?? {}) } : { ...(options.headers ?? {}) },
    ...options,
  })
  if (response.status === 401) {
    const error = new Error('未登录或登录已过期')
    error.code = 'UNAUTHORIZED'
    throw error
  }
  if (!response.ok) {
    let message = `请求失败（${response.status}）`
    try {
      const body = await response.json()
      message = body?.error?.message ?? message
    } catch {
      // 非 JSON 错误体
    }
    const error = new Error(message)
    error.code = response.status
    throw error
  }
  return response.json()
}

export function submitBatch(entries, idempotencyKey) {
  return request('/order-batches', {
    method: 'POST',
    body: JSON.stringify({ entries, idempotencyKey }),
  })
}

export function saveDraft(skuId, entries) {
  return request(`/drafts/${encodeURIComponent(skuId)}`, {
    method: 'PUT',
    body: JSON.stringify({ entries }),
  })
}

export async function cancelOrders(orderIds) {
  const cancelled = []
  for (const id of orderIds ?? []) {
    const result = await request(`/orders/${encodeURIComponent(id)}/cancel`, { method: 'POST' })
    cancelled.push(...(result.orders ?? []))
  }
  return cancelled
}

export async function patchOrder(id, patch) {
  const result = await request(`/orders/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
  return result.order
}

export async function addReceipt(orderId, qty, by = '') {
  const result = await request(`/orders/${encodeURIComponent(orderId)}/receipts`, {
    method: 'POST',
    body: JSON.stringify({ qty, by }),
  })
  return result.order
}

export async function patchReceipt(orderId, receiptId, action) {
  const result = await request(
    `/orders/${encodeURIComponent(orderId)}/receipts/${encodeURIComponent(receiptId)}`,
    { method: 'PATCH', body: JSON.stringify({ action }) },
  )
  return result.order
}

export function deleteOrder(id, password = '') {
  return request(`/orders/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: JSON.stringify({ password }),
  })
}

export function deleteBatch(batchId, password = '') {
  return request(`/order-batches/${encodeURIComponent(batchId)}`, {
    method: 'DELETE',
    body: JSON.stringify({ password }),
  })
}
