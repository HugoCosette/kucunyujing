import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import XLSX from 'xlsx'

// 把《回货表》抽成库位看板只读缓存：
// - 流入：回货日期 + 品名 / 天鸿颜色 + 实际胚布用量
// - 回货记录：生产卡号 / 缸号 / 染厂 / 供应商 / 跟单人 / 时长 / 货期 / 备注
// 原表是生产排期导出，表名虽然叫 productionScheduling，但全部行都已有回货日期，
// 属于历史回货流水，不是当前生产中快照。

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_INPUT = path.resolve(
  HERE,
  '../../docs/需求文档/需求1217库位表/参考数据/回货20260701-20261209.xlsx',
)
const DEFAULT_OUTPUT = path.resolve(HERE, '../../src/data/slotBoardReferenceReturns.json')

const FIELDS = [
  ['product', '品名'],
  ['color', '天鸿颜色'],
  ['returnDate', '回货日期'],
  ['weightKg', '实际胚布用量'],
  ['cardNo', '生产卡号'],
  ['tankNo', '缸号'],
  ['factory', '染厂名称'],
  ['supplier', '供应商'],
  ['follower', '跟单人'],
  ['orderDate', '下单日期'],
  ['durationDays', '时长'],
  ['grade', '货期程度'],
  ['note', '排单备注'],
]

function arg(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] ?? fallback : fallback
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function normalizeDay(value) {
  if (value === null || value === undefined) return ''
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const parsed = XLSX.SSF.parse_date_code(value)
    if (parsed) return `${parsed.y}-${pad2(parsed.m)}-${pad2(parsed.d)}`
  }
  const text = String(value ?? '').trim()
  const matched = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(text)
  if (!matched) return ''
  return `${matched[1]}-${pad2(Number(matched[2]))}-${pad2(Number(matched[3]))}`
}

function parseDurationDays(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const matched = String(value).match(/-?\d+(?:\.\d+)?/)
  return matched ? Number(matched[0]) : null
}

function cleanText(value) {
  return String(value ?? '').trim()
}

const inputPath = path.resolve(arg('input', DEFAULT_INPUT))
const outputPath = path.resolve(arg('output', DEFAULT_OUTPUT))

const workbook = XLSX.readFile(inputPath, { dense: true, cellDates: true })
const sheet = workbook.Sheets[workbook.SheetNames[0]]
const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: true })
const headers = rows[0].map((value) => cleanText(value))
const indexOf = Object.fromEntries(headers.map((label, index) => [label, index]))
for (const [, header] of FIELDS) {
  if (!(header in indexOf)) throw new Error(`回货表缺少列：${header}`)
}

const entries = []
let skippedInvalidRows = 0
for (const row of rows.slice(1)) {
  if (!row || !row.some((value) => cleanText(value) !== '')) continue
  const valueOf = (header) => row[indexOf[header]]
  const product = cleanText(valueOf('品名'))
  const color = cleanText(valueOf('天鸿颜色'))
  const returnDate = normalizeDay(valueOf('回货日期'))
  const weightKg = Number(valueOf('实际胚布用量'))
  if (!product || !color || !returnDate || !(weightKg > 0)) {
    skippedInvalidRows += 1
    continue
  }
  const record = {
    product,
    color,
    returnDate,
    weightKg: Number(weightKg.toFixed(2)),
    cardNo: cleanText(valueOf('生产卡号')),
    tankNo: cleanText(valueOf('缸号')),
    factory: cleanText(valueOf('染厂名称')),
    supplier: cleanText(valueOf('供应商')),
    follower: cleanText(valueOf('跟单人')),
    orderDate: normalizeDay(valueOf('下单日期')),
    durationDays: parseDurationDays(valueOf('时长')),
    grade: cleanText(valueOf('货期程度')),
    note: cleanText(valueOf('排单备注')),
  }
  entries.push(FIELDS.map(([key]) => record[key]))
}

const returnDates = entries.map((row) => row[2]).filter(Boolean).sort()
const from = returnDates[0] || ''
const to = returnDates[returnDates.length - 1] || ''
const payload = {
  dataDate: to,
  from,
  to,
  sourceFile: path.basename(inputPath),
  rowCount: entries.length,
  skippedInvalidRows,
  fields: FIELDS.map(([key]) => key),
  rows: entries,
}

fs.mkdirSync(path.dirname(outputPath), { recursive: true })
fs.writeFileSync(outputPath, JSON.stringify(payload))
console.log(
  `已生成 ${path.relative(process.cwd(), outputPath)}：${entries.length} 条回货记录（${from} ~ ${to}），跳过 ${skippedInvalidRows} 行`,
)
