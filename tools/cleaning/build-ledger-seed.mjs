import XLSX from 'xlsx'
import { gzipSync } from 'fflate'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

// 生成内置明细湖种子（tools/cleaning/cache/ledgerSeed.json.gz）：
//   出库明细表 → 白名单 6 列 → 按 13 个月裁剪 → 按日分组 → 去重 → gzip。
// 用法：node --max-old-space-size=6144 build-ledger-seed.mjs [--src 文件] [--out 文件]
// 注意：源表在 tools/cleaning/data/（已 gitignore），换机器要先把原始导出放回去。

const DAY_FIELD = '做账日期'
const LEDGER_FIELDS = ['品名', '颜色', '单位', '出库数量', '做账日期', '客户']
const KEEP_MONTHS = 13
const DAY_INDEX = LEDGER_FIELDS.indexOf(DAY_FIELD)
const DEDUPE_FIELD = '单号'

const args = process.argv.slice(2)
const pickArg = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const SRC = resolve(pickArg('--src', 'data/1203/出库明细表_2025年9月-2026年12月.xlsx'))
const OUT = resolve(pickArg('--out', 'cache/ledgerSeed.json.gz'))
const META_OUT = OUT.replace(/\.json\.gz$/, 'Meta.json')

const cellText = (value) =>
  value === null || value === undefined
    ? ''
    : String(value).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '')

const EXCEL_EPOCH = Date.UTC(1899, 11, 30)
function dayOf(value) {
  const serial = Number(value)
  if (!Number.isFinite(serial) || serial < 20000) return ''
  return new Date(EXCEL_EPOCH + Math.round(serial) * 86400000).toISOString().slice(0, 10)
}
const monthOfDay = (day) => (day ? day.slice(0, 7) : '')
function monthShift(month, delta) {
  const [year, mon] = month.split('-').map(Number)
  const total = year * 12 + (mon - 1) + delta
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`
}
function addDays(day, delta) {
  const [year, month, date] = day.split('-').map(Number)
  const next = new Date(Date.UTC(year, month - 1, date + delta))
  return next.toISOString().slice(0, 10)
}

const t0 = Date.now()
console.log('读取', SRC)
const workbook = XLSX.readFile(SRC, { dense: true })
const sheet = workbook.Sheets['出库明细'] ?? workbook.Sheets[workbook.SheetNames[0]]
if (!sheet) throw new Error('找不到出库明细工作表')
const table = XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: false, defval: null })
const header = table[0] ?? []
const columnOf = new Map()
header.forEach((label, index) => {
  if (!columnOf.has(cellText(label))) columnOf.set(cellText(label), index)
})
for (const field of LEDGER_FIELDS) {
  if (!columnOf.has(field)) throw new Error(`表头缺少「${field}」`)
}

let maxDay = ''
let minDay = ''
for (let index = 1; index < table.length; index += 1) {
  const day = dayOf(table[index][columnOf.get(DAY_FIELD)])
  if (!day) continue
  if (!maxDay || day > maxDay) maxDay = day
  if (!minDay || day < minDay) minDay = day
}
if (!maxDay) throw new Error('表里没有可用的做账日期')
const keepFrom = monthShift(monthOfDay(maxDay), -(KEEP_MONTHS - 1))
console.log(`原始区间 ${minDay} ~ ${maxDay}；保留 ${keepFrom} 起（${KEEP_MONTHS} 个月）`)

const byDay = new Map()
const seen = new Set()
let kept = 0
let dropped = 0
let duplicates = 0
for (let index = 1; index < table.length; index += 1) {
  const row = table[index]
  const day = dayOf(row[columnOf.get(DAY_FIELD)])
  if (!day) continue
  if (monthOfDay(day) < keepFrom) {
    dropped += 1
    continue
  }
  const name = cellText(row[columnOf.get('品名')])
  if (!name) continue
  const values = LEDGER_FIELDS.map((field) =>
    field === DAY_FIELD ? day : cellText(row[columnOf.get(field)]),
  )
  const serialIndex = columnOf.get(DEDUPE_FIELD)
  const key = `${serialIndex === undefined ? '' : cellText(row[serialIndex])}|${values.join('|')}`
  if (seen.has(key)) {
    duplicates += 1
    continue
  }
  seen.add(key)
  const bucket = byDay.get(day)
  if (bucket) bucket.push(values)
  else byDay.set(day, [values])
  kept += 1
}

const days = [...byDay.keys()].sort()
const shardMap = new Map()
for (const day of days) {
  const month = monthOfDay(day)
  if (!shardMap.has(month)) shardMap.set(month, [])
  shardMap.get(month).push(...byDay.get(day))
}
const shards = [...shardMap.entries()]
  .sort(([left], [right]) => (left < right ? -1 : 1))
  .map(([month, rows]) => ({ month, rows }))
const rowCount = shards.reduce((sum, shard) => sum + shard.rows.length, 0)

// 缺失日期（源表自带）：过滤到「系统日往前一年」的窗口内，未来日期丢弃
const systemDay = maxDay
const windowStart = addDays(systemDay, -365)
const windowEnd = addDays(systemDay, -1)
const missSheet = workbook.Sheets['缺失日期']
const ignore = []
if (missSheet) {
  const missRows = XLSX.utils.sheet_to_json(missSheet, { header: 1, blankrows: false, defval: null })
  for (const row of missRows.slice(1)) {
    const day = dayOf(row?.[0])
    if (!day) continue
    if (day < windowStart || day > windowEnd) continue
    if (byDay.has(day)) continue
    ignore.push(day)
  }
  ignore.sort()
}

const payload = {
  version: 1,
  generatedAt: new Date().toISOString(),
  source: SRC.split(/[\\/]/).pop(),
  dataDate: systemDay,
  keepFrom,
  ignore,
  shards,
}
const json = JSON.stringify(payload)
const bytes = gzipSync(new TextEncoder().encode(json), { level: 6 })
mkdirSync(dirname(OUT), { recursive: true })
writeFileSync(OUT, bytes)

const meta = {
  generatedAt: payload.generatedAt,
  source: payload.source,
  dataDate: systemDay,
  keepFrom,
  months: shards.length,
  rowCount,
  dayCount: days.length,
  from: days[0] ?? '',
  to: days[days.length - 1] ?? '',
  ignoreDays: ignore.length,
  bytes: bytes.length,
}
writeFileSync(META_OUT, `${JSON.stringify(meta, null, 2)}\n`)

// 体检：字典跟不上这批数据时，种子回放会把缺系数的 SKU 算成 0
const productMaster = JSON.parse(readFileSync(resolve('cache/productMaster.json'), 'utf8'))
const rates = JSON.parse(readFileSync(resolve('cache/rates.json'), 'utf8'))
const norm = (value) => cellText(value).normalize('NFKC').replace(/[\s\u3000]+/g, '').toLowerCase()
const masterNames = new Set(productMaster.map((row) => norm(row?.['品名'])))
const rateNames = new Set(rates.map((row) => norm(row?.['品名'])))
const lakeNames = new Set()
const codeNames = new Set()
for (const shard of shards) {
  for (const values of shard.rows) {
    const name = norm(values[0])
    if (!name) continue
    lakeNames.add(name)
    if (values[2] === '码') codeNames.add(name)
  }
}
const unknownNames = [...lakeNames].filter((name) => !masterNames.has(name))
const noRateNames = [...codeNames].filter((name) => !rateNames.has(name))

console.log('---')
console.log(`写入 ${OUT}（${(bytes.length / 1048576).toFixed(2)} MB，JSON ${(json.length / 1048576).toFixed(1)} MB）`)
console.log(`分片 ${shards.length} · ${rowCount} 行 · ${days.length} 天 · ${days[0]} ~ ${days[days.length - 1]}`)
console.log(`裁剪掉 ${dropped} 行；重复 ${duplicates} 行；缺失日忽略 ${ignore.length} 天（${ignore[0] ?? '-'} ~ ${ignore[ignore.length - 1] ?? '-'}）`)
console.log(`码单位品名 ${codeNames.size} 个，其中缺出码率 ${noRateNames.length} 个；不在产品资料里的品名 ${unknownNames.length} 个`)
if (noRateNames.length || unknownNames.length) {
  console.warn('⚠ 字典落后于这批明细：先按「销售表 → 差异对照」补齐字典，再让这个种子决定报表口径。')
}
console.log(`耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s · 源文件 ${(statSync(SRC).size / 1048576).toFixed(1)} MB`)
