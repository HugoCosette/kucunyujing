// SSE 变更广播：进程内一张订阅表 + 最近 100 条事件。
// 断线重连带 Last-Event-ID：还在缓存里就补发，落后太多就发 sync 让客户端重新 bootstrap。

const HISTORY_LIMIT = 100
const clients = new Set()
const history = []
let seq = 0

function frame(event) {
  return `event: change\nid: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`
}

export function subscribe(res) {
  clients.add(res)
  return () => clients.delete(res)
}

export function publish(type, data = {}) {
  seq += 1
  const event = { id: seq, type, at: new Date().toISOString(), ...data }
  history.push(event)
  while (history.length > HISTORY_LIMIT) history.shift()
  const payload = frame(event)
  for (const res of clients) {
    try {
      res.write(payload)
    } catch {
      clients.delete(res)
    }
  }
  return event
}

export function currentSeq() {
  return seq
}

/** 客户端上次看到 lastId 之后的事件；落后超过缓存返回 null（要重新 bootstrap） */
export function since(lastId) {
  const id = Number(lastId) || 0
  if (!id) return []
  if (!history.length) return id >= seq ? [] : null
  const oldest = history[0].id
  if (id < oldest - 1) return null
  return history.filter((event) => event.id > id)
}

export function clientCount() {
  return clients.size
}

export { frame }
