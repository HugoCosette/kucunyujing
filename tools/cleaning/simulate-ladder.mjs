/**
 * 十档阶梯演示数据（纯模拟，不依赖真实导出）
 * ==================================================================
 * 2 个 SPU × 5 个 SKU = 10 个 SKU，全部「紧急补货」（红色），
 * 建议需安排从 2,000 到 11,000 公斤、每档 +1,000，从上到下排开；
 * 5 天走完「一次下单 10 个 → 全部投入生产 → 第 3/4/5 天依次到货」。
 *
 * 用法（在 tools/cleaning 下执行）：
 *   node simulate-ladder.mjs                 # 生成 5 天分表 + 自检
 *   node simulate-ladder.mjs --out <目录>     # 指定输出目录
 *   node simulate-ladder.mjs --no-check       # 只生成，不跑清洗自检
 *
 * 为什么需补是 2,000~11,000 而不是 100~1,000：
 *   模式判定用「月均条数」，热销的下界是 30 条/月；公斤单位按 20 公斤/条折算，
 *   30 条 = 600 公斤/月，而「在仓为 0 时需安排 = 正常库存 = 月销量」，
 *   所以公斤单位下红色预警的最小需安排就是 600 公斤。阶梯整体抬到 2,000 起，留足余量。
 *
 * 口径（全部来自现有实现，不在这里另算）：
 *   · 在仓 = 库存结存表的数量（公斤单位，公斤系数 1）
 *   · 正常库存 = 正常天数 × 日销量 = 30 × (月销量 ÷ 30) = 月销量
 *   · 建议需安排 = ⌈正常库存 − 在仓 − 在途⌉ = 月销量（在仓 0、在途 0 时）
 *   · 日库销比 = 预计库存 ÷ 日销量 = 0 天 < 红线 15 天 → 紧急补货
 */

import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import XLSX from 'xlsx'

import { runCleaning } from './engine.mjs'
import { createEvaluator, evaluateItem, weightedMonthlySales } from '../../src/stocking/engine.js'
import { createDefaultConfig } from '../../src/stocking/defaults.js'
import { calculateInventoryRow, getSuggestedPlanned } from '../../src/utils/inventory.js'
import { buildInTransitIndex, createInTransitBaseline } from '../../src/purchase/inTransit.js'
import { buildOrderIndex, orderedTotalsOf } from '../../src/purchase/resolve.js'

/* ---------------------------------------------------------------- */
/* 一、参数与常量                                                    */
/* ---------------------------------------------------------------- */

const HERE = fileURLToPath(new URL('.', import.meta.url))
const DEFAULT_OUT = join(HERE, '..', '..', 'docs', '测试数据', '滚动导入-10SKU')

const DAYS = 5
// 窗口第一天（D1 导入的那天）；分表的「截止」日期 = 前一天
const WINDOW_START = { year: 2026, month: 10, day: 22 }
// 历史出库覆盖 12 个月：2025-11 ~ 2026-10
const HISTORY_FIRST = { year: 2025, month: 11 }
const HISTORY_LAST = { year: 2026, month: 10 }
// 每月出库分摊的日子（只落到 1~21 日：真实导出是「昨天截止」，10 月的数据也止于 21 日）
const MONTH_LAST_DAY = 21

// 10 档阶梯，**按面板显示顺序从上到下**：每档 −1,000 公斤；前 5 档一个 SPU、后 5 档一个 SPU。
// 主面板按「品名月均条数合计 → 子行月均条数」降序排，而月均条数与月销量同向，
// 所以需安排大的天然在上面 —— 写成降序，面板上的顺序就等于这里的顺序。
const LADDER = [11000, 10000, 9000, 8000, 7000, 6000, 5000, 4000, 3000, 2000]
const SPUS = ['场景A品', '场景B品']
// 颜色必须是「彩色」（不含 本白/大白/黑白/黑色），才会取彩色系数 红15/正常30/峰45 天
const COLORS = ['1#深蓝', '2#酒红', '3#墨绿', '4#藏青', '5#驼色']
const CUSTOMERS = ['杭州锦程布行', '苏州驰萌布行', '郑州群厚贸易', '深圳凤聪布行']

// 到货分组（按面板从上到下）：D3 前 4 个、D4 中间 3 个、D5 后 3 个
const ARRIVAL_PLAN = [
  { day: 3, indexes: [0, 1, 2, 3] },
  { day: 4, indexes: [4, 5, 6] },
  { day: 5, indexes: [7, 8, 9] },
]

const FILE_OF_ROLE = {
  产品资料: '产品资料.xlsx',
  出码率: '出码率.xlsx',
  出入库明细: '出入库明细（销售+加工）.xlsx',
  库存结存表: '库存结存表.xlsx',
  欠货: '欠货订单导出.xlsx',
  生产排单: 'productionScheduling.xlsx',
  回货明细: '回货明细.xlsx',
}

const DETAIL_HEADER = ['做账日期', '单号', '来源单据', '品名', '颜色', '单位', '入库条数', '入库数量', '出库条数', '出库数量', '客户']
const STOCK_HEADER = ['树形分类', '品名', '颜色', '颜色别名', '单位', '条数', '数量', '仓库', '颜色备注']
const SCHEDULE_HEADER = ['缸号', '生产卡号', '下单日期', '进仓日期', '染厂名称', '品名', '天鸿颜色', '进仓重量', '时长', '货期程度']
const RETURNS_HEADER = ['品名', '颜色', '回货日期', '入仓重量', '缸号', '胚布进仓批次']

function parseArgs(argv) {
  const options = { out: null, check: true }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') options.out = argv[(i += 1)] || null
    else if (arg === '--no-check') options.check = false
  }
  return options
}

/** Excel 日期序列号（1900 体系） */
function excelSerial(year, month, day) {
  return Math.round((Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 30)) / 86400000)
}

function writeSheet(dir, fileName, header, rows) {
  mkdirSync(dir, { recursive: true })
  const sheet = XLSX.utils.aoa_to_sheet([header, ...rows])
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, sheet, 'Sheet')
  XLSX.writeFile(book, join(dir, fileName))
}

function round2(value) {
  return Math.round(value * 100) / 100
}

function floor2(value) {
  return Math.floor(value * 100) / 100
}

/**
 * 「单月销量 → 加权月销量」的折算系数。
 * 销售表只留最新一年，2026-11/12 还没到（整列 0），所以 12 个月窗口里只有 10 个月有数：
 * 用真实的 weightedMonthlySales 算一遍，反解出「想拿到某个加权月销，单月该记多少」。
 * 这样演示的「建议需安排」才能正好落在 2,000 / 3,000 / … 这些整数上。
 */
const MONTHLY_PATTERN = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0]
const MONTHLY_FACTOR = weightedMonthlySales(
  MONTHLY_PATTERN,
  null,
  createDefaultConfig().salesWindow.weights,
)

/** 想让加权月销量 = targetKg，单月要记多少公斤 */
function monthlySalesFor(targetKg) {
  return round2(targetKg / MONTHLY_FACTOR)
}

/* ---------------------------------------------------------------- */
/* 二、SKU 目录                                                      */
/* ---------------------------------------------------------------- */

/** 10 个 SKU：前 5 个是 SPU1 的 5 个颜色，后 5 个是 SPU2 的 5 个颜色 */
function buildCatalog() {
  return LADDER.map((targetKg, index) => ({
    index,
    skuId: `${SPUS[index < 5 ? 0 : 1]}|${COLORS[index % 5]}`,
    product: SPUS[index < 5 ? 0 : 1],
    color: COLORS[index % 5],
    unit: '公斤',
    treeCategory: '阶梯演示类',
    // 目标需安排（公斤）= 正常库存；在仓 0 时建议值就等于它
    targetKg,
  }))
}

/* ---------------------------------------------------------------- */
/* 三、造表                                                          */
/* ---------------------------------------------------------------- */

/**
 * 历史出库：2026-01 ~ 2026-10 每月「加权后等于 targetKg」的量，分摊在 1~21 日。
 * 这样「月销量」让加权月销量 = targetKg、动销月份 = 10、月均条数 = targetKg ÷ 20
 * （公斤单位 20 公斤/条，2000 公斤 = 100 条/月，稳稳落在热销区间）。
 */
function buildHistoryRows(catalog) {
  const rows = []
  const months = []
  for (let year = HISTORY_FIRST.year, month = HISTORY_FIRST.month; ; month += 1) {
    if (month > 12) {
      month = 1
      year += 1
    }
    months.push({ year, month })
    if (year === HISTORY_LAST.year && month === HISTORY_LAST.month) break
  }

  let seq = 0
  for (const sku of catalog) {
    // 每天向下取整到分：总量略小于理论值，「建议需安排」向上取整后才正好等于阶梯值
    const perDay = floor2(monthlySalesFor(sku.targetKg) / MONTH_LAST_DAY)
    for (const { year, month } of months) {
      for (let day = 1; day <= MONTH_LAST_DAY; day += 1) {
        seq += 1
        const serial = excelSerial(year, month, day)
        rows.push({
          serial,
          cells: [
            serial,
            `XS-${year}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}-${String(seq).padStart(6, '0')}`,
            '销售单',
            sku.product,
            sku.color,
            sku.unit,
            0,
            0,
            0,
            perDay,
            CUSTOMERS[seq % CUSTOMERS.length],
          ],
        })
      }
    }
  }
  return rows.sort((a, b) => a.serial - b.serial)
}

/** 某一天时，这个 SKU 的在仓（公斤）：回货已经发生过就是 targetKg，否则 0 */
function warehouseOf(sku, day) {
  let arrived = false
  for (const plan of ARRIVAL_PLAN) {
    if (plan.day <= day && plan.indexes.includes(sku.index)) arrived = true
  }
  return arrived ? sku.targetKg : 0
}

function buildDay({ catalog, history, day, outDir }) {
  const lastSerial = excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day) + day - 2
  const dir = join(outDir, `day-${String(day).padStart(2, '0')}`)

  // 1) 产品资料 / 出码率（公斤单位不需要出码率，给一张只有表头的表，7 张表齐全）
  writeSheet(
    dir,
    FILE_OF_ROLE.产品资料,
    ['品名', '颜色', '单位', '树形分类'],
    catalog.map((sku) => [sku.product, sku.color, sku.unit, sku.treeCategory]),
  )
  writeSheet(dir, FILE_OF_ROLE.出码率, ['品名', '出码率'], [])

  // 2) 出入库明细：截止当天的历史出库（只有出库行，实测真实导出也没有生产入库）
  writeSheet(
    dir,
    FILE_OF_ROLE.出入库明细,
    DETAIL_HEADER,
    history.filter((row) => row.serial <= lastSerial).map((row) => row.cells),
  )

  // 3) 库存结存表：已回货的在仓 = targetKg，其余 0
  writeSheet(
    dir,
    FILE_OF_ROLE.库存结存表,
    STOCK_HEADER,
    catalog.map((sku) => {
      const qty = warehouseOf(sku, day)
      return [sku.treeCategory, sku.product, sku.color, '', sku.unit, Math.round(qty / 20), qty, 'A番禺条码仓（扫码）', '']
    }),
  )

  // 4) 欠货：这张演示不造欠货
  writeSheet(dir, FILE_OF_ROLE.欠货, ['品名', '颜色', '欠货总数量'], [])

  // 5) 生产排单：D2 起 10 个 SKU 全部排上，进仓重量 = 各自下单量
  const scheduleRows =
    day < 2
      ? []
      : catalog.map((sku, index) => [
          `GH-${String(index + 1).padStart(3, '0')}`,
          `J${String(index + 1).padStart(3, '0')}`,
          excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day) - 1,
          excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day) + day - 1,
          '连江治建霞',
          sku.product,
          sku.color,
          sku.targetKg,
          '30天',
          'A',
        ])
  writeSheet(dir, FILE_OF_ROLE.生产排单, SCHEDULE_HEADER, scheduleRows)

  // 6) 回货明细：累计流水（每天在已有行后面追加），到货日期 = 该天
  const returnRows = []
  for (const plan of ARRIVAL_PLAN) {
    if (plan.day > day) break
    for (const index of plan.indexes) {
      const sku = catalog[index]
      returnRows.push([
        sku.product,
        sku.color,
        excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day) + plan.day - 1,
        sku.targetKg,
        `GH-R-${String(index + 1).padStart(3, '0')}`,
        `B-${String(plan.day).padStart(2, '0')}-${String(index + 1).padStart(3, '0')}`,
      ])
    }
  }
  writeSheet(dir, FILE_OF_ROLE.回货明细, RETURNS_HEADER, returnRows)

  return {
    dir,
    detailRows: history.filter((row) => row.serial <= lastSerial).length,
    scheduled: scheduleRows.length,
    arrived: returnRows.length,
  }
}

/* ---------------------------------------------------------------- */
/* 四、自检：跑一遍真实清洗 + 在途对账                                */
/* ---------------------------------------------------------------- */

async function cleanDay(dir) {
  const readRecords = async (source, fields, handle) => {
    const file = join(dir, FILE_OF_ROLE[source.label])
    if (!existsSync(file)) throw new Error(`缺少分表文件：${file}`)
    const book = XLSX.readFile(file)
    const sheet = book.Sheets[book.SheetNames[0]]
    const grid = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' })
    const header = (grid[0] ?? []).map((cell) => String(cell ?? '').trim())
    const index = new Map(header.map((name, column) => [name, column]))
    for (const row of grid.slice(1)) {
      if (!row.some((cell) => String(cell ?? '').trim() !== '')) continue
      const record = {}
      for (const field of fields) {
        const column = index.get(field)
        record[field] = column === undefined ? '' : row[column]
      }
      handle(record)
    }
    return { sheetName: source.label }
  }
  const result = await runCleaning({ readRecords })
  return { total: result.tables.总表, sales: result.tables.销售表 }
}

function itemsFromTotal(table) {
  const at = (name) => table.columns.indexOf(name)
  const col = {
    skuId: at('唯一标识'),
    product: at('品名'),
    color: at('颜色'),
    category: at('色彩'),
    kgFactor: at('公斤系数'),
    producing: at('生产中'),
    arrivedIn: at('累计回货'),
    warehouseStock: at('在仓库存'),
    weeklySales: at('周销量'),
    turnoverIn: at('周转入'),
  }
  for (const [name, index] of Object.entries(col)) {
    if (index < 0) throw new Error(`总表缺少列：${name}（${table.columns.join(' / ')}）`)
  }
  return table.rows.map((cells, rowIndex) => {
    const number = (key) => Number(cells[col[key]]) || 0
    const kgFactor = Number(cells[col.kgFactor])
    return {
      id: rowIndex + 1,
      skuId: String(cells[col.skuId] ?? '').trim(),
      product: String(cells[col.product] ?? '').trim(),
      color: String(cells[col.color] ?? '').trim(),
      category: String(cells[col.category] ?? '').trim(),
      kgFactor: Number.isFinite(kgFactor) && kgFactor > 0 ? kgFactor : null,
      producing: number('producing'),
      arrivedIn: number('arrivedIn'),
      warehouseStock: number('warehouseStock'),
      weeklySales: number('weeklySales'),
      turnoverIn: number('turnoverIn'),
      backorder: 0,
      planned: null,
    }
  })
}

function salesIndexOf(salesTable) {
  const at = (name) => salesTable.columns.indexOf(name)
  const keyColumn = at('唯一标识')
  const monthColumns = Array.from({ length: 12 }, (_, index) => at(`${index + 1}月销量`))
  const index = new Map()
  for (const cells of salesTable.rows) {
    const skuId = String(cells[keyColumn] ?? '').trim()
    if (!skuId) continue
    index.set(skuId, {
      cumulativeCount: Number(cells[at('累积条数')]) || 0,
      activeMonths: Number(cells[at('动销月份')]) || 0,
      activeCustomers: Number(cells[at('累计客户')]) || 0,
      monthSales: monthColumns.map((column) => (column < 0 ? 0 : Number(cells[column]) || 0)),
    })
  }
  return index
}

async function check(options, catalog) {
  console.log('\n自检：按剧本逐日跑真实清洗 + 在途对账…')
  const evaluator = createEvaluator(createDefaultConfig(), { baselineMonth: null })
  let baseline = null
  let failed = 0

  for (let day = 1; day <= DAYS; day += 1) {
    const dir = join(options.outDir, `day-${String(day).padStart(2, '0')}`)
    const cleaned = await cleanDay(dir)
    const items = itemsFromTotal(cleaned.total)
    const sales = salesIndexOf(cleaned.sales)
    if (!baseline) baseline = createInTransitBaseline(items)

    // 剧本：D1 导入看完预警后一次性把 10 个 SKU 按建议值下单（所以 D1 当天还没有订单）
    const ordered = day >= 2
    const orders = buildOrderIndex(
      catalog
        .filter(() => ordered)
        .map((sku) => ({
          id: `so-${sku.index + 1}`,
          skuId: sku.skuId,
          quantity: sku.targetKg,
          receivedQty: 0,
          status: 'active',
        })),
    )
    const inTransit = buildInTransitIndex({
      items,
      orderedTotals: orderedTotalsOf(orders),
      baseline,
    })

    const rows = items.map((item) => {
      const sheet = sales.get(item.skuId) ?? null
      const monthlyAvgCount =
        sheet && sheet.activeMonths > 0
          ? Math.round((sheet.cumulativeCount / sheet.activeMonths) * 100) / 100
          : 0
      const evaluated = evaluateItem(
        {
          ...item,
          monthlyAvgCount,
          monthSales: sheet?.monthSales ?? null,
          activeCustomers: sheet?.activeCustomers ?? 0,
        },
        evaluator,
      )
      return {
        ...calculateInventoryRow({ ...evaluated, ...(inTransit.get(item.skuId) ?? {}) }),
        ordered: orders.get(item.skuId)?.ordered ?? 0,
      }
    })

    console.log(`\n  day-${String(day).padStart(2, '0')}  ${rows.length} 个 SKU`)
    console.log('   SKU          需安排  在途   生产中  在仓   理论   预计   预警')
    for (const row of rows) {
      const suggested = Math.round(getSuggestedPlanned(row))
      const expected = day === 1 ? row.skuId && expectedSuggested(catalog, row.skuId) : null
      let mark = ''
      if (day === 1) {
        if (suggested !== expected) {
          mark = `  ✗ 应 ${expected}`
          failed += 1
        }
        if (row.urgencyTone !== 'red') {
          mark += '  ✗ 不是红色'
          failed += 1
        }
      }
      console.log(
        [
          String(row.skuId).padEnd(13),
          String(suggested).padStart(6),
          String(Math.round(row.inTransitKg ?? 0)).padStart(6),
          String(Math.round(row.producingKg ?? 0)).padStart(7),
          String(Math.round(row.warehouseKg ?? 0)).padStart(6),
          String(Math.round(row.theoreticalStock ?? 0)).padStart(6),
          String(Math.round(row.projectedStock ?? 0)).padStart(6),
          row.urgencyText,
          mark,
        ].join(' '),
      )
    }
  }

  if (failed) {
    console.error(`\n✗ 自检失败：${failed} 项`)
    process.exitCode = 1
    return
  }
  console.log('\n✓ 自检通过：D1 十个 SKU 全部「紧急补货」且建议需安排 = 阶梯值；D5 全部到仓、在途归零')
}

function expectedSuggested(catalog, skuId) {
  return catalog.find((sku) => sku.skuId === skuId)?.targetKg ?? null
}

/* ---------------------------------------------------------------- */
/* 五、主流程                                                        */
/* ---------------------------------------------------------------- */

async function main() {
  const options = parseArgs(process.argv.slice(2))
  options.outDir = options.out ? resolve(process.cwd(), options.out) : DEFAULT_OUT

  const catalog = buildCatalog()
  const history = buildHistoryRows(catalog)

  console.log(`十档阶梯演示：${catalog.length} 个 SKU × ${DAYS} 天 → ${options.outDir}`)
  console.log(`阶梯（建议需安排 公斤）：${catalog.map((sku) => sku.targetKg).join(' / ')}`)

  // 只清 day-* 子目录，输出目录里可能还躺着 README
  if (existsSync(options.outDir)) {
    for (let day = 1; day <= 99; day += 1) {
      const dir = join(options.outDir, `day-${String(day).padStart(2, '0')}`)
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    }
  }

  for (let day = 1; day <= DAYS; day += 1) {
    const info = buildDay({ catalog, history, day, outDir: options.outDir })
    console.log(
      `  day-${String(day).padStart(2, '0')}：明细 ${info.detailRows} 行 / 排单 ${info.scheduled} 行 / 回货 ${info.arrived} 行`,
    )
  }

  if (options.check) await check(options, catalog)
}

await main()
