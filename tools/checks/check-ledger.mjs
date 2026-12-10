// 销售明细湖自检：日期清单 / 忽略 / 并入幂等 / 13 个月裁剪 / 分表快照 / 导出结构。
//
// 用法：node tools/checks/check-ledger.mjs（任意目录执行均可）
//
// 湖本身跑在 IndexedDB 上，Node 里没有，所以这里用内存替身接住 src/data/db.js；
// 其余全部走真实代码（salesLedger / salesCoverage / splitSourceSnapshot / xlsxWrite），
// 校验口径与网页完全一致。任何一项不符就以非零码退出。

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const STUB_DB = `
const stores = new Map()
function bucket(name) {
  if (!stores.has(name)) stores.set(name, new Map())
  return stores.get(name)
}
export const STORE_META = 'meta'
export const STORE_SNAPSHOTS = 'snapshots'
export const STORE_DOCUMENTS = 'documents'
export const STORE_SALES_LEDGER = 'salesLedger'
export const STORE_SEED = 'seedLedger'
export function isIndexedDbAvailable() { return true }
export function openDb() { return Promise.resolve({}) }
export async function dbGet(store, key) { return bucket(store).get(key) ?? undefined }
export async function dbGetAll(store) { return [...bucket(store).values()] }
export async function dbPut(store, value) { const k = value.key ?? value.month; bucket(store).set(k, value); return k }
export async function dbDelete(store, key) { bucket(store).delete(key) }
export async function dbClear(store) { bucket(store).clear() }
`

// 字典在浏览器里是 ?url 资源，Node 读不到，直接从磁盘读同一份内置字典。
const STUB_CACHE = (root) => `
import fs from 'node:fs'
const read = (name) => JSON.parse(fs.readFileSync(${JSON.stringify(root)} + '/' + name, 'utf8'))
let cached = null
export const CLEANING_CACHE_ROLE_IDS = ['产品资料', 'rates']
export function loadBundledCleaningCache() {
  if (!cached) cached = Promise.resolve({ rates: read('rates.json'), productMaster: read('productMaster.json'), meta: read('meta.json'), source: 'bundled' })
  return cached
}
export function loadCleaningCache() { return loadBundledCleaningCache() }
export function invalidateCleaningCache() { cached = null }
export function isCachedRole(id) { return CLEANING_CACHE_ROLE_IDS.includes(id) }
export async function readCleaningCacheStatus() {
  const cache = await loadBundledCleaningCache()
  const names = new Set((cache.rates ?? []).map((row) => String(row?.品名 ?? '').trim()))
  let missing = 0
  for (const row of cache.productMaster ?? []) {
    if (String(row?.单位 ?? '').trim() !== '码') continue
    if (!names.has(String(row?.品名 ?? '').trim())) missing += 1
  }
  return { productMaster: cache.productMaster.length, rates: cache.rates.length, source: 'bundled', updatedAt: '', missingRateSkuCount: missing }
}
`

const CACHE_ROOT = path.join(ROOT, 'tools', 'cleaning', 'cache')

const stub = {
  name: 'ledger-check-stub',
  enforce: 'pre',
  resolveId(id, importer) {
    if (id === './db.js' && String(importer ?? '').includes('/src/data/')) return '\0stub-db'
    if (id === './cleaningCache' || id === '@/utils/cleaningCache') return '\0stub-cache'
    return null
  },
  load(id) {
    if (id === '\0stub-db') return STUB_DB
    if (id === '\0stub-cache') return STUB_CACHE(CACHE_ROOT)
    return null
  },
}

const server = await createServer({
  root: ROOT,
  configFile: path.join(ROOT, 'vite.config.js'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
  plugins: [stub],
})

const { SALES_LEDGER_FIELDS, runCleaning } = await server.ssrLoadModule('/src/cleaning/engine.js')
const ledger = await server.ssrLoadModule('/src/data/salesLedger.js')
const seedMod = await server.ssrLoadModule('/src/data/seedLedger.js')
const coverageMod = await server.ssrLoadModule('/src/data/salesCoverage.js')
const snapshotMod = await server.ssrLoadModule('/src/data/splitSourceSnapshot.js')
const { buildWorkbook } = await server.ssrLoadModule('/src/utils/xlsxWrite.js')

const failures = []
function record(ok, message) {
  if (!ok) failures.push(message)
  return ok
}
function same(label, actual, expected) {
  return record(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`,
  )
}

const SYSTEM_DAY = '2026-12-03'
const WINDOW = coverageMod.coverageWindow(SYSTEM_DAY)

function daysBetween(from, to) {
  const list = []
  let cursor = from
  while (cursor <= to) {
    list.push(cursor)
    cursor = addDay(cursor)
  }
  return list
}
function addDay(day) {
  const [year, month, date] = day.split('-').map(Number)
  const next = new Date(Date.UTC(year, month - 1, date + 1))
  const pad = (value) => String(value).padStart(2, '0')
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`
}
function rowsOf(day, count, product = '布') {
  return Array.from({ length: count }, (_, index) => ({
    品名: `${product}${index}`,
    颜色: '白',
    单位: 'kg',
    出库数量: '10',
    做账日期: day,
    客户: `客户${index}`,
  }))
}
async function mergeDays(days, perDay = 3) {
  const session = ledger.createSalesLedgerSession()
  for (const day of days) for (const row of rowsOf(day, perDay)) session.collect(row, day)
  return session.commit()
}

// —— 1. 销售日历（纯函数）——
console.log('销售日历')
{
  const all = daysBetween(WINDOW.start, WINDOW.end)
  same('期望窗口天数', all.length, 365)
  // 窗口只到昨天：今天（系统日）落在窗外，日历上用绿框标出来，不算缺口
  same('窗口终点是昨天', WINDOW.end, '2026-12-02')
  same('窗口不含今天', WINDOW.end < SYSTEM_DAY, true)

  const full = coverageMod.buildSalesCoverage({
    entries: [{ month: 'x', rowCount: all.length, days: all, minDay: all[0], maxDay: all.at(-1), bytes: 1 }],
    ignoreDays: [],
    systemDay: SYSTEM_DAY,
  })
  same('整年完整 · ok', full.ok, true)
  same('整年完整 · 缺口数', full.missingCount, 0)
  same(
    '整年完整 · 覆盖窗口内全绿',
    full.dayStatus
      .filter((item) => item.day >= WINDOW.start && item.day <= WINDOW.end)
      .every((item) => item.state === 'data'),
    true,
  )
  same('日历不含今天（今天在窗外）', full.dayStatus.some((item) => item.day === SYSTEM_DAY), false)

  // 三层窗口：存储（湖内）/ 启用（参与计算）/ 覆盖（判缺）
  same('启用窗口 · 起点', full.activeFrom, '2025-12-01')
  same('启用窗口 · 终点', full.activeTo, '2026-12-02')
  same('启用窗口 · 13 个自然月', full.activeMonths, 13)
  same('启用窗口 · 月份清单数', full.activeMonthKeys.length, 13)
  same('网格 · 框住整月从 12-01 起', full.gridStart, '2025-12-01')
  same('网格 · 到昨天为止', full.gridEnd, '2026-12-02')
  same('参与计算的天仍是 active（哪怕在覆盖窗口外）', full.dayStatus.find((item) => item.day === '2025-12-01').active, true)
  // 颜色只讲事实：过去的天没行就是缺（白格），哪怕它早于最近一年；只是不计入「缺 N 天」
  same('覆盖窗口外、过去的天没行 → 仍是缺（白格）', full.dayStatus.find((item) => item.day === '2025-12-01').state, 'missing')
  same('覆盖窗口外，但不计缺口（数字仍为 0）', full.missingCount, 0)
  same('启用窗口内的天标 active', full.dayStatus.find((item) => item.day === '2026-06-10').active, true)

  // 数据日超前（排期排到以后）：网格要画到数据日，不许截断；框外的天标存档
  const ahead = coverageMod.buildSalesCoverage({
    entries: [{ month: 'x', rowCount: 1, days: all, minDay: all[0], maxDay: all.at(-1), bytes: 1 }],
    ignoreDays: [],
    systemDay: SYSTEM_DAY,
    dataDate: '2027-02-15',
  })
  same('数据日超前 · 网格到数据日', ahead.gridEnd, '2027-02-15')
  same('数据日超前 · 启用窗口终点跟着走', ahead.activeTo, '2027-02-15')
  same('数据日超前 · 启用窗口起点', ahead.activeFrom, '2026-02-01')
  same('晚于覆盖窗口的天仍是 void', ahead.dayStatus.find((item) => item.day === '2026-12-10').state, 'void')
  // 今天与以后 = 还没到（浅灰），不可点；只有「过去的天没行」才是缺
  same('今天这一格不是缺', ahead.dayStatus.find((item) => item.day === SYSTEM_DAY).state, 'void')
  same(
    '数据日超前 · 早于启用窗口的存档天数',
    ahead.archivedDayCount,
    all.filter((day) => day < '2026-02-01').length,
  )
  same('数据日超前 · 存档天标 active=false', ahead.dayStatus.find((item) => item.day === '2026-01-31').active, false)

  const partialDays = all.filter((day) => day >= '2026-02-01' && day <= '2026-10-31')
  const partial = coverageMod.buildSalesCoverage({
    entries: [{ month: 'x', rowCount: 1, days: partialDays, minDay: partialDays[0], maxDay: partialDays.at(-1), bytes: 1 }],
    ignoreDays: [],
    systemDay: SYSTEM_DAY,
  })
  const partialSegments = partial.missingSegments
  same('头部缺 · 起点', partialSegments[0].from, WINDOW.start)
  same('头部缺 · 终点', partialSegments[0].to, '2026-01-31')
  same('尾部缺 · 起点', partialSegments.at(-1).from, '2026-11-01')
  same('尾部缺 · 终点', partialSegments.at(-1).to, WINDOW.end)
  same('缺口段合计 = 缺口数', partialSegments.reduce((sum, item) => sum + item.count, 0), partial.missingCount)

  const holeDays = all.filter((day) => day !== '2026-06-10' && day !== '2026-06-11')
  const hole = coverageMod.buildSalesCoverage({
    entries: [{ month: 'x', rowCount: 1, days: holeDays, minDay: holeDays[0], maxDay: holeDays.at(-1), bytes: 1 }],
    ignoreDays: [],
    systemDay: SYSTEM_DAY,
  })
  same('连续 2 天合成一段', hole.missingSegments.map((item) => [item.from, item.to, item.count]), [
    ['2026-06-10', '2026-06-11', 2],
  ])

  const oneDay = all.filter((day) => day !== '2026-06-10')
  const loose = coverageMod.buildSalesCoverage({
    entries: [{ month: 'x', rowCount: 1, days: oneDay, minDay: oneDay[0], maxDay: oneDay.at(-1), bytes: 1 }],
    ignoreDays: [],
    systemDay: SYSTEM_DAY,
  })
  same('单日缺口也计入缺天', loose.missingCount, 1)
  same('单日缺口 · 日历为白格', loose.dayStatus.find((item) => item.day === '2026-06-10').state, 'missing')
  same('单日缺口 · 已覆盖 364 天', loose.coveredCount, 364)
  same('单日缺口 · ok 为 false', loose.ok, false)

  const ignored = coverageMod.buildSalesCoverage({
    entries: [{ month: 'x', rowCount: 1, days: oneDay, minDay: oneDay[0], maxDay: oneDay.at(-1), bytes: 1 }],
    ignoreDays: ['2026-06-10'],
    systemDay: SYSTEM_DAY,
  })
  same('忽略后日历变蓝', ignored.dayStatus.find((item) => item.day === '2026-06-10').state, 'ignored')
  same('忽略后清单变绿', ignored.ok, true)
  same('忽略后无缺口', ignored.uncoveredDays, [])
}

// —— 2. 并入 / 幂等 / 忽略自愈 ——
console.log('\n并入与忽略')
{
  await mergeDays(['2026-11-30', '2026-12-01'])
  let summary = await ledger.readSalesLedgerSummary()
  same('首次并入 · 行数', summary.rowCount, 6)
  same('首次并入 · 区间', [summary.from, summary.to], ['2026-11-30', '2026-12-01'])

  // 同一天重复并入：按日整段替换，行数不叠加
  await mergeDays(['2026-11-30'], 5)
  summary = await ledger.readSalesLedgerSummary()
  same('重复并入 · 行数不叠加', summary.rowCount, 5 + 3)

  await ledger.addSalesLedgerIgnore(['2026-11-29'])
  let coverage = await coverageMod.refreshSalesCoverage({ systemDay: SYSTEM_DAY })
  same('忽略生效', coverage.ignoreDays, ['2026-11-29'])

  // 忽略的天补上数据后自动失效（有数据的天优先）
  await mergeDays(['2026-11-29'])
  coverage = await coverageMod.refreshSalesCoverage({ systemDay: SYSTEM_DAY })
  same('补上数据后忽略自动失效', coverage.ignoreDays, [])
  same('落盘清单也已清理', await ledger.readSalesLedgerIgnore(), [])

  // 网格起点之前的忽略没意义，自动清理；覆盖窗口外但还在网格里的过去天要留住（它也是「没数据」）
  await ledger.addSalesLedgerIgnore(['2024-01-05', '2025-12-05', '2026-11-28'])
  coverage = await coverageMod.refreshSalesCoverage({ systemDay: SYSTEM_DAY })
  same('网格起点之前的忽略被清理、窗口外的过去天留住', coverage.ignoreDays, ['2025-12-05', '2026-11-28'])
  same('覆盖窗口外的忽略也能上色', coverage.dayStatus.find((item) => item.day === '2025-12-05').state, 'ignored')
  await ledger.addSalesLedgerIgnore([])
}

// —— 3. 存储窗口 16 个月 ——
console.log('\n保留 16 个月')
{
  await ledger.clearSalesLedger()
  // 从 2025-01 一路并到 2026-12（24 个月）：裁剪后应恒为 16 个分片，且不早于 2025-09
  const months = []
  for (let year = 2025; year <= 2026; year += 1) {
    for (let month = 1; month <= 12; month += 1) {
      months.push(`${year}-${String(month).padStart(2, '0')}`)
    }
  }
  for (const month of months) await mergeDays([`${month}-15`], 1)
  const entries = await ledger.readSalesLedgerIndex()
  same('分片数 = 16', entries.length, ledger.LEDGER_STORE_MONTHS)
  same('最早保留月', entries[0].month, '2025-09')
  same('最晚保留月', entries.at(-1).month, '2026-12')

  // 裁剪后再并入旧月份：不复活，行数也不变
  const before = (await ledger.readSalesLedgerSummary()).rowCount
  await mergeDays(['2025-06-15'], 1)
  const after = await ledger.readSalesLedgerSummary()
  same('裁剪后并入旧月不复活', after.months, ledger.LEDGER_STORE_MONTHS)
  same('裁剪后并入旧月不增行', after.rowCount, before)

  // 裁剪后再并入同一天：行数不变（幂等）
  await mergeDays(['2026-12-15'], 1)
  same('裁剪后同日并入行数不变', (await ledger.readSalesLedgerSummary()).rowCount, before)
}

// —— 4. 导出结构 ——
console.log('\n导出结构')
{
  const entries = await ledger.readSalesLedgerIndex()
  const month = entries.at(-1).month
  const shard = await ledger.readSalesLedgerShard(month)
  same('分片列数 = SALES_LEDGER_FIELDS', shard.rows[0].length, SALES_LEDGER_FIELDS.length)
  const bytes = buildWorkbook([{ name: month, rows: [SALES_LEDGER_FIELDS, ...shard.rows] }])
  record(bytes.length > 0, '导出 xlsx 字节为空')
  // xlsx 是 zip：开头必须是 PK
  same('导出是合法 zip', [bytes[0], bytes[1]], [0x50, 0x4b])
}

// —— 5. 分表快照 ——
console.log('\n分表快照')
{
  const written = await snapshotMod.writeSplitSourceSnapshot({
    dataDate: '2026-11-30',
    sources: {
      库存结存表: [{ 品名: '布A', 颜色: '白', 数量: 5 }],
      生产排单: [{ 品名: '布A', 颜色: '白', 实际胚布用量: 100 }],
    },
  })
  same('写入快照 · 表数', Object.keys(written.counts).length, 2)
  const read = await snapshotMod.readSplitSourceSnapshot()
  same('读回快照 · 行数', read.counts, { 库存结存表: 1, 生产排单: 1 })
  same('读回快照 · 数据日', read.dataDate, '2026-11-30')
  same('读回快照 · 行内容', read.sources['库存结存表'][0].数量, 5)
  await snapshotMod.clearSplitSourceSnapshot()
  same('清空快照', await snapshotMod.readSplitSourceSnapshot(), null)
}

// —— 6. 清空明细湖 ——
console.log('\n清空明细湖')
{
  await ledger.clearSalesLedger()
  const summary = await ledger.readSalesLedgerSummary()
  same('清空后分片数', summary.months, 0)
  const coverage = await coverageMod.refreshSalesCoverage({ systemDay: SYSTEM_DAY })
  same('清空后清单为空', coverage.empty, true)
}

// —— 7. 内置种子灌入（只写湖，不动业务日） ——
console.log('\n内置种子灌入')
{
  const seed = [
    {
      month: '2026-11',
      rows: [
        ['布A', '白', '公斤', '10', '2026-11-01', '客一'],
        ['布A', '白', '公斤', '5', '2026-11-02', '客一'],
        ['布B', '黑', '码', '20', '2026-11-02', ''],
      ],
    },
    {
      month: '2026-12',
      rows: [['布A', '白', '公斤', '3', '2026-12-01', '客二']],
    },
  ]
  const first = await ledger.importSalesLedgerShards({ shards: seed, keepFrom: '2025-12' })
  await seedMod.rebuildFromLocal()
  same('种子灌入 · 分片数', first.months, 2)
  same('种子灌入 · 行数', first.rowCount, 4)
  const summary = await ledger.readSalesLedgerSummary()
  same('种子灌入后 · 区间', [summary.from, summary.to], ['2026-11-01', '2026-12-01'])
  const trimmed = await ledger.importSalesLedgerShards({
    shards: [{ month: '2025-01', rows: [['旧', '色', '公斤', '1', '2025-01-01', ''] ] }],
    keepFrom: '2025-12',
  })
  same('种子裁剪 · 窗口外的月跳过', trimmed.months, 0)
  // 再灌一次：索引按最后一次重建，不会累加出重复月份（种子层按 month upsert）
  await ledger.importSalesLedgerShards({ shards: seed, keepFrom: '2025-12' })
  await seedMod.rebuildFromLocal()
  same('种子重灌 · 仍是 2 个分片', (await ledger.readSalesLedgerSummary()).months, 2)
}

// —— 7.5 补入更早的历史（只写湖里没有的天） ——
console.log('\n补入更早的历史')
{
  await ledger.clearSalesLedger()
  await ledger.importSalesLedgerShards({
    shards: [
      { month: '2026-11', rows: [['布A', '白', '公斤', '10', '2026-11-01', '客一']] },
      { month: '2026-12', rows: [['布A', '白', '公斤', '3', '2026-12-01', '客二']] },
    ],
    keepFrom: '2025-12',
  })
  await seedMod.rebuildFromLocal()
  const beforeShard = await ledger.readSalesLedgerShard('2026-11')
  const merged = await ledger.importMissingLedgerDays({
    shards: [
      { month: '2025-09', rows: [['布B', '黑', '公斤', '5', '2025-09-01', '客三']] },
      {
        month: '2026-11',
        rows: [
          ['布A', '白', '公斤', '99', '2026-11-02', '客九'],
          // 已有天：必须整段跳过，绝不覆盖用户导入过的行
          ['布A', '白', '公斤', '7', '2026-11-01', '客一'],
        ],
      },
    ],
    keepFrom: '2025-09',
  })
  same('补入 · 新增天数', merged.addedDays, 2)
  same('补入 · 新增行数', merged.addedRows, 2)
  same('补入 · 跳过的已有天', merged.skippedDays, 1)
  await seedMod.rebuildFromLocal()
  same('补入后 · 月份数', (await ledger.readSalesLedgerSummary()).months, 3)
  await seedMod.rebuildFromLocal()
  const afterShard = await ledger.readSalesLedgerShard('2026-11')
  same(
    '补入后 · 已有天的行原样不动',
    afterShard.rows.filter((row) => row[4] === '2026-11-01').map((row) => row[3]),
    beforeShard.rows.map((row) => row[3]),
  )
  same('补入后 · 只多了 11-02', afterShard.rows.map((row) => row[4]), ['2026-11-01', '2026-11-02'])
}

// —— 7.6 缺口与超前提示（启用窗口内还缺哪些天） ——
console.log('\n缺口与超前提示')
{
  const gapsMod = await server.ssrLoadModule('/src/data/ledgerGaps.js')
  await ledger.clearSalesLedger()
  await ledger.writeSalesLedgerIgnore([])
  await mergeDays(['2026-11-01', '2026-11-02', '2026-12-01'])
  const gaps = await gapsMod.readLedgerGaps('2026-12-02')
  same('缺口 · 只在湖的起点之后数', [gaps.from, gaps.to], ['2026-11-03', '2026-12-02'])
  same('缺口 · 天数', gaps.count, 29)
  same('缺口 · 没有晚于数据日的天', gaps.lateDays, [])

  await ledger.addSalesLedgerIgnore(['2026-11-03'])
  const ignored = await gapsMod.readLedgerGaps('2026-12-02')
  same('缺口 · 忽略的天不再报', [ignored.count, ignored.from], [28, '2026-11-04'])
  await ledger.removeSalesLedgerIgnore(['2026-11-03'])

  await mergeDays(['2026-12-03'])
  const late = await gapsMod.readLedgerGaps('2026-12-02')
  same('超前 · 晚于数据日的天', late.lateDays, ['2026-12-03'])
  same('超前 · 缺天数不变', late.count, 29)

  same('缺口 · 数据日非法不报', await gapsMod.readLedgerGaps(''), null)

  await ledger.clearSalesLedger()
  const empty = await gapsMod.readLedgerGaps('2026-12-02')
  same('缺口 · 湖为空不报', [empty.count, empty.days.length], [0, 0])
}

// —— 8. 差异对照计算 ——
console.log('\n差异对照计算')
{
  const diffMod = await server.ssrLoadModule('/src/utils/dictDiff.js')
  const aggregator = diffMod.createLedgerAggregator()
  // 白=/字典里没有该颜色；布C=新 SPU 码；布D=新 SPU 公斤；布E=件
  const lake = [
    ['布A', ' 白 ', '公斤', '10', '2026-11-01', '客一'], // 规范化后命中字典
    ['布A', '杏', '公斤', '4', '2026-11-02', ''], // 已有品名 · 新颜色
    ['布C', '红', '码', '9', '2026-11-03', ''], // 新 SPU · 缺系数
    ['布D', '蓝', '公斤', '9', '2026-11-04', ''], // 新 SPU · 公斤
    ['布E', '绿', '件', '2', '2026-11-05', ''], // 单位不支持
  ]
  for (const values of lake) aggregator.add(values)
  const result = diffMod.buildDictionaryDiff({
    skus: aggregator.finish(),
    productMaster: [{ 品名: '布A', 颜色: '白', 单位: '公斤', 树形分类: '演示类' }],
    rates: [{ 品名: '布A', 出码率: 12 }],
  })
  same('差异 · SKU 数（空白归一后命中字典）', result.stats.diffSkuCount, 4)
  same('差异 · 品名数', result.stats.diffSpuCount, 4)
  same('差异 · 新颜色数', result.stats.newColorCount, 1)
  same('差异 · 新 SPU 待补系数', result.stats.newSpuRateSpuCount, 1)
  same('差异 · 新 SPU 公斤', result.stats.newSpuKgCount, 1)
  same('差异 · 单位不支持', result.stats.unitUnsupportedCount, 1)
  const newColor = result.skus.find((sku) => sku.kind === 'newColor')
  same('差异 · 新颜色继承单位', newColor.suggestUnit, '公斤')
  same('差异 · 新颜色继承分类', newColor.suggestCategory, '演示类')
  const sheets = diffMod.buildDiffSheets(result, { systemDay: SYSTEM_DAY, generatedAt: '' })
  same('差异导出 · sheet 名', sheets.map((sheet) => sheet.name), ['SKU差异', '品名汇总', '说明'])
  same('差异导出 · SKU 行数（含表头）', sheets[0].rows.length, result.stats.diffSkuCount + 1)

  // 缺出码率面板的清单：只列码单位新 SPU，列顺序就是回导格式（品名 / 出码率）
  const gap = diffMod.buildRateGapSheets(result, { systemDay: SYSTEM_DAY, generatedAt: '' })
  same('缺出码率导出 · sheet 名', gap.map((sheet) => sheet.name), ['缺出码率', '说明'])
  same('缺出码率导出 · 表头', gap[0].rows[0], ['品名', '颜色数', '出库量', '出码率'])
  same('缺出码率导出 · 行数（含表头）', gap[0].rows.length, 2)
  same('缺出码率导出 · 品名', gap[0].rows[1][0], '布C')
  same('缺出码率导出 · 出码率留空', gap[0].rows[1][3], '')
  await ledger.clearSalesLedger()
}

// —— 9. 数据日上限：导出当天那几个小时的流水不进湖、不参与汇总 ——
console.log('\n数据日上限')
{
  const pad = (value) => String(value).padStart(2, '0')
  const today = () => {
    const now = new Date()
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  }
  const shift = (day, delta) => {
    const [year, month, date] = day.split('-').map(Number)
    const next = new Date(Date.UTC(year, month - 1, date + delta))
    return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`
  }
  const readAll = (rowsByLabel) => async (source, fields, handle) => {
    for (const row of rowsByLabel[source.label] ?? []) handle({ ...row })
  }
  const baseRow = { 品名: '布A', 颜色: '白', 单位: '公斤' }
  const saleRow = (day, qty) => ({
    品名: '布A',
    颜色: '白',
    单位: '公斤',
    出库数量: qty,
    做账日期: day,
    客户: '客一',
  })
  const runWith = async (scheduleRows, detailRows) => {
    const collected = []
    const replays = []
    const result = await runCleaning({
      readRecords: readAll({
        产品资料: [baseRow],
        库存结存表: [{ 品名: '布A', 颜色: '白', 数量: 100 }],
        生产排单: scheduleRows,
        出入库明细: detailRows,
      }),
      ledger: {
        collect: (row, day) => collected.push(day),
        replay: async (options) => replays.push(options),
      },
    })
    const columns = result.tables.总表.columns
    const at = (name) => columns.indexOf(name)
    return { result, collected, replays, outbound: result.tables.总表.rows.map((line) => line[at('总出库数量')]) }
  }

  // 排期到 2026-12-02，明细多带了 12-03（导出当天上午的 2 行）
  {
    const { result, collected, replays, outbound } = await runWith(
      [{ 品名: '布A', 颜色: '白', 实际胚布用量: 0, 下单日期: '2026-12-02' }],
      [saleRow('2026-12-02', 10), saleRow('2026-12-03', 7), saleRow('2026-12-03', 5)],
    )
    same('数据日上限 · 取排期下单日期', result.ledgerCutoff.day, '2026-12-02')
    same('数据日上限 · 来源是排期', result.ledgerCutoff.fromSchedule, true)
    same('数据日上限 · 剔除行数', result.ledgerCutoff.droppedRows, 2)
    same('数据日上限 · 剔除的天', result.ledgerCutoff.droppedDays, ['2026-12-03'])
    same('数据日上限 · 只有数据日那天进湖', collected, ['2026-12-02'])
    same('数据日上限 · 回放只认到数据日', replays[0].maxDay, '2026-12-02')
    same('数据日上限 · 半成品不计销量', outbound, [10])
    same('数据日 · 由排期日期决定', result.dataDate, '2026-12-02')
    same('启用窗口 · 起点', result.ledgerWindow.activeFrom, '2025-12-01')
    same('启用窗口 · 终点', result.ledgerWindow.activeTo, '2026-12-02')
    same('启用窗口 · 本次没有存档行', result.ledgerWindow.archivedRows, 0)
  }

  // 排期缺「下单日期」列：上限退回「系统日 − 1」，今天的数据一律不算
  {
    const { result, collected } = await runWith(
      [{ 品名: '布A', 颜色: '白', 实际胚布用量: 0 }],
      [saleRow(today(), 9), saleRow('2020-01-02', 3)],
    )
    same('缺下单日期 · 来源不是排期', result.ledgerCutoff.fromSchedule, false)
    same('缺下单日期 · 上限 = 本地昨天', result.ledgerCutoff.day, shift(today(), -1))
    same('缺下单日期 · 今天不进湖', collected, ['2020-01-02'])
    same('缺下单日期 · 剔除行数', result.ledgerCutoff.droppedRows, 1)
    same('缺下单日期 · 早于启用窗口的天只存档', result.ledgerWindow.archivedRows, 1)
  }

  // 排期里有今天的安排（异常）：上限收紧到昨天，并标记 cappedByToday
  {
    const { result } = await runWith(
      [{ 品名: '布A', 颜色: '白', 实际胚布用量: 0, 下单日期: today() }],
      [saleRow(today(), 4)],
    )
    same('排期有今天 · 收紧到昨天', result.ledgerCutoff.day, shift(today(), -1))
    same('排期有今天 · 打上标记', result.ledgerCutoff.cappedByToday, true)
    same('排期有今天 · 今天的天被剔掉', result.ledgerCutoff.droppedDays, [today()])
  }

  // 启用窗口：16 个月数据里只有后 13 个月进聚合，前 3 个月只存档（累积销量 / 订单 / 客户都不该变大）
  {
    const months = []
    for (let index = 0; index < 16; index += 1) {
      const total = 2025 * 12 + 8 + index // 2025-09 起，共 16 个月
      months.push(`${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`)
    }
    const collected = []
    const detailRows = months.map((month, index) =>
      saleRow(month === '2026-12' ? '2026-12-02' : `${month}-15`, index < 3 ? 100 : 10),
    )
    const result = await runCleaning({
      readRecords: readAll({
        产品资料: [baseRow],
        库存结存表: [{ 品名: '布A', 颜色: '白', 数量: 100 }],
        生产排单: [{ 品名: '布A', 颜色: '白', 实际胚布用量: 0, 下单日期: '2026-12-02' }],
        出入库明细: detailRows,
      }),
      ledger: {
        collect: (row, day) => collected.push(day),
        replay: async () => {},
      },
    })
    const columns = result.tables.销售表.columns
    const at = (name) => columns.indexOf(name)
    same('启用窗口 · 前 3 个月只存档', result.ledgerWindow.archivedRows, 3)
    same('启用窗口 · 上界是数据日', result.ledgerWindow.activeTo, '2026-12-02')
    same(
      '累积销量只算后 13 个月',
      Number(result.tables.销售表.rows[0][at('累积销量')]),
      13 * 10,
    )
    same('湖仍收下全部 16 个月', collected.length, 16)
  }
}

// —— 10. 多端一致性：来源 / 待上传队列 / 判缺口径 ——
// 两端缺天数各说各话的根源是「本机看到什么就算什么」：种子与真实导入混在一起算。
// 这里锁死三条：种子不算真实数据、真实导入必定进待上传队列、判缺只认真实分片。
console.log('\n多端一致性')
{
  await ledger.clearSalesLedger()
  await seedMod.clearSeedShards()
  await ledger.importSalesLedgerShards({
    shards: [{ month: '2026-11', rows: [['布A', '白', '公斤', '10', '2026-11-01', '客一']] }],
  })
  await seedMod.rebuildFromLocal()
  let summary = await ledger.readSalesLedgerSummary()
  same('种子 · 真实月份数', summary.realMonths, 0)
  same('种子 · 演示月份数', summary.seedMonths, 1)
  same('种子 · 待上传为空', summary.pendingMonths, [])
  const seedCoverage = await coverageMod.refreshSalesCoverage({ systemDay: SYSTEM_DAY })
  // 口径 7/8：日历画「湖里有什么」，种子也是湖里的原料 → 算有数据
  same('种子 · 计入日历（不算未导入）', seedCoverage.empty, false)
  same('种子 · 区间来自种子', seedCoverage.from, '2026-11-01')

  // 真实导入另一个月：必须标 import + dirty，并记进待上传队列
  const committed = await mergeDays(['2026-10-05'], 2)
  same('导入 · 落湖成功', Boolean(committed), true)
  summary = await ledger.readSalesLedgerSummary()
  same('导入 · 待上传月份', summary.pendingMonths, ['2026-10'])
  same('导入 · 真实月份数', summary.realMonths, 1)
  const importedShard = await ledger.readSalesLedgerShard('2026-10')
  same('导入 · 来源', importedShard.origin, 'import')
  same('导入 · 待上传标记', importedShard.dirty, true)

  // 日历把种子与真实一起画：11-01（种子）与 10-05（真实）都算有数据
  const mixed = await coverageMod.refreshSalesCoverage({ systemDay: SYSTEM_DAY })
  same('判缺 · 区间覆盖种子与真实', [mixed.from, mixed.to], ['2026-10-05', '2026-11-01'])
  const seedDay = (mixed.dayStatus ?? []).find((item) => item.day === '2026-11-01')
  same('判缺 · 种子那天算有数据', seedDay?.state, 'data')
  same('判缺 · 状态里带演示月份数', mixed.seedMonths, 1)

  // 推送（Node 里 cloudEnabled=false，pushLedgerToCloud 走「已抑制」分支直接算成功）：
  // 成功后必须清 dirty、清队列，否则界面会一直挂着「待上传」。
  const pushed = await ledger.pushLedgerToCloud({ all: true })
  same('推送 · 报告月份数', pushed.months, 1)
  same('推送 · 完成', pushed.done, true)
  same('推送后 · 队列清空', (await ledger.pendingLedgerMonths()), [])
  same('推送后 · dirty 清掉', (await ledger.readSalesLedgerShard('2026-10')).dirty, false)
  same('推送后 · 来源还是真实数据', (await ledger.readSalesLedgerShard('2026-10')).origin, 'import')

  // 种子也要能上云：否则每台设备各灌一份，清空过的那台有 16 个月、
  // 别的端只有零散几个月 —— 端2 缺 21 天 / 端3 缺 23 天就是这么来的。
  const withSeed = await ledger.pushLedgerToCloud({ all: true, includeSeed: true })
  same('推送 · 含种子时月份数', withSeed.months, 2)
  same('推送 · 含种子也完成', withSeed.done, true)
  // 不带 includeSeed 的整湖推送仍然只推真实数据，别把演示数据当成正式数据推。
  const noSeed = await ledger.pushLedgerToCloud({ all: true })
  same('推送 · 默认不含种子', noSeed.months, 1)
}

// —— 11. 种子层与湖层：种子只读，清空只清真实 ——
// 这是「点清空后各端都回到 2025-09~2026-12-02」的机制保障。
console.log('\n种子层与湖层')
{
  await ledger.clearSalesLedger()
  await seedMod.clearSeedShards()
  await ledger.importSalesLedgerShards({
    shards: [
      {
        month: '2026-11',
        rows: [
          ['布S', '白', '公斤', '5', '2026-11-01', '种子客'],
          ['布S', '白', '公斤', '6', '2026-11-02', '种子客'],
        ],
      },
    ],
  })
  await seedMod.rebuildFromLocal()
  same('种子层 · 湖里能看到种子', (await ledger.readSalesLedgerSummary()).months, 1)
  same('种子层 · 来源标种子', (await ledger.readSalesLedgerShard('2026-11')).origin, 'seed')

  // 真实导入：覆盖 11-01、新增 11-03
  await mergeDays(['2026-11-01', '2026-11-03'], 1)
  await seedMod.rebuildFromLocal()
  const merged = await ledger.readSalesLedgerShard('2026-11')
  same('合成 · 真实与种子按日合并', merged.rows.map((row) => row[4]), [
    '2026-11-01',
    '2026-11-02',
    '2026-11-03',
  ])
  same('合成 · 有真实数据就标真实', merged.origin, 'import')

  // 清空：只删真实（本机 + 云端），种子层一行不动 → 湖回到纯种子
  await ledger.clearSalesLedger()
  await seedMod.rebuildLedgerFromSources([])
  const back = await ledger.readSalesLedgerShard('2026-11')
  same('清空后 · 湖回到种子（种子那两天还在）', back.rows.map((row) => row[4]), [
    '2026-11-01',
    '2026-11-02',
  ])
  same('清空后 · 来源回到种子', back.origin, 'seed')
  same('清空后 · 种子层未被清掉', (await seedMod.readSeedShards()).length, 1)
}

await server.close()

if (failures.length) {
  console.error(`\n✗ 明细湖自检未通过（${failures.length} 项）：`)
  for (const failure of failures) console.error(`  · ${failure}`)
  process.exit(1)
}
console.log('\n✓ 明细湖自检全部通过')
