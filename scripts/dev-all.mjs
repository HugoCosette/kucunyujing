// 一条命令同时起本地服务端（127.0.0.1:3000）与服务端模式前端（Vite + /api 代理）。
// 零依赖：直接用当前 Node 进程启动两边，任一边退出时停掉另一边。
import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js')
const children = []
let shuttingDown = false

function stopChild(child) {
  if (child.exitCode !== null || child.killed) return
  if (process.platform === 'win32') {
    // node --watch 会再拉一个子进程，Windows 上要按进程树结束
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    child.kill()
  }
}

function shutdown(code) {
  if (shuttingDown) return
  shuttingDown = true
  for (const child of children) stopChild(child)
  process.exit(code)
}

function launch(name, args, cwd) {
  const child = spawn(process.execPath, args, { cwd, stdio: 'inherit' })
  child.on('error', (err) => {
    console.error(`[${name}] 启动失败: ${err.message}`)
    shutdown(1)
  })
  child.on('exit', (code, signal) => {
    if (shuttingDown) return
    console.log(`[${name}] 已退出（${signal ?? code}），停止另一进程`)
    shutdown(code ?? 1)
  })
  children.push(child)
}

launch('server', ['--disable-warning=ExperimentalWarning', '--watch', 'index.js'], path.join(root, 'server'))
launch('web', [viteBin, '--mode', 'server', '--open'], root)

process.on('SIGINT', () => shutdown(130))
process.on('SIGTERM', () => shutdown(143))
