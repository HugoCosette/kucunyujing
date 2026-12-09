#!/usr/bin/env node
// 把云端版源码同步到发布用的精简副本。
// 原项目 release/ 423MB、docs/测试数据 155MB 会把发布包撑爆（413），
// 所以线上跑的是只含运行必需文件的副本，这里负责让它和源码保持一致。
//
// 用法：node tools/sync-deploy.mjs <发布副本目录>
//   例：node tools/sync-deploy.mjs "C:/Users/Administrator/WorkBuddy/2026-12-09-10-12-46/deploy-kucun"

import { cp, mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const target = process.argv[2]

if (!target) {
  console.error('缺少发布副本目录。用法：node tools/sync-deploy.mjs <目录>')
  process.exit(1)
}

const to = resolve(target)

// 只同步运行时真正需要的：src 全量、public、清洗引擎与其缓存、以及构建配置。
const ENTRIES = [
  'src',
  'public',
  'index.html',
  'package.json',
  'package-lock.json',
  'vite.config.js',
  'jsconfig.json',
  'tools/cleaning/engine.mjs',
  'tools/cleaning/cache',
]

for (const entry of ENTRIES) {
  const from = join(here, entry)
  const dest = join(to, entry)
  await mkdir(dirname(dest), { recursive: true })
  await cp(from, dest, { recursive: true, force: true })
  console.log(`✓ ${entry}`)
}

console.log(`\n已同步到 ${to}`)
console.log('下一步：用同一个 applicationId 重新发布，然后让使用者 Ctrl+F5。')
