#!/usr/bin/env node
/**
 * 备货决策系统 —— 一键部署到服务器 8088
 *
 * 在项目根目录执行：
 *   node deploy                 默认 --code：只更新代码，保留服务器数据与账号
 *   node deploy --data          只把本地 dev.db 及快照/明细湖覆盖到服务器
 *   node deploy --all           代码 + 数据一起更新（只停机一次）
 *
 * 本文件及配套文件位于 tools/deploy/：
 *   deploy.mjs             本地入口（构建、打包、上传、触发服务器更新）
 *   server-update.sh       服务器端更新脚本（每次运行自动同步到 /opt/kucun/update.sh）
 *   server.Dockerfile      后端镜像构建文件
 *   server.dockerignore    后端镜像排除规则
 *   nginx.conf             前端 nginx 配置（SPA 回退 + /api 反代 + SSE）
 *
 * 前提：本机 ~/.ssh/id_ed25519 已配置到服务器；服务器安全组已放行 TCP 8088。
 * 红线：只操作 /opt/kucun 与 kucun-* 容器，绝不触碰负责人原有服务与文件。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url))
const PROJECT = path.resolve(TOOLS_DIR, '..', '..')
const KEY = path.join(os.homedir(), '.ssh', 'id_ed25519')
const SERVER = 'root@8.166.117.48'
const REMOTE_BASE = '/opt/kucun'
const IS_WIN = process.platform === 'win32'
const SCP = IS_WIN ? 'C:\\Windows\\System32\\OpenSSH\\scp.exe' : 'scp'
const SSH = IS_WIN ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe' : 'ssh'

const mode = process.argv[2] || '--code'
if (['-h', '--help', '/?'].includes(mode)) {
  console.log([
    '用法：node deploy [--code|--data|--all]',
    '  --code  只更新前后端代码（默认），保留服务器数据与账号',
    '  --data  用本地 server/data/dev.db 覆盖服务器数据',
    '  --all   代码 + 数据一起更新',
  ].join('\n'))
  process.exit(0)
}
if (!['--code', '--data', '--all'].includes(mode)) {
  console.error(`未知参数：${mode}\n用法：node deploy [--code|--data|--all]`)
  process.exit(1)
}

function log(msg) {
  console.log(`[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${msg}`)
}

function run(cmd, args, opts = {}) {
  // shell: false 可直接传递含中文/空格的 Windows 路径，避免 cmd 代码页乱码
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: false, ...opts })
  if (r.error) {
    console.error(`命令启动失败: ${cmd} -> ${r.error.message}`)
    process.exit(1)
  }
  if (r.status !== 0) {
    console.error(`命令失败（退出码 ${r.status}）: ${cmd} ${args.join(' ')}`)
    process.exit(r.status || 1)
  }
}

function runNpm(args) {
  const npmCmd = IS_WIN ? 'npm.cmd' : 'npm'
  run(npmCmd, args, { cwd: PROJECT, shell: IS_WIN })
}

/** 纯 Node 写 tar.gz：强制 POSIX 正斜杠路径，避免 Windows 反斜杠污染 Linux 服务器 */
function createTarGz(entries, outFile) {
  const chunks = []
  let offset = 0
  for (const { name, filePath, isDir } of entries) {
    const stat = fs.statSync(filePath)
    const content = isDir ? Buffer.alloc(0) : fs.readFileSync(filePath)
    const header = Buffer.alloc(512, 0)
    const posixName = name.split(path.sep).join('/')
    header.write(posixName.slice(0, 100), 0, 'utf8')
    header.write(isDir ? '0000755\0' : '0000644\0', 100, 'ascii')
    header.write('0000000\0', 108, 'ascii')
    header.write('0000000\0', 116, 'ascii')
    header.write((isDir ? 0 : content.length).toString(8).padStart(11, '0') + '\0', 124, 'ascii')
    header.write(Math.floor(stat.mtimeMs / 1000).toString(8).padStart(11, '0') + '\0', 136, 'ascii')
    header.write('        ', 148, 'ascii')
    header.write(isDir ? '5' : '0', 156, 'ascii')
    header.write('ustar\0', 257, 'ascii')
    header.write('00', 263, 'ascii')
    let sum = 0
    for (const b of header) sum += b
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii')
    chunks.push(header)
    offset += 512
    if (!isDir && content.length) {
      chunks.push(content)
      offset += content.length
      const pad = (512 - (content.length % 512)) % 512
      if (pad) {
        chunks.push(Buffer.alloc(pad))
        offset += pad
      }
    }
  }
  chunks.push(Buffer.alloc(1024))
  fs.writeFileSync(outFile, zlib.gzipSync(Buffer.concat(chunks), { level: 6 }))
  return { count: entries.length, bytes: offset }
}

function collect(baseDir, excludes, entries) {
  if (!fs.existsSync(baseDir)) return
  entries.push({
    name: path.relative(PROJECT, baseDir).split(path.sep).join('/'),
    filePath: baseDir,
    isDir: true,
  })
  for (const name of fs.readdirSync(baseDir, { withFileTypes: true })) {
    const full = path.join(baseDir, name.name)
    const rel = path.relative(PROJECT, full).split(path.sep).join('/')
    if (excludes.some((ex) => rel === ex || rel.startsWith(ex + '/'))) continue
    if (name.isDirectory()) {
      collect(full, excludes, entries)
    } else if (name.isFile()) {
      entries.push({ name: rel, filePath: full, isDir: false })
    }
  }
}

function upload(localFile, remoteName) {
  run(
    SCP,
    ['-i', KEY, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', localFile, `${SERVER}:${remoteName}`],
  )
}

/** 每次部署前把 tools/deploy 下的服务器配置同步过去，保证脚本自包含 */
function syncServerConfigs() {
  const pairs = [
    ['server-update.sh', `${REMOTE_BASE}/update.sh`],
    ['server.Dockerfile', `${REMOTE_BASE}/kucun-api.Dockerfile`],
    ['server.dockerignore', `${REMOTE_BASE}/kucun-api.dockerignore`],
    ['nginx.conf', `${REMOTE_BASE}/nginx.conf`],
  ]
  for (const [localName, remotePath] of pairs) {
    const local = path.join(TOOLS_DIR, localName)
    if (!fs.existsSync(local)) {
      console.error(`缺少配套文件：${local}`)
      process.exit(1)
    }
    upload(local, remotePath)
  }
  run(SSH, ['-i', KEY, '-o', 'BatchMode=yes', SERVER, `chmod +x ${REMOTE_BASE}/update.sh`])
}

function triggerRemote() {
  run(SSH, ['-i', KEY, '-o', 'BatchMode=yes', SERVER, `bash ${REMOTE_BASE}/update.sh ${mode}`])
}

// ---------- 主流程 ----------
// Windows 控制台默认 GBK 会把服务器脚本的 UTF-8 中文日志显示成乱码，切到 UTF-8 代码页
if (IS_WIN) spawnSync('cmd.exe', ['/c', 'chcp 65001 >nul'], { stdio: 'ignore' })
if (!fs.existsSync(KEY)) {
  console.error(`找不到 SSH 私钥: ${KEY}`)
  process.exit(1)
}
log(`模式: ${mode} | 项目: ${PROJECT}`)
log('1/4 同步服务器端配置...')
syncServerConfigs()

if (mode === '--code' || mode === '--all') {
  log('2/4 构建前端并准备后端生产依赖...')
  runNpm(['run', 'build:server'])
  runNpm(['--prefix', 'server', 'ci', '--omit=dev'])

  const excludes = [
    'server/node_modules',
    'server/data',
    'server/test',
    'deploy/out',
    'server/Dockerfile',
    'server/.dockerignore',
    '.git',
  ]
  const entries = []
  for (const dir of ['dist', 'server', 'deploy']) collect(path.join(PROJECT, dir), excludes, entries)
  const codePkg = path.join(os.tmpdir(), 'kucun-code.tar.gz')
  const info = createTarGz(entries, codePkg)
  log(`代码包已生成: ${info.count} 项 / ${(fs.statSync(codePkg).size / 1024 / 1024).toFixed(1)} MB`)
  upload(codePkg, '/tmp/kucun-code.tar.gz')
}

if (mode === '--data' || mode === '--all') {
  log('合并本地 SQLite WAL 并打包数据...')
  const cpCode =
    "import { DatabaseSync } from 'node:sqlite'; const d = new DatabaseSync('server/data/dev.db'); console.log('checkpoint:', JSON.stringify(d.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all())); d.close();"
  let checkpoint = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', cpCode],
    { cwd: PROJECT, encoding: 'utf8' },
  )
  if (checkpoint.status !== 0) {
    checkpoint = spawnSync(
      process.execPath,
      ['--experimental-sqlite', '--input-type=module', '-e', cpCode],
      { cwd: PROJECT, encoding: 'utf8' },
    )
  }
  if (checkpoint.status !== 0) {
    console.error('WAL 合并失败:', checkpoint.stderr || checkpoint.stdout)
    process.exit(1)
  }
  log(checkpoint.stdout.trim())

  const entries = []
  collect(path.join(PROJECT, 'server', 'data'), ['server/data/dev.db-wal', 'server/data/dev.db-shm'], entries)
  if (!entries.some((e) => e.name === 'server/data/dev.db')) {
    console.error('找不到 server/data/dev.db，已终止')
    process.exit(1)
  }
  const dataPkg = path.join(os.tmpdir(), 'kucun-data.tar.gz')
  const info = createTarGz(entries, dataPkg)
  log(`数据包已生成: ${info.count} 项 / ${(fs.statSync(dataPkg).size / 1024 / 1024).toFixed(1)} MB（将覆盖服务器现有数据）`)
  upload(dataPkg, '/tmp/kucun-data.tar.gz')
}

log('3/4 触发服务器更新脚本...')
triggerRemote()
log('4/4 部署完成')
