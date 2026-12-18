import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import XLSX from 'xlsx'

// 把当前「库存结存表」里库位看板需要的品名、颜色、条数抽成只读缓存。
// 正式导入链路现在也会保留「条数」；这份缓存只用于旧快照补齐，
// 当工作区快照已经带条数时，库位看板优先使用工作区数据。

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_INPUT = path.resolve(
  HERE,
  '../../docs/需求文档/需求1217库位表/参考数据/库存结存表(2026-12-10 18_02_07).xlsx',
)
const DEFAULT_OUTPUT = path.resolve(HERE, '../../src/data/slotBoardReferenceStock.json')
const DEFAULT_DATE = '2026-12-09'

function arg(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] ?? fallback : fallback
}

const inputPath = path.resolve(arg('input', DEFAULT_INPUT))
const outputPath = path.resolve(arg('output', DEFAULT_OUTPUT))
const dataDate = arg('data-date', DEFAULT_DATE)

const workbook = XLSX.readFile(inputPath, { dense: true })
const sheet = workbook.Sheets[workbook.SheetNames[0]]
const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: true })
const headers = rows[0].map((value) => String(value ?? '').trim())
const indexOf = Object.fromEntries(headers.map((label, index) => [label, index]))
for (const field of ['品名', '颜色', '条数']) {
  if (!(field in indexOf)) throw new Error(`库存结存表缺少列：${field}`)
}

const totals = new Map()
const labels = new Map()
let skippedTotalRows = 0
let invalidRows = 0
for (const row of rows.slice(1)) {
  const product = String(row[indexOf['品名']] ?? '').trim()
  const color = String(row[indexOf['颜色']] ?? '').trim()
  if (!product || !color) {
    skippedTotalRows += 1
    continue
  }
  const rolls = Number(row[indexOf['条数']])
  if (!Number.isFinite(rolls)) {
    invalidRows += 1
    continue
  }
  const key = JSON.stringify([product, color])
  if (!labels.has(key)) labels.set(key, [product, color])
  totals.set(key, (totals.get(key) ?? 0) + rolls)
}

const entries = [...totals.entries()]
  .map(([key, rolls]) => [...labels.get(key), rolls])
  .sort(([leftProduct, leftColor], [rightProduct, rightColor]) =>
    `${leftProduct}|${leftColor}`.localeCompare(
      `${rightProduct}|${rightColor}`,
      'zh-CN',
      { numeric: true },
    ),
  )
const payload = {
  dataDate,
  sourceFile: path.basename(inputPath),
  skuCount: entries.length,
  totalRolls: entries.reduce((sum, [, , rolls]) => sum + rolls, 0),
  skippedTotalRows,
  invalidRows,
  rows: entries,
}

fs.mkdirSync(path.dirname(outputPath), { recursive: true })
fs.writeFileSync(outputPath, JSON.stringify(payload))
console.log(
  `已生成 ${path.relative(process.cwd(), outputPath)}：${payload.skuCount} 个 SKU、${payload.totalRolls} 条`,
)
