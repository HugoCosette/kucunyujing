/**
 * 生成「内置基线快照」（库存结存 + 生产排期 + 产品资料）。
 * ==================================================================
 * 系统每天早上的动作是：导入「昨天截至」的三张分表（库存结存 / 生产排期 / 出入库明细），
 * 清洗出截至昨天的总表与销售表。销售明细那一份已经内置成 ledgerSeed，
 * 这里把另外两张也固化成同一时刻的快照，清空 / 首装时才能得到一份**完整**的基线，
 * 而不是「销售回到 12-02、库存还停在上次导入」的半套状态。
 *
 * 输出与 src/data/splitSourceSnapshot.js 的结构一一对应：
 *   { dataDate, sources: { 产品资料: [], 库存结存表: [], 生产排单: [] }, counts }
 * 行里的字段名 = 源表表头原文；引擎回放时按字段名取值，与真实导入完全一致。
 *
 * 用法（源文件路径可覆盖）：
 *   node tools/cleaning/build-baseline-snapshot.mjs \
 *     --inventory "D:/.../库存结存表20261203.xlsx" \
 *     --schedule  "D:/.../productionScheduling.xlsx"
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'fflate'
import { readWorkbookRows } from '../../src/utils/xlsxStream.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CACHE = path.join(HERE, 'cache')

const DEFAULTS = {
  inventory: 'D:/Ghaniyy/Code/Demo/网布表格/kucunyujing1.1/docs/测试数据/备货策略测试1203/库存结存表20261203.xlsx',
  schedule: 'D:/Ghaniyy/Code/Demo/网布表格/kucunyujing1.1/docs/测试数据/备货策略测试1203/1796283957127productionScheduling.xlsx',
}

function parseArgs(argv) {
  const options = { ...DEFAULTS }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--inventory') options.inventory = argv[++i]
    else if (arg.startsWith('--inventory=')) options.inventory = arg.slice('--inventory='.length)
    else if (arg === '--schedule') options.schedule = argv[++i]
    else if (arg.startsWith('--schedule=')) options.schedule = arg.slice('--schedule='.length)
  }
  return options
}

/** 表头 + 数据行 → 对象行（键 = 表头原文，空列丢弃） */
function toRecords(rows) {
  const [headerRow, ...body] = rows
  const header = (headerRow?.cells ?? []).map((cell) => String(cell ?? '').trim())
  const records = []
  for (const row of body) {
    const record = {}
    let hasValue = false
    header.forEach((label, index) => {
      if (!label) return
      const value = row.cells[index]
      record[label] = value === undefined ? '' : value
      if (!hasValue && String(value ?? '').trim() !== '') hasValue = true
    })
    if (hasValue) records.push(record)
  }
  return records
}

/** 与引擎 toDaySerial 同口径：Excel 序列号或文本日期 → YYYY-MM-DD */
function dayText(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 20000) {
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(value) * 86400000)
      .toISOString()
      .slice(0, 10)
  }
  const text = String(value ?? '').trim()
  const matched = text.match(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/)
  if (!matched) return ''
  return `${matched[1]}-${String(matched[2]).padStart(2, '0')}-${String(matched[3]).padStart(2, '0')}`
}

function readSheet(filePath) {
  const data = new Uint8Array(fs.readFileSync(filePath))
  const { sheetName, rows } = readWorkbookRows(data, 0)
  const records = toRecords(rows)
  return { sheetName, records }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  for (const [key, file] of Object.entries(options)) {
    if (!fs.existsSync(file)) throw new Error(`找不到 ${key} 源文件：${file}`)
  }

  const inventory = readSheet(options.inventory)
  const schedule = readSheet(options.schedule)

  // 产品资料**不进快照**：回放时引擎按「没给文件就走字典缓存」取当前字典，
  // 这样清空后重算与「更新字典后重算」用同一份口径，也省掉一份 1 MB 的冗余。
  const cacheFile = path.join(CACHE, 'productMaster.json')
  if (!fs.existsSync(cacheFile)) throw new Error('缺少产品资料缓存，请先跑一次 npm run clean --update-cache')

  // 数据日 = 排期里最大的「下单日期」（与引擎 dataDateField 同口径）
  const days = schedule.records.map((row) => dayText(row['下单日期'])).filter(Boolean).sort()
  const dataDate = days[days.length - 1] ?? ''
  if (!dataDate) throw new Error('排期表里没有可用的「下单日期」，无法确定数据日')

  const sources = {
    库存结存表: inventory.records,
    生产排单: schedule.records,
  }
  const counts = Object.fromEntries(Object.entries(sources).map(([label, rows]) => [label, rows.length]))

  const payload = {
    version: 1,
    generatedAt: new Date().toISOString(),
    dataDate,
    files: {
      库存结存表: path.basename(options.inventory),
      生产排单: path.basename(options.schedule),
    },
    counts,
    sources,
  }
  const text = JSON.stringify(payload)
  const bytes = gzipSync(new TextEncoder().encode(text), { level: 6 })
  const outFile = path.join(CACHE, 'baselineSnapshot.json.gz')
  fs.writeFileSync(outFile, bytes)

  // 业务日 = 数据日 + 1
  const [y, m, d] = dataDate.split('-').map(Number)
  const businessDate = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10)

  const meta = {
    version: payload.version,
    generatedAt: payload.generatedAt,
    dataDate,
    businessDate,
    files: payload.files,
    counts,
    jsonBytes: Buffer.byteLength(text),
    bytes: bytes.length,
  }

  fs.writeFileSync(
    path.join(CACHE, 'baselineSnapshotMeta.json'),
    `${JSON.stringify(meta, null, 2)}\n`,
  )

  console.log(`数据日 ${meta.dataDate} · 业务日 ${meta.businessDate}`)
  console.log(`行数 ${JSON.stringify(counts)}`)
  console.log(`JSON ${(meta.jsonBytes / 1024 / 1024).toFixed(2)} MB → gzip ${(bytes.length / 1024).toFixed(0)} KB`)
  console.log(`写入 ${outFile}`)
}

main()
