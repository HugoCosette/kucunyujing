/**
 * 真实 11 月滚动导入演示（10 天 × 3 张分表）
 * ==================================================================
 * 用 `tools/cleaning/data/1203/` 里的真实导出当原料：
 *   - 出库明细表_2025年9月-2026年12月.xlsx（真实 66.8 万行，2025-09-01 ~ 2026-12-03）
 *   - 库存结存表20261203.xlsx（12-02 23:59 结存，真实 2 万 SKU）
 *   - 1796365483870productionScheduling.xlsx（排期表头，只借列名）
 * 产品资料与出码率不随包发：网页用系统字典（cache/productMaster.json / rates.json）。
 *
 * 剧本：数据日 2026-11-23 → 2026-12-02（业务日 11-24 → 12-03），10 天。
 *   D1 的明细是 2025-09-01 ~ 11-23 全量（≈65 万行）；D2~D10 每天只放当天真实行。
 *   12 个演员 SKU（6 个正常链路 + 6 个异常场景）从真实数据里按条件自动挑，
 *   结存按「需安排 = n 缸」反推，保证打开页面就是红灯 + 正好 n 缸。
 *
 * 用法（在 tools/demo-data 下执行）：
 *   node --max-old-space-size=6144 build-real-rolling-demo.mjs
 *   node --max-old-space-size=6144 build-real-rolling-demo.mjs --out ../../docs/测试数据/xxx --no-check
 *   node --max-old-space-size=6144 build-real-rolling-demo.mjs --check-only   # 只跑自检
 *   node --max-old-space-size=6144 build-real-rolling-demo.mjs --skip-d1      # 不写 D1（用原始导出代替）
 *
 * 产物：{OUT}/day-01 … day-10（出入库明细.xlsx / 库存结存表.xlsx / 生产排期Scheduling.xlsx）+ README.md
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import XLSX from 'xlsx'

import { runCleaning } from '../cleaning/engine.mjs'
import { createEvaluator, evaluateItem, resolveBaseMonthIndex } from '../../src/stocking/engine.js'
import { normalizeConfig } from '../../src/stocking/validate.js'
import configFile from '../../src/stocking/config.json' with { type: 'json' }
import purchaseSettings from '../../src/purchase/settings.json' with { type: 'json' }
import { calculateInventoryRow, getSuggestedPlanned } from '../../src/utils/inventory.js'
import { planOrderQuantity, resolveVatRule } from '../../src/purchase/vat.js'
import { buildInTransitIndex } from '../../src/purchase/inTransit.js'
import { buildOrderIndex, pendingOrderTotalsOf } from '../../src/purchase/resolve.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const CLEANING = join(HERE, '..', 'cleaning')
const REPO = join(HERE, '..', '..')
const DATA_DIR = join(CLEANING, 'data', '1203')
const CACHE_DIR = join(CLEANING, 'cache')
const DEFAULT_OUT = join(REPO, 'docs', '测试数据', '滚动导入-真实11月')

const SRC = {
  detail: join(DATA_DIR, '出库明细表_2025年9月-2026年12月.xlsx'),
  stock: join(DATA_DIR, '库存结存表20261203.xlsx'),
  schedule: join(DATA_DIR, '1796365483870productionScheduling.xlsx'),
}

const OUTPUT_NAME = {
  出入库明细: '出入库明细.xlsx',
  库存结存表: '库存结存表.xlsx',
  生产排单: '生产排期Scheduling.xlsx',
}

/** 10 天剧本：数据日（业务日 = 数据日 + 1，就是页面上的「今天」） */
const PLAN_DAYS = [
  '2026-11-23',
  '2026-11-24',
  '2026-11-25',
  '2026-11-26',
  '2026-11-27',
  '2026-11-28',
  '2026-11-29',
  '2026-11-30',
  '2026-12-01',
  '2026-12-02',
]

const A_KEYS = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6']
const B_ROLES = [
  { key: 'B1', label: '1#外部单', note: 'D1 排期已有外部在产（本系统没下过单），回仓当天只进仓不结算；需安排应为 0' },
  { key: 'B2', label: '2#没下成', note: 'D1 下单，D2 排期不出现 → 整单作废' },
  { key: 'B3', label: '3#少排', note: 'D1 下单，D2 只排 n−1 缸' },
  { key: 'B4', label: '4#多排', note: 'D1 下单，D2 排了 n+1 缸' },
  { key: 'B5', label: '5#分批', note: 'D1 下单，D2 拆 3 行，D3/D4/D5 每天回仓 1 行' },
  { key: 'B6', label: '6#新老交替', note: 'D1 老批在产 + 照常下单，D2 老批消失 + 新批进入（不能误作废）' },
]
const MONOCHROME_WORDS = ['本白', '大白', '黑白', '黑色']

/* ---------------------------------------------------------------- */
/* 一、小工具                                                        */
/* ---------------------------------------------------------------- */

function parseArgs(argv) {
  const options = { out: null, check: true, checkOnly: false, keep: false, skipD1: false, limitD1: 0 }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') options.out = argv[(i += 1)] || null
    else if (arg === '--no-check') options.check = false
    else if (arg === '--check-only') {
      options.checkOnly = true
      options.check = true
    } else if (arg === '--keep') options.keep = true
    else if (arg === '--skip-d1') options.skipD1 = true
    else if (arg === '--limit-d1') options.limitD1 = Math.max(0, Number(argv[(i += 1)]) || 0)
  }
  return options
}

const EXCEL_EPOCH = Date.UTC(1899, 11, 30)
const dayOfSerial = (value) => {
  const serial = Number(value)
  if (!Number.isFinite(serial) || serial < 20000) return ''
  return new Date(EXCEL_EPOCH + Math.round(serial) * 86400000).toISOString().slice(0, 10)
}
const addDays = (day, delta) => {
  const [year, month, date] = day.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, date + delta)).toISOString().slice(0, 10)
}
const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100
const keyOf = (product, color) => `${String(product ?? '').trim()}|${String(color ?? '').trim()}`
const isMonochrome = (color) => MONOCHROME_WORDS.some((word) => String(color).includes(word))

function readGrid(file, sheetName) {
  const book = XLSX.readFile(file, { dense: true })
  const sheet = sheetName ? book.Sheets[sheetName] : book.Sheets[book.SheetNames[0]]
  if (!sheet) throw new Error(`找不到工作表：${file}`)
  const grid = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' })
  const header = (grid[0] ?? []).map((cell) => String(cell ?? '').trim())
  const rows = grid.slice(1).filter((row) => row.some((cell) => String(cell ?? '').trim() !== ''))
  return { header, rows }
}

/** 明细只保留系统真正读取的列（与 `SALES_LEDGER_FIELDS` 一致）：
 *  真实导出还有月份 / 制单时间 / 单号 / 来源单据 / 入库条数 / 入库数量 / 数据来源，
 *  清洗一个都不读；D1 有 65 万行，带着这些列会让单份 xlsx 从 45 MB 涨到 100 MB 以上。 */
const DETAIL_COLUMNS = ['品名', '颜色', '单位', '出库数量', '做账日期', '客户']

function projectDetail(header, rows) {
  const indexes = DETAIL_COLUMNS.map((name) => header.indexOf(name))
  if (indexes.some((index) => index < 0)) throw new Error('明细表缺少系统需要的列')
  return {
    header: DETAIL_COLUMNS,
    rows: rows.map((row) => indexes.map((index) => row[index])),
  }
}

function writeSheet(dir, fileName, header, rows) {
  mkdirSync(dir, { recursive: true })
  const aoa = [header]
  for (const row of rows) aoa.push(row)
  // dense 建表 + 大表不开共享字符串表：D1 明细 65 万行 × 14 列 = 900 万个单元格，
  // 用默认的 { A1: {...} } 映射会慢十倍以上、内存顶到 3 GB；bookSST 还要再给每个单元格做一次哈希。
  const sheet = XLSX.utils.aoa_to_sheet(aoa, { dense: true })
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, sheet, 'Sheet')
  const options = { compression: true, dense: true, bookSST: true }
  XLSX.writeFile(book, join(dir, fileName), options)
}

function dirSize(dir) {
  let total = 0
  for (const name of readdirSync(dir)) total += statSync(join(dir, name)).size
  return total
}

function activeConfig() {
  const profiles = configFile.profiles ?? []
  const active = profiles.find((profile) => profile.id === configFile.activeProfileId) ?? profiles[0]
  return normalizeConfig(active?.config ?? {})
}

function loadDictionary() {
  const productMaster = JSON.parse(readFileSync(join(CACHE_DIR, 'productMaster.json'), 'utf8'))
  const rates = JSON.parse(readFileSync(join(CACHE_DIR, 'rates.json'), 'utf8'))
  const rateOf = new Map()
  for (const row of rates) {
    const name = String(row?.['品名'] ?? '').trim()
    const rate = Number(row?.['出码率'])
    if (name && Number.isFinite(rate) && rate > 0) rateOf.set(name, rate)
  }
  const master = new Map()
  for (const row of productMaster) {
    const product = String(row?.['品名'] ?? '').trim()
    const color = String(row?.['颜色'] ?? '').trim()
    const unit = String(row?.['单位'] ?? '').trim()
    if (!product || !color) continue
    master.set(keyOf(product, color), { product, color, unit })
  }
  return { productMaster, rates, rateOf, master }
}

/** 明细行 → 公斤（与清洗引擎同一口径：公斤原值，码 ÷ 出码率） */
function toKilogram(qty, unit, product, rateOf) {
  if (unit === '公斤') return qty
  if (unit === '码') return qty / (rateOf.get(product) || 1)
  return 0
}

/* ---------------------------------------------------------------- */
/* 二、主流程                                                        */
/* ---------------------------------------------------------------- */

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const outDir = options.out ? resolve(process.cwd(), options.out) : DEFAULT_OUT

  console.log('读取真实分表…')
  const detail = readGrid(SRC.detail, '出库明细')
  const stock = readGrid(SRC.stock)
  const schedule = readGrid(SRC.schedule)
  const dictionary = loadDictionary()

  const dcol = {
    day: detail.header.indexOf('做账日期'),
    product: detail.header.indexOf('品名'),
    color: detail.header.indexOf('颜色'),
    unit: detail.header.indexOf('单位'),
    qty: detail.header.indexOf('出库数量'),
    customer: detail.header.indexOf('客户'),
  }
  for (const name of ['day', 'product', 'color', 'unit', 'qty']) {
    if (dcol[name] < 0) throw new Error(`明细表缺少「${name}」列`)
  }

  const dayFirst = PLAN_DAYS[0]
  const dayLast = PLAN_DAYS[PLAN_DAYS.length - 1]
  const historyRows = []
  const rowsByDay = new Map()
  for (const row of detail.rows) {
    const day = dayOfSerial(row[dcol.day])
    if (!day || day > dayLast) continue
    if (day <= dayFirst) historyRows.push(row)
    else {
      if (!rowsByDay.has(day)) rowsByDay.set(day, [])
      rowsByDay.get(day).push(row)
    }
  }
  console.log(
    `D1 明细 ${historyRows.length.toLocaleString()} 行；D2~D10 每天 ` +
      PLAN_DAYS.slice(1).map((day) => (rowsByDay.get(day) ?? []).length).join('/') +
      ' 行',
  )

  /* ---------- 选演员（口径与网页一致：先跑一遍引擎拿到 D1 的销售表 / 总表） ---------- */
  const metrics = buildSalesMetrics(historyRows, dcol, dictionary.rateOf)
  const exact = await evaluateHistory({ historyRows, dcol, dictionary })
  const evaluator = createEvaluator(activeConfig(), { baseIndex: exact.baseIndex })
  const vatRule = resolveVatRule(purchaseSettings, {})
  const funnel = { total: metrics.bySku.size, inDict: 0, convertible: 0, stable: 0, dailyCovered: 0, participates: 0, vatOk: 0 }
  const candidates = []
  for (const [key, metric] of metrics.bySku) {
    const meta = dictionary.master.get(key)
    if (!meta) continue
    funnel.inDict += 1
    if (meta.unit !== '公斤' && !(meta.unit === '码' && dictionary.rateOf.has(meta.product))) continue
    funnel.convertible += 1
    if (!metric.stable) continue
    funnel.stable += 1
    if (!metric.dailyCovered) continue
    funnel.dailyCovered += 1
    const one = exact.bySku.get(key)
    if (!one) continue
    const evaluated = evaluateItem(
      {
        skuId: key,
        product: meta.product,
        color: meta.color,
        category: one.category,
        monthlyAvgCount: one.monthlyAvgCount,
        monthSales: one.monthSales,
        activeCustomers: one.customers,
      },
      evaluator,
    )
    const coefficients = evaluated.stockingCoefficients
    const dailySales = Number(evaluated.dailySales) || 0
    if (!evaluated.modeParticipates || !coefficients || dailySales <= 0) continue
    funnel.participates += 1
    const normalStock = coefficients.normal * dailySales
    const redLineKg = coefficients.redLine * dailySales
    const plan = planOrderQuantity(normalStock - redLineKg, vatRule, { skuId: key })
    if (!plan.vatCount || plan.vatCount < 2 || plan.vatCount > 4) continue
    // 缸规则是「就近取整」：需要 995 公斤时可能只下 4 缸（960），那就压不到红线以下。
    // 只有当整缸量 ≥ 正常库存 − 红线时才要，演员才会一进页面就是红灯 + 正好 n 缸。
    if (plan.rounded + 1e-6 < normalStock - redLineKg) continue
    funnel.vatOk += 1
    candidates.push({
      key,
      product: meta.product,
      color: meta.color,
      unit: meta.unit,
      // 结存表里的数量是 SKU 自己的单位：码单位的 kgFactor = 1/出码率，反推在仓时要先折成码数。
      // 用引擎算出来的公斤系数，保证和网页完全一致。
      kgFactor: one.kgFactor || 1,
      modeName: evaluated.modeName,
      dailySales: round2(dailySales),
      monthlySales: round2(evaluated.monthlySales),
      normalStock: round2(normalStock),
      redLineKg: round2(redLineKg),
      orderKg: plan.rounded,
      vatCount: plan.vatCount,
      kgPerVat: plan.kgPerVat,
    })
  }
  candidates.sort((left, right) => left.orderKg - right.orderKg || left.normalStock - right.normalStock)
  console.log(
    `选角漏斗：明细 SKU ${funnel.total} → 字典 ${funnel.inDict} → 可换算公斤 ${funnel.convertible} → ` +
      `近 3 月销量稳定 ${funnel.stable} → 每天有出库 ${funnel.dailyCovered} → 参与备货 ${funnel.participates} → ` +
      `需安排 2~4 缸 ${funnel.vatOk}`,
  )
  if (candidates.length < 12) {
    throw new Error(`符合条件的演员只有 ${candidates.length} 个（需要 12 个），请换一份明细或放宽选法`)
  }

  // B1 / B6 要有足够大的正常库存来压住「在产」：取正常库存最大的两个，
  // 在产 / 老批公斤数按实际库存等比收敛（README 里写的就是实际值）
  const byNormal = [...candidates].sort((left, right) => right.normalStock - left.normalStock)
  const b1 = byNormal.shift()
  const b6 = byNormal.shift()
  if (!b1 || !b6) throw new Error('没有足够大的 SKU 演「外部单 / 新老交替」')
  const floor100 = (value) => Math.max(200, Math.floor(value / 100) * 100)
  b1.externalKg = floor100(Math.min(1200, b1.normalStock - 200))
  b6.oldKg = floor100(Math.min(1100, b6.normalStock - b6.orderKg - 200))
  const pool = byNormal
  const actors = { B1: b1, B6: b6 }
  for (const key of A_KEYS) actors[key] = pool.shift()
  for (const role of B_ROLES) {
    if (['B1', 'B6'].includes(role.key)) continue
    actors[role.key] = pool.shift()
  }
  for (const [key, actor] of Object.entries(actors)) {
    if (!actor) throw new Error(`演员 ${key} 没选到`)
  }

  const actorKeys = new Set(Object.values(actors).map((actor) => actor.key))
  const bgKey = [...metrics.bySku.keys()].find((key) => !actorKeys.has(key) && dictionary.master.has(key))

  /* ---------- 结存：真实 12-02 结存倒推回 D1 ---------- */
  const scol = {
    product: stock.header.indexOf('品名'),
    color: stock.header.indexOf('颜色'),
    unit: stock.header.indexOf('单位'),
    qty: stock.header.indexOf('数量'),
  }
  const stockLast = new Map()
  for (const row of stock.rows) {
    const key = keyOf(row[scol.product], row[scol.color])
    if (!key || key === '|') continue
    stockLast.set(key, (stockLast.get(key) ?? 0) + (Number(row[scol.qty]) || 0))
  }
  const outUnitsAfter = new Map()
  for (const day of PLAN_DAYS.slice(1)) {
    for (const row of rowsByDay.get(day) ?? []) {
      const qty = Number(row[dcol.qty]) || 0
      if (qty <= 0) continue
      const key = keyOf(row[dcol.product], row[dcol.color])
      outUnitsAfter.set(key, (outUnitsAfter.get(key) ?? 0) + qty)
    }
  }
  const stockFirst = new Map()
  for (const [key, qty] of stockLast) stockFirst.set(key, round2(qty + (outUnitsAfter.get(key) ?? 0)))
  for (const [key, units] of outUnitsAfter) {
    if (!stockFirst.has(key)) stockFirst.set(key, round2(units))
  }

  /* ---------- 剧本事件 ---------- */
  const events = buildEvents(actors, bgKey)
  for (const key of Object.keys(actors)) {
    const actor = actors[key]
    const producing = events.producingAt(1, key)
    const orderKg = events.orderKgOf(key)
    // 结存要向上取整：让「正常库存 − (在仓 + 在产)」不超过 n 缸，需安排才正好等于整缸量
    actor.stockD1 = Math.ceil((actor.normalStock - producing - orderKg) / (actor.kgFactor || 1))
    if (actor.stockD1 < 0) throw new Error(`${key} 反推的在仓为负（${actor.stockD1}），请换更大的 SKU`)
    stockFirst.set(actor.key, actor.stockD1)
  }

  /* ---------- 逐日写盘 ---------- */
  if (!options.checkOnly) {
    if (!options.keep && existsSync(outDir)) {
      for (let dayNo = 1; dayNo <= 40; dayNo += 1) {
        const dir = join(outDir, `day-${String(dayNo).padStart(2, '0')}`)
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
      }
    }
    const stockNow = new Map(stockFirst)
    let totalBytes = 0
    for (let index = 0; index < PLAN_DAYS.length; index += 1) {
      const day = PLAN_DAYS[index]
      const dayNo = index + 1
      const dir = join(outDir, `day-${String(dayNo).padStart(2, '0')}`)

      if (dayNo > 1) {
        for (const row of rowsByDay.get(day) ?? []) {
          const qty = Number(row[dcol.qty]) || 0
          if (qty <= 0) continue
          const unit = String(row[dcol.unit] ?? '').trim()
          if (unit !== '公斤' && unit !== '码') continue
          const key = keyOf(row[dcol.product], row[dcol.color])
          stockNow.set(key, Math.max(0, round2((stockNow.get(key) ?? 0) - qty)))
        }
        for (const [role, kg] of events.inboundOf(dayNo)) {
          // 回仓的公斤数也要折成 SKU 单位（码单位的结存是码数）；inbound 里记的是角色名，先换成 skuId
          const actor = actors[role]
          const skuId = actor?.key ?? role
          const factor = actor?.kgFactor || 1
          stockNow.set(skuId, round2((stockNow.get(skuId) ?? 0) + kg / factor))
        }
      }

      const detailRows =
        dayNo === 1
          ? options.skipD1
            ? null
            : options.limitD1
              ? historyRows.slice(0, options.limitD1)
              : historyRows
          : rowsByDay.get(day) ?? []
      const startedAt = Date.now()
      if (detailRows) {
        const projected = projectDetail(detail.header, detailRows)
        writeSheet(dir, OUTPUT_NAME['出入库明细'], projected.header, projected.rows)
      }

      const stockRows = []
      for (const [key, qty] of stockNow) {
        const [product, color] = key.split('|')
        const meta = dictionary.master.get(key)
        const row = new Array(stock.header.length).fill('')
        row[scol.product] = product
        row[scol.color] = color
        if (meta) row[scol.unit] = meta.unit
        row[scol.qty] = Math.max(0, Math.round(qty))
        stockRows.push(row)
      }
      writeSheet(dir, OUTPUT_NAME['库存结存表'], stock.header, stockRows)

      const scheduleRows = events.scheduleOf(dayNo).map((event) => {
        const row = new Array(schedule.header.length).fill('')
        row[schedule.header.indexOf('缸号')] = event.gangNo
        row[schedule.header.indexOf('生产卡号')] = event.cardNo
        row[schedule.header.indexOf('下单日期')] = event.orderDay
        row[schedule.header.indexOf('进仓日期')] = event.inboundDay
        row[schedule.header.indexOf('染厂名称')] = '连江治建霞'
        row[schedule.header.indexOf('品名')] = event.product
        row[schedule.header.indexOf('天鸿颜色')] = event.color
        row[schedule.header.indexOf('实际胚布用量')] = event.kg
        row[schedule.header.indexOf('时长')] = '30天'
        return row
      })
      writeSheet(dir, OUTPUT_NAME['生产排单'], schedule.header, scheduleRows)

      const bytes = existsSync(dir) ? dirSize(dir) : 0
      totalBytes += bytes
      console.log(
        `  day-${String(dayNo).padStart(2, '0')}（数据日 ${day}）：明细 ${
          detailRows ? detailRows.length.toLocaleString() : '（跳过）'
        } 行 / 结存 ${stockRows.length.toLocaleString()} 行 / 排期 ${scheduleRows.length} 行，${(bytes / 1024 / 1024).toFixed(1)} MB，` +
          `${((Date.now() - startedAt) / 1000).toFixed(0)}s`,
      )
    }
    writeReadme(outDir, actors)
    console.log(`合计 ${(totalBytes / 1024 / 1024).toFixed(1)} MB → ${outDir}`)
  }

  printActors(actors)
  if (options.check) await runCheck({ outDir, actors, dictionary })
}

/* ---------------------------------------------------------------- */
/* 三、剧本事件                                                      */
/* ---------------------------------------------------------------- */

function buildEvents(actors, bgKey) {
  const bgMeta = bgKey ? bgKey.split('|') : ['演示背景品', '背景色']

  const orderKgOf = (key) => (key === 'B1' ? 0 : actors[key].orderKg)
  const inboundMap = new Map()
  const addInbound = (dayNo, key, kg) => {
    if (!inboundMap.has(dayNo)) inboundMap.set(dayNo, [])
    inboundMap.get(dayNo).push([key, kg])
  }

  const batches = new Map()
  let seq = 0
  const addBatch = ({ key, batch, kg, orderDay, product, color }) => {
    seq += 1
    batches.set(`${key}#${batch}`, {
      key,
      batch,
      kg,
      product: product ?? actors[key]?.product ?? bgMeta[0],
      color: color ?? actors[key]?.color ?? bgMeta[1],
      orderDay,
      inboundDay: addDays(orderDay, 20),
      gangNo: `GH-${String(seq).padStart(4, '0')}`,
      cardNo: `A${String(260000 + seq)}`,
    })
  }

  // D1：B1 外部单；B6 老批
  addBatch({ key: 'B1', batch: 'ext', kg: actors.B1.externalKg, orderDay: PLAN_DAYS[0] })
  addBatch({ key: 'B6', batch: 'old', kg: actors.B6.oldKg, orderDay: addDays(PLAN_DAYS[0], -9) })
  // 背景排期：把每天的数据日顶到当天（D2 / D7 有真实新单，不需要）
  const bgDays = new Set()
  for (let dayNo = 1; dayNo <= PLAN_DAYS.length; dayNo += 1) {
    if (dayNo === 2 || dayNo === 7) continue
    bgDays.add(dayNo)
    addBatch({ key: '__bg', batch: `bg${dayNo}`, kg: 40, orderDay: PLAN_DAYS[dayNo - 1] })
  }

  // D2：A 组 + B3/B4/B5/B6 新批进排期（B2 不出现）
  const orderDay = PLAN_DAYS[1]
  for (const key of A_KEYS) addBatch({ key, batch: 'r1', kg: orderKgOf(key), orderDay })
  addBatch({ key: 'B3', batch: 'r1', kg: (actors.B3.vatCount - 1) * actors.B3.kgPerVat, orderDay })
  addBatch({ key: 'B4', batch: 'r1', kg: (actors.B4.vatCount + 1) * actors.B4.kgPerVat, orderDay })
  const b5Part = round2(actors.B5.orderKg / 3)
  for (let part = 1; part <= 3; part += 1) addBatch({ key: 'B5', batch: `r1p${part}`, kg: b5Part, orderDay })
  addBatch({ key: 'B6', batch: 'r1', kg: actors.B6.orderKg, orderDay })

  // 回仓：从排期消失、结存加回来
  addInbound(2, 'B6', actors.B6.oldKg)
  addInbound(3, 'B1', actors.B1.externalKg)
  addInbound(3, 'B5', b5Part)
  addInbound(4, 'A1', orderKgOf('A1'))
  addInbound(4, 'A2', orderKgOf('A2'))
  addInbound(4, 'A3', orderKgOf('A3'))
  addInbound(4, 'B5', b5Part)
  addInbound(5, 'A4', orderKgOf('A4'))
  addInbound(5, 'A5', orderKgOf('A5'))
  addInbound(5, 'A6', orderKgOf('A6'))
  addInbound(5, 'B5', b5Part)

  // D7：第二轮（A 组），D8 / D9 回仓
  for (const key of A_KEYS) addBatch({ key, batch: 'r2', kg: orderKgOf(key), orderDay: PLAN_DAYS[6] })
  addInbound(8, 'A1', orderKgOf('A1'))
  addInbound(8, 'A2', orderKgOf('A2'))
  addInbound(8, 'A3', orderKgOf('A3'))
  addInbound(9, 'A4', orderKgOf('A4'))
  addInbound(9, 'A5', orderKgOf('A5'))
  addInbound(9, 'A6', orderKgOf('A6'))

  // 批次存续区间：回仓那天就不在排期里
  const lifetimes = []
  const alive = (key, batch, from, to) => lifetimes.push({ key, batch, from, to })
  for (const key of A_KEYS) {
    alive(key, 'r1', 2, key <= 'A3' ? 3 : 4)
    alive(key, 'r2', 7, key <= 'A3' ? 7 : 8)
  }
  alive('B1', 'ext', 1, 2)
  alive('B3', 'r1', 2, 99)
  alive('B4', 'r1', 2, 99)
  alive('B5', 'r1p1', 2, 2)
  alive('B5', 'r1p2', 2, 3)
  alive('B5', 'r1p3', 2, 4)
  alive('B6', 'old', 1, 1)
  alive('B6', 'r1', 2, 99)
  for (const dayNo of bgDays) alive('__bg', `bg${dayNo}`, dayNo, dayNo)

  const scheduleOf = (dayNo) =>
    lifetimes
      .filter((entry) => entry.from <= dayNo && dayNo <= entry.to)
      .map((entry) => batches.get(`${entry.key}#${entry.batch}`))
      .filter((event) => event && event.kg > 0)

  const producingAt = (dayNo, key) =>
    scheduleOf(dayNo)
      .filter((event) => event.key === key)
      .reduce((sum, event) => sum + event.kg, 0)

  return { scheduleOf, inboundOf: (dayNo) => inboundMap.get(dayNo) ?? [], producingAt, orderKgOf }
}

/* ---------------------------------------------------------------- */
/* 四、历史指标与选角                                                */
/* ---------------------------------------------------------------- */

const LAST_MONTHS = 3

function buildSalesMetrics(rows, dcol, rateOf) {
  const bySku = new Map()
  const monthSet = new Set()
  for (const row of rows) {
    const product = String(row[dcol.product] ?? '').trim()
    const color = String(row[dcol.color] ?? '').trim()
    const qty = Number(row[dcol.qty]) || 0
    if (!product || !color || qty <= 0) continue
    const day = dayOfSerial(row[dcol.day])
    if (!day) continue
    const month = day.slice(0, 7)
    const unit = String(row[dcol.unit] ?? '').trim()
    monthSet.add(month)
    const key = keyOf(product, color)
    const entry = bySku.get(key) ?? {
      kgByMonth: new Map(),
      countByMonth: new Map(),
      days: new Map(),
      customers: new Set(),
    }
    entry.kgByMonth.set(month, (entry.kgByMonth.get(month) ?? 0) + toKilogram(qty, unit, product, rateOf))
    const count = unit === '码' ? qty / 100 : unit === '公斤' ? qty / 20 : 0
    entry.countByMonth.set(month, (entry.countByMonth.get(month) ?? 0) + count)
    entry.days.set(day, true)
    const customer = String(row[dcol.customer] ?? '').trim()
    if (customer) entry.customers.add(customer)
    bySku.set(key, entry)
  }

  const monthKeys = [...monthSet].sort()
  const baseIndex = Math.max(0, monthKeys.length - 2)
  const recentMonths = lastMonths(PLAN_DAYS[0], LAST_MONTHS)
  for (const [key, entry] of bySku) {
    const monthSales = monthKeys.map((month) => round2(entry.kgByMonth.get(month) ?? 0))
    const counts = monthKeys.map((month) => entry.countByMonth.get(month) ?? 0)
    const cumulativeCount = counts.reduce((sum, value) => sum + value, 0)
    const activeMonths = counts.filter((value) => value > 0).length
    const values = recentMonths.map((month) => entry.kgByMonth.get(month) ?? 0)
    const stable = values.every((value) => value > 0) && Math.max(...values) / Math.min(...values) <= 2
    const dailyCovered = recentMonths.every((month) => {
      const [year, mon] = month.split('-').map(Number)
      const totalDays = new Date(Date.UTC(year, mon, 0)).getUTCDate()
      const hit = [...entry.days.keys()].filter((day) => day.startsWith(month)).length
      // 「近 3 个月每天都出库」在真实数据里只有二十几个 SKU 满足，放宽成「当月至少六成天数有出库」，
      // 既保留「天天在卖」的直觉，又够挑出 12 个演员。
      return hit >= Math.ceil(totalDays * 0.6)
    })
    bySku.set(key, {
      monthSales,
      monthlyAvgCount: round2(activeMonths ? cumulativeCount / activeMonths : 0),
      customers: entry.customers.size,
      stable,
      dailyCovered,
      monochrome: isMonochrome(key.split('|')[1]),
    })
  }
  return { bySku, baseIndex, monthKeys }
}

function lastMonths(lastDay, count) {
  const [year, month] = lastDay.slice(0, 7).split('-').map(Number)
  const out = []
  for (let index = count; index >= 1; index -= 1) {
    const total = year * 12 + (month - 1) - index
    out.push(`${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`)
  }
  return out
}

/**
 * 用真实引擎把 D1 的历史明细算一遍（结存 / 排期都留空），
 * 得到每个 SKU 与网页完全一致的销售指标、公斤系数与色彩分类。
 * 选角与反推结存都以这一份为准——自己再写一套聚合迟早会和引擎差几公斤。
 */
async function evaluateHistory({ historyRows, dcol, dictionary }) {
  const pickField = (row, name) => {
    if (name === '品名') return row[dcol.product]
    if (name === '颜色') return row[dcol.color]
    if (name === '单位') return row[dcol.unit]
    if (name === '出库数量') return row[dcol.qty]
    if (name === '做账日期') return row[dcol.day]
    if (name === '客户') return row[dcol.customer]
    return ''
  }
  const readRecords = async (source, fields, handle) => {
    if (source.label === '产品资料') {
      for (const row of dictionary.productMaster) handle(pick(row, fields))
      return { sheetName: '产品资料' }
    }
    if (source.label === '出码率') {
      for (const row of dictionary.rates) handle(pick(row, fields))
      return { sheetName: '出码率' }
    }
    if (source.label !== '出入库明细') {
      // 排期只放一行占位，把「数据日上限」钉在 D1 那天（= 11-23）。
      // 不给排期时引擎会退回「系统日 − 1」，启用窗口会整体后移一个月，和网页算出来的数差 1%。
      if (source.label === '生产排单') {
        const record = {}
        for (const name of fields) {
          record[name] =
            name === '品名' ? '__bg' : name === '天鸿颜色' ? '__bg' : name === '下单日期' ? PLAN_DAYS[0] : name === '实际胚布用量' ? 0 : ''
        }
        handle(record)
      }
      return { sheetName: source.label }
    }
    for (const row of historyRows) {
      const record = {}
      for (const name of fields) record[name] = pickField(row, name)
      handle(record)
    }
    return { sheetName: source.label }
  }
  const result = await runCleaning({ readRecords })
  const sales = result.tables['销售表']
  const total = result.tables['总表']
  const sat = (name) => sales.columns.indexOf(name)
  const tat = (name) => total.columns.indexOf(name)
  const monthColumns = sales.columns
    .map((name, index) => ({ name, index }))
    .filter((entry) => /^\d{4}-\d{2}月销量$/.test(entry.name))
    .sort((left, right) => left.name.localeCompare(right.name))
  const monthKeys = monthColumns.map((entry) => entry.name.slice(0, 7))
  const baseIndex = resolveBaseMonthIndex(monthKeys, result.dataDate)

  const bySku = new Map()
  const salesRows = new Map()
  for (const cells of sales.rows) {
    salesRows.set(String(cells[sat('唯一标识')] ?? '').trim(), cells)
  }
  const probe = salesRows.get('挪威网|1#黑色')
  void probe
  for (const cells of total.rows) {
    const key = String(cells[tat('唯一标识')] ?? '').trim()
    if (!key) continue
    const one = salesRows.get(key)
    if (!one) continue
    const cumulativeCount = Number(one[sat('累积条数')]) || 0
    const activeMonths = Number(one[sat('动销月份')]) || 0
    const kgFactor = Number(cells[tat('公斤系数')])
    bySku.set(key, {
      category: String(cells[tat('色彩')] ?? '').trim(),
      kgFactor: Number.isFinite(kgFactor) && kgFactor > 0 ? kgFactor : null,
      monthlyAvgCount: activeMonths ? round2(cumulativeCount / activeMonths) : 0,
      customers: Number(one[sat('累计客户')]) || 0,
      monthSales: monthColumns.map((entry) => Number(one[entry.index]) || 0),
    })
  }
  return { bySku, baseIndex, dataDate: result.dataDate }
}

/* ---------------------------------------------------------------- */
/* 五、自检                                                          */
/* ---------------------------------------------------------------- */

async function runCheck({ outDir, actors, dictionary }) {
  console.log('\n自检：逐日跑真实清洗 + 在途 / 预计库存对账…')
  const lake = new Map()
  const localLedger = {
    collect(row, day) {
      if (!lake.has(day)) lake.set(day, [])
      lake.get(day).push(row)
    },
    async replay({ skipDays, maxDay, minDay, handle }) {
      for (const day of [...lake.keys()].sort()) {
        if (skipDays?.has(day)) continue
        if (maxDay && day > maxDay) continue
        if (minDay && day < minDay) continue
        for (const row of lake.get(day)) handle(row)
      }
    },
  }

  let failures = 0
  const assert = (ok, message) => {
    if (ok) return
    failures += 1
    console.error(`  ✗ ${message}`)
  }
  const history = []
  const actorKeys = Object.keys(actors)
  const migrateKeys = actorKeys.filter((key) => !['B2', 'B3', 'B4'].includes(key))
  const actorBySkuId = new Map(actorKeys.map((key) => [actors[key].key, key]))

  for (let index = 0; index < PLAN_DAYS.length; index += 1) {
    const dayNo = index + 1
    const day = PLAN_DAYS[index]
    const dir = join(outDir, `day-${String(dayNo).padStart(2, '0')}`)
    if (!existsSync(join(dir, OUTPUT_NAME['出入库明细']))) {
      console.log(`  跳过 day-${String(dayNo).padStart(2, '0')}（没有明细文件）`)
      continue
    }
    const result = await runCleaningSource(dir, dictionary, localLedger)
    const items = itemsFromTotalTable(result.tables['总表'])
    const sales = salesIndex(result.tables['销售表'], result.dataDate)
    const byId = new Map(items.map((item) => [item.skuId, item]))
    // 基准月必须与网页一致（最近一个完整月），否则加权月销量会差 5% 以上
    const baseIndex = [...sales.values()][0]?.baseIndex ?? null
    const evaluator = createEvaluator(activeConfig(), { baseIndex })

    const snapshot = (withOrders) => {
      // 第一轮在 D1 下单（业务日 11-24 确认），第二轮在 D6 下单（业务日 11-29 确认）
      const orders = withOrders
        ? [
            ...(dayNo >= 1 ? [...A_KEYS, 'B2', 'B3', 'B4', 'B5', 'B6'].map((key) => ({ key, businessDay: 0 })) : []),
            ...(dayNo >= 6 ? A_KEYS.map((key) => ({ key, businessDay: 5 })) : []),
          ]
        : []
      const orderIndex = buildOrderIndex(
        orders.map((order, orderNo) => ({
          id: `so-${orderNo}`,
          skuId: actors[order.key].key,
          quantity: actors[order.key].orderKg,
          receivedQty: 0,
          status: 'active',
          submittedAt: new Date(Date.UTC(2026, 10, 24) + order.businessDay * 86400000).toISOString(),
        })),
      )
      const importAt = new Date(Date.UTC(2026, 10, 24) + (dayNo - 1) * 86400000).toISOString()
      const inTransit = buildInTransitIndex({
        items,
        pendingOrderTotals: pendingOrderTotalsOf(orderIndex, { from: importAt }),
      })
      const rows = new Map()
      for (const item of items) {
        const one = sales.get(item.skuId) ?? null
        const evaluated = evaluateItem(
          {
            ...item,
            monthlyAvgCount: one?.monthlyAvgCount ?? 0,
            monthSales: one?.monthSales ?? null,
            activeCustomers: one?.activeCustomers ?? 0,
          },
          evaluator,
        )
        rows.set(item.skuId, calculateInventoryRow({ ...evaluated, ...(inTransit.get(item.skuId) ?? {}) }))
      }
      return rows
    }

    const rows = snapshot(true)

    if (dayNo === 1) {
      const before = snapshot(false)
      assert(
        byId.get(actors.B1.key)?.producing === actors.B1.externalKg,
        `D1：引擎没读到 B1 的在产 ${actors.B1.externalKg}`,
      )
      assert(
        byId.get(actors.B6.key)?.producing === actors.B6.oldKg,
        `D1：引擎没读到 B6 老批 ${actors.B6.oldKg}`,
      )
      for (const key of actorKeys) {
        const skuId = actors[key].key
        const rowBefore = before.get(skuId)
        const rowAfter = rows.get(skuId)
        const expected = key === 'B1' ? 0 : actors[key].orderKg
        assert(
          getSuggestedPlanned(rowBefore ?? {}) === expected,
          `D1：${key} 采纳前需安排应为 ${expected}，实际 ${getSuggestedPlanned(rowBefore ?? {})}`,
        )
        if (expected > 0) {
          assert(
            Number(rowBefore?.projectedStock) < actors[key].redLineKg,
            `D1：${key} 采纳前应在红线以下（预计 ${rowBefore?.projectedStock} / 红线 ${actors[key].redLineKg}）`,
          )
          assert(
            Math.abs(Number(rowAfter?.projectedStock) - actors[key].normalStock) < 3,
            `D1：${key} 采纳后预计库存应回到正常库存 ${actors[key].normalStock}`,
          )
        } else {
          assert(
            Math.abs(Number(rowBefore?.projectedStock) - actors[key].normalStock) < 3,
            `D1：${key} 需安排 0 时，在仓 + 在产应正好等于正常库存 ${actors[key].normalStock}`,
          )
        }
      }
    }
    if (dayNo === 2) {
      const scheduled = scheduleEvents(outDir, dayNo, actorBySkuId)
      assert(!scheduled.some((event) => event.key === 'B2'), 'D2：B2 不应出现在排期（没下成）')
      assert(
        scheduled.filter((event) => event.key === 'B3').reduce((sum, event) => sum + event.kg, 0) ===
          (actors.B3.vatCount - 1) * actors.B3.kgPerVat,
        'D2：B3 应少排 1 缸',
      )
      assert(
        scheduled.filter((event) => event.key === 'B4').reduce((sum, event) => sum + event.kg, 0) ===
          (actors.B4.vatCount + 1) * actors.B4.kgPerVat,
        'D2：B4 应多排 1 缸',
      )
      assert(scheduled.filter((event) => event.key === 'B5').length === 3, 'D2：B5 应拆 3 行')
      assert(
        scheduled.filter((event) => event.key === 'B6').length === 1 &&
          scheduled.find((event) => event.key === 'B6').kg === actors.B6.orderKg,
        'D2：B6 只应有新批（老批应回仓）',
      )
    }
    if (dayNo === 3) {
      assert(!scheduleEvents(outDir, 3, actorBySkuId).some((event) => event.key === 'B1'), 'D3：B1 那批应回仓')
    }
    if (dayNo >= 3 && dayNo <= 5) {
      assert(
        scheduleEvents(outDir, dayNo, actorBySkuId).filter((event) => event.key === 'B5').length === 5 - dayNo,
        `D${dayNo}：B5 应每天回仓 1 行`,
      )
    }

    // 位置迁移不改变预计库存：只有当天真实出库会让它变（B2/B3/B4 是撤销 / 少排 / 多排，单独变化）
    if (dayNo > 1) {
      const previous = history.at(-1)
      const outKg = outboundKgOf(dir, day, dictionary.rateOf)
      const driftOf = (key) => {
        const skuId = actors[key].key
        const prevRow = previous.rows.get(skuId)
        const row = rows.get(skuId)
        if (!prevRow || !row) return 0
        return round2(
          Number(row.warehouseKg) + Number(row.inTransitKg) -
            (Number(prevRow.warehouseKg) + Number(prevRow.inTransitKg)) +
            (outKg.get(skuId) ?? 0),
        )
      }
      // 结存被真实出库打到 0 的演员（反推时本来就贴着红线）不再参与这条断言：
      // 0 是「卖光了」的下限，后续出库已经无法从结存里扣，差值不代表迁移出错。
      const drained = (key) => {
        const prevRow = previous.rows.get(actors[key].key)
        const row = rows.get(actors[key].key)
        return Number(prevRow?.warehouseKg ?? 0) <= 0.5 || Number(row?.warehouseKg ?? 0) <= 0.5
      }
      for (const key of migrateKeys) {
        if (drained(key)) continue
        // 下单当天（D1 / D6）A 组会多出「今日已下单」，预计库存本来就该涨，不算迁移跳变
        if (['D1', 'D6'].includes(`D${dayNo}`) && A_KEYS.includes(key)) continue
        const drift = driftOf(key)
        assert(Math.abs(drift) < 8, `D${dayNo}：${key} 预计库存跳了 ${drift} 公斤（迁移不该改变它）`)
      }
      if (dayNo === 2) {
        assert(Math.abs(driftOf('B2') + actors.B2.orderKg) < 8, 'D2：B2 应按整单作废回落 orderKg')
        assert(Math.abs(driftOf('B3') + actors.B3.kgPerVat) < 8, 'D2：B3 应比整单少 1 缸')
        assert(Math.abs(driftOf('B4') - actors.B4.kgPerVat) < 8, 'D2：B4 应比整单多 1 缸')
      }
    }
    history.push({ dayNo, day, rows })
  }

  for (const key of A_KEYS) {
    const row = history.at(-1)?.rows.get(actors[key].key)
    if (!row) continue
    console.log(
      `  D10 ${key}：${actors[key].product}/${actors[key].color} 在仓 ${Math.round(row.warehouseKg)} ` +
        `在途 ${Math.round(row.inTransitKg)} 预计 ${Math.round(row.projectedStock)}`,
    )
  }
  if (failures) {
    console.error(`\n✗ 自检未通过（${failures} 项）`)
    process.exitCode = 1
  } else {
    console.log('\n✓ 自检全部通过')
  }
}

/** 读某天的排期文件，还原成 [{ key, kg }]；key 是演员键名（A1…B6），背景排期保留 skuId */
function scheduleEvents(outDir, dayNo, actorBySkuId) {
  const file = join(outDir, `day-${String(dayNo).padStart(2, '0')}`, OUTPUT_NAME['生产排单'])
  if (!existsSync(file)) return []
  const { header, rows } = readGrid(file)
  const at = {
    product: header.indexOf('品名'),
    color: header.indexOf('天鸿颜色'),
    kg: header.indexOf('实际胚布用量'),
  }
  return rows.map((row) => {
    const skuId = keyOf(row[at.product], row[at.color])
    return { key: actorBySkuId.get(skuId) ?? skuId, kg: Number(row[at.kg]) || 0 }
  })
}

function outboundKgOf(dir, day, rateOf) {
  const file = join(dir, OUTPUT_NAME['出入库明细'])
  if (!existsSync(file)) return new Map()
  const { header, rows } = readGrid(file)
  const at = {
    day: header.indexOf('做账日期'),
    product: header.indexOf('品名'),
    color: header.indexOf('颜色'),
    unit: header.indexOf('单位'),
    qty: header.indexOf('出库数量'),
  }
  const out = new Map()
  for (const row of rows) {
    if (dayOfSerial(row[at.day]) !== day) continue
    const qty = Number(row[at.qty]) || 0
    if (qty <= 0) continue
    const product = String(row[at.product] ?? '').trim()
    const unit = String(row[at.unit] ?? '').trim()
    const key = keyOf(product, row[at.color])
    out.set(key, (out.get(key) ?? 0) + toKilogram(qty, unit, product, rateOf))
  }
  return out
}

async function runCleaningSource(dir, dictionary, ledger) {
  const readRecords = async (source, fields, handle) => {
    if (source.label === '产品资料') {
      for (const row of dictionary.productMaster) handle(pick(row, fields))
      return { sheetName: '产品资料' }
    }
    if (source.label === '出码率') {
      for (const row of dictionary.rates) handle(pick(row, fields))
      return { sheetName: '出码率' }
    }
    const fileName = OUTPUT_NAME[source.label]
    if (!fileName) return { sheetName: source.label }
    const file = join(dir, fileName)
    if (!existsSync(file)) return { sheetName: source.label }
    const { header, rows } = readGrid(file)
    const at = new Map(header.map((name, column) => [name, column]))
    for (const row of rows) {
      const record = {}
      for (const name of fields) {
        const column = at.get(name)
        record[name] = column === undefined ? '' : row[column]
      }
      handle(record)
    }
    return { sheetName: source.label }
  }
  return runCleaning({ readRecords, ledger })
}

function pick(row, fields) {
  const out = {}
  for (const name of fields) out[name] = row?.[name] ?? ''
  return out
}

function itemsFromTotalTable(table) {
  const at = (name) => table.columns.indexOf(name)
  const col = {
    skuId: at('唯一标识'),
    product: at('品名'),
    color: at('颜色'),
    category: at('色彩'),
    kgFactor: at('公斤系数'),
    producing: at('生产中'),
    warehouseStock: at('在仓库存'),
    backorder: at('欠货'),
    weeklySales: at('周销量'),
  }
  return table.rows.map((cells, index) => {
    const kgFactor = Number(cells[col.kgFactor])
    return {
      id: index + 1,
      skuId: String(cells[col.skuId] ?? '').trim(),
      product: String(cells[col.product] ?? '').trim(),
      color: String(cells[col.color] ?? '').trim(),
      category: String(cells[col.category] ?? '').trim(),
      kgFactor: Number.isFinite(kgFactor) && kgFactor > 0 ? kgFactor : null,
      producing: Number(cells[col.producing]) || 0,
      warehouseStock: Number(cells[col.warehouseStock]) || 0,
      backorder: Number(cells[col.backorder]) || 0,
      weeklySales: Number(cells[col.weeklySales]) || 0,
      planned: null,
    }
  })
}

function salesIndex(table, dataDate) {
  const at = (name) => table.columns.indexOf(name)
  const keyColumn = at('唯一标识')
  const monthColumns = table.columns
    .map((name, index) => ({ name, index }))
    .filter((entry) => /^\d{4}-\d{2}月销量$/.test(entry.name))
    .sort((left, right) => left.name.localeCompare(right.name))
  const monthKeys = monthColumns.map((entry) => entry.name.slice(0, 7))
  const baseIndex = resolveBaseMonthIndex(monthKeys, dataDate)
  const index = new Map()
  for (const cells of table.rows) {
    const skuId = String(cells[keyColumn] ?? '').trim()
    if (!skuId) continue
    const cumulativeCount = Number(cells[at('累积条数')]) || 0
    const activeMonths = Number(cells[at('动销月份')]) || 0
    index.set(skuId, {
      activeMonths,
      activeCustomers: Number(cells[at('累计客户')]) || 0,
      monthlyAvgCount: activeMonths ? Math.round((cumulativeCount / activeMonths) * 100) / 100 : 0,
      monthSales: monthColumns.map((entry) => Number(cells[entry.index]) || 0),
      baseIndex,
    })
  }
  return index
}

/* ---------------------------------------------------------------- */
/* 六、输出                                                          */
/* ---------------------------------------------------------------- */

function printActors(actors) {
  console.log('\n12 个演员 SKU（D1 该采纳的量 = 需安排）：')
  for (const key of [...A_KEYS, ...B_ROLES.map((role) => role.key)]) {
    const actor = actors[key]
    const role = B_ROLES.find((item) => item.key === key)
    const action =
      key === 'B1'
        ? `不下单（外部在产 ${actor.externalKg}）`
        : `采纳 ${actor.orderKg} 公斤（${actor.vatCount} 缸 × ${actor.kgPerVat}）`
    console.log(
      `  ${key.padEnd(3)} ${String(role?.label ?? '正常链路').padEnd(8)} ${actor.product} / ${actor.color}｜` +
        `${actor.modeName}｜日销 ${actor.dailySales}｜正常库存 ${actor.normalStock}｜${action}`,
    )
  }
}

function writeReadme(outDir, actors) {
  const lines = []
  lines.push('# 滚动导入 · 真实 11 月（10 天）')
  lines.push('')
  lines.push('> 真实 12 个月销售 + 反推结存 + 剧本排期。数据日 2026-11-23 → 2026-12-02（业务日 11-24 → 12-03）。')
  lines.push('> 产品资料与出码率走系统字典，文件夹里只有明细 / 结存 / 排期三张表；导入时产品资料选「系统缓存」。')
  lines.push('')
  lines.push('## 演员 SKU')
  lines.push('')
  lines.push('| 角色 | 品名 | 颜色 | 模式 | 日销 | 正常库存 | D1 该采纳 |')
  lines.push('| --- | --- | --- | --- | ---: | ---: | ---: |')
  for (const key of [...A_KEYS, ...B_ROLES.map((role) => role.key)]) {
    const actor = actors[key]
    const role = B_ROLES.find((item) => item.key === key)
    lines.push(
      `| ${key} ${role?.label ?? '正常链路'} | ${actor.product} | ${actor.color} | ${actor.modeName} | ` +
        `${actor.dailySales} | ${actor.normalStock} | ${key === 'B1' ? '不下单' : `${actor.orderKg} 公斤`} |`,
    )
  }
  lines.push('')
  lines.push('## 每天怎么做')
  lines.push('')
  lines.push('| 天 | 数据日 | 业务日 | 导入文件夹 | 当天要做的操作 | 预期 |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  const ops = {
    1: '导入 day-01；在采购下单页采纳 A1~A6 与 B2~B6（B1 不下单）',
    2: '导入 day-02；打开「数据变动」看排期变化',
    3: '导入 day-03；看 B1 回仓',
    4: '导入 day-04；看 A 组前 3 色回仓',
    5: '导入 day-05；看 A 组后 3 色回仓',
    6: '导入 day-06；A 组又跌破红线 → 按建议再下一轮',
    7: '导入 day-07；第二轮进排期',
    8: '导入 day-08；第二轮前 3 色回仓',
    9: '导入 day-09；第二轮后 3 色回仓',
    10: '导入 day-10；全部停留在生产中',
  }
  const expect = {
    1: `A1~A6 红灯、需安排 = n 缸；B1 需安排 0（外部在产 ${actors.B1.externalKg}）；B6 在仓已扣掉老批 ${actors.B6.oldKg}`,
    2: 'B2 整单作废；B3 少排 1 缸、B4 多排 1 缸、B5 拆 3 行、B6 老批进仓 + 新批在生产',
    3: 'B1 那批进仓，预计库存不跳；B5 少 1 行',
    4: 'A1~A3 进仓，预计库存不跳',
    5: 'A4~A6 进仓，B5 全部回仓',
    6: 'A 组再次红灯（客户提货），需安排 > 0',
    7: '第二轮进排期，在途不重复计算',
    8: '第二轮前 3 色进仓',
    9: '第二轮后 3 色进仓',
    10: '全部停留在生产中，作为结尾',
  }
  PLAN_DAYS.forEach((day, index) => {
    const dayNo = index + 1
    lines.push(
      `| D${dayNo} | ${day} | ${addDays(day, 1)} | day-${String(dayNo).padStart(2, '0')} | ${ops[dayNo]} | ${expect[dayNo]} |`,
    )
  })
  lines.push('')
  lines.push('## 场景说明')
  lines.push('')
  for (const role of B_ROLES) {
    lines.push(
      `- **${role.key} ${role.label}**（${actors[role.key].product} / ${actors[role.key].color}）：${role.note}`,
    )
  }
  lines.push('')
  lines.push('## 说明')
  lines.push('')
  lines.push('- D1 的明细约 65 万行（xlsx 约 45 MB），导入一次 30~60 秒；其余 9 天各 1,500~2,200 行。')
  lines.push('- 明细只保留系统读取的 6 列（品名 / 颜色 / 单位 / 出库数量 / 做账日期 / 客户）；真实导出里的月份、制单时间、来源单据、入库列清洗都不读，去掉只为控制体积。')
  lines.push('- 每天另带一行 40 公斤的背景排期（非演员 SKU），把排期的「下单日期」顶到当天，保证数据日正确。')
  lines.push('- 全程不需要调试模式：D1 是第一次导入，D2~D10 数据日单调递增。')
  lines.push('- 想反复跑同一套剧本：清空本机数据 → 「清理存储 → 调试模式」打开，再把数据日退回去。')
  lines.push('')
  writeFileSync(join(outDir, 'README.md'), lines.join('\n'))
}

await main()
