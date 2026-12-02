/**
 * 五日滚动演示数据（16 个纯模拟 SKU）
 * ==================================================================
 * 每组日文件只包含 16 个模拟 SKU，用来演「下单 → 进排期 → 进仓 / 作废」这条链路；
 * 不读取或合并 `tools/cleaning/data/` 中的真实分表：
 *
 *   阶梯 L1~L10：两个 SPU × 5 色，需安排就是建议值，全部是 240 的整数倍 →
 *                下单面板自动带出的分订单正好等于需安排，直接确认即可
 *   欠货 C1：公斤单位，欠货 600 KG → 只展示，建议 = 正常
 *   欠货 C2：码单位（出码率 20），欠货 6000 Y = 300 公斤 → 只展示，建议 = 正常
 *   外单 C3：排期里常驻 3,120 公斤，本系统从未下单 → 在途 3,120、建议 0
 *   作废：D1 下单 2,400，D2 排期里不出现 → 昨日已下单 2,400 全部作废
 *   少排：D1 下单 2,400，D2 排期只有 2,160 → 进排期 2,160、作废 240
 *   多排：D1 下单 2,400，D2 排期有 2,640 → 进排期 2,400、多出的 240 记「外部」
 *
 * 演示 SKU 要排在主面板最上面：阶梯用「码」单位 + 出码率 50，
 * 两个阶梯 SPU 的月均条数高于欠货 / 外单 / 作废场景，便于打开后直接看到主流程。
 *
 * 用法（在 tools/cleaning 下执行）：
 *   node simulate-ladder.mjs            # 生成 5 天 + 自检
 *   node simulate-ladder.mjs --no-check # 只生成
 *   node simulate-ladder.mjs --out <目录>
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import XLSX from 'xlsx'

import { runCleaning } from './engine.mjs'
import { createEvaluator, evaluateItem, weightedMonthlySales } from '../../src/stocking/engine.js'
import { createDefaultConfig } from '../../src/stocking/defaults.js'
import { calculateInventoryRow, getSuggestedPlanned } from '../../src/utils/inventory.js'
import { buildInTransitIndex } from '../../src/purchase/inTransit.js'
import { buildOrderIndex, pendingOrderTotalsOf } from '../../src/purchase/resolve.js'
import { applyAutoVoid, planVoidOrders } from '../../src/purchase/autoVoid.js'
import { buildImportDiff, captureImportBaseline } from '../../src/data/importDiff.js'
import { planOrderQuantity } from '../../src/purchase/vat.js'
import { dayRangeOf } from '../../src/utils/dayRange.js'

/* ---------------------------------------------------------------- */
/* 一、参数与常量                                                    */
/* ---------------------------------------------------------------- */

const HERE = fileURLToPath(new URL('.', import.meta.url))
const DEFAULT_OUT = join(HERE, '..', '..', 'docs', '测试数据', '滚动导入演示2.0')

const DAYS = 5
// 窗口第一天 = 业务日（数据截止日 + 1）；分表的「截止」日期 = 前一天。
const WINDOW_START = { year: 2026, month: 10, day: 22 }
// 演示 SKU 的历史出库：2025-11 ~ 2026-10（12 个自然月，动销月份 = 12）
const HISTORY_FIRST = { year: 2025, month: 11 }
const HISTORY_LAST = { year: 2026, month: 10 }
const MONTH_LAST_DAY = 21
const CUSTOMERS = ['杭州锦程布行', '苏州驰萌布行', '郑州群厚贸易', '深圳凤聪布行']

const FILE_OF_ROLE = {
  产品资料: '产品资料.xlsx',
  出码率: '出码率.xlsx',
  出入库明细: '出入库明细（销售+加工）.xlsx',
  库存结存表: '库存结存表.xlsx',
  欠货: '欠货订单导出.xlsx',
  生产排单: '生产排期.xlsx',
}

const TABLE_HEADERS = {
  产品资料: [
    '品名',
    '颜色',
    '颜色别名',
    '颜色备注',
    '颜色状态',
    '别名',
    '树形分类',
    '单位',
    '创建时间',
    '量化',
    '量化单位',
    '默认入库方式',
    '多颜色',
    '状态',
  ],
  出码率: ['品名', '树形分类', '出码率', '单位'],
  出入库明细: [
    '做账日期',
    '单号',
    '来源单据',
    '品名',
    '颜色',
    '单位',
    '入库条数',
    '入库数量',
    '出库条数',
    '出库数量',
    '客户',
  ],
  库存结存表: ['树形分类', '品名', '颜色', '颜色别名', '单位', '条数', '数量', '仓库', '颜色备注'],
  欠货: [
    '序号',
    '档口',
    '销售员',
    '产品名',
    '颜色',
    '欠货数量',
    '欠货总数量',
    '订单备注',
    '是否异常',
    '录入日期',
    '预计到货日期',
    '欠货时长',
    '生产排单',
    '缸号',
    '生产卡号',
    '排单数量',
    '进度',
    '进度时间',
    '回货日期',
    '到仓库时间',
    '排单跟单人',
    '生产状态',
    '跟单人',
    '跟进备注',
    '是否催单',
    '催单备注',
  ],
  生产排单: [
    '货期程度',
    '染厂名称',
    '进仓日期',
    '缸号',
    '生产卡号',
    '品名',
    '天鸿颜色',
    '跟单人',
    '实际胚布用量',
    '胚布进仓批次',
    '排单备注',
    '状态',
    '回货日期',
    '下单日期',
    '进仓重量',
  ],
}

// 10 档阶梯：码单位 + 出码率 50（公斤系数正好 0.02，在仓换算不产生小数漂移），
// 每档 −240 公斤（= 1 缸）。两个阶梯 SPU 在这组模拟 SKU 里排在最前面。
const RATE_LADDER = 50
const LADDER = [3600, 3360, 3120, 2880, 2640, 3360, 3120, 2880, 2640, 2400]
const SPUS = ['场景A品', '场景B品']
const COLORS = ['1#深蓝', '2#酒红', '3#墨绿', '4#藏青', '5#驼色']
// 到货分组（按面板从上到下）：D3 前 4 个、D4 中间 3 个、D5 后 3 个
const ARRIVAL_PLAN = [
  { day: 3, indexes: [0, 1, 2, 3] },
  { day: 4, indexes: [4, 5, 6] },
  { day: 5, indexes: [7, 8, 9] },
]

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

function dateText(year, month, day) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function dateTextFromSerial(serial) {
  return new Date(Date.UTC(1899, 11, 30) + serial * 86400000).toISOString().slice(0, 10)
}

function floor2(value) {
  return Math.floor(value * 100) / 100
}

/**
 * 「单月销量 → 加权月销量」的折算系数。
 * 销售表的按月列只留最新一年（2026），2025-11/12 落不进这 12 列，
 * 所以用真实的 weightedMonthlySales 反解：想让加权月销量 = 目标公斤，单月要记多少。
 */
const MONTHLY_PATTERN = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0]
const MONTHLY_FACTOR = weightedMonthlySales(
  MONTHLY_PATTERN,
  null,
  createDefaultConfig().salesWindow.weights,
)

function monthlySalesFor(targetKg) {
  // 向下取整：保证「加权月销量」略小于目标，建议值向上取整后才正好等于目标
  return floor2(targetKg / MONTHLY_FACTOR)
}

/* ---------------------------------------------------------------- */
/* 二、演示 SKU 目录                                                 */
/* ---------------------------------------------------------------- */

/**
 * 16 个演示 SKU：
 *   ladder 10 个（两个 SPU × 5 色），码单位、出码率 50，targetKg = 正常库存 = 建议需安排
 *   owe-kg  公斤单位，欠货 600 KG，正常 1,800 → 建议 2,400
 *   owe-yd  码单位（出码率 20），欠货 6000 Y = 300 公斤，正常 2,100 → 建议 2,400
 *   extra   公斤单位，排期里常驻 3,120、从未下单 → 建议 0
 */
function buildCatalog() {
  const ladder = LADDER.map((targetKg, index) => ({
    index,
    skuId: `${SPUS[index < 5 ? 0 : 1]}|${COLORS[index % 5]}`,
    product: SPUS[index < 5 ? 0 : 1],
    color: COLORS[index % 5],
    unit: '码',
    rate: RATE_LADDER,
    kgFactor: 1 / RATE_LADDER,
    targetKg,
    treeCategory: '阶梯演示类',
  }))
  const oweKg = {
    index: 10,
    skuId: '场景C品|1#欠货KG',
    product: '场景C品',
    color: '1#欠货KG',
    unit: '公斤',
    rate: 0,
    kgFactor: 1,
    targetKg: 1800,
    treeCategory: '欠货演示类',
    backorder: '600 KG',
    backorderKg: 600,
  }
  const oweYd = {
    index: 11,
    skuId: '场景C品|2#欠货码',
    product: '场景C品',
    color: '2#欠货码',
    unit: '码',
    rate: 20,
    kgFactor: 1 / 20,
    targetKg: 2100,
    treeCategory: '欠货演示类',
    backorder: '6000 Y',
    backorderKg: 300,
  }
  const extra = {
    index: 12,
    skuId: '场景C品|3#外单货',
    product: '场景C品',
    color: '3#外单货',
    unit: '公斤',
    rate: 0,
    kgFactor: 1,
    targetKg: 2880,
    treeCategory: '外单演示类',
    scheduleOnly: 3120,
  }
  // 场景D品：三种「下少 / 下多 / 没下成」的演示，D1 各下单 2,400：
  //   1#没下成：D2 排期里不出现 → 昨日已下单 2,400 全部作废
  //   2#少排：D2 排期只有 2,160 → 进排期 2,160，作废 240
  //   3#多排：D2 排期有 2,640 → 进排期 2,400，多出的 240 记「外部」
  const autoVoid = {
    index: 13,
    skuId: '场景D品|1#没下成',
    product: '场景D品',
    color: '1#没下成',
    unit: '公斤',
    rate: 0,
    kgFactor: 1,
    targetKg: 2400,
    treeCategory: '作废演示类',
    neverScheduled: true,
  }
  const underScheduled = {
    index: 14,
    skuId: '场景D品|2#少排',
    product: '场景D品',
    color: '2#少排',
    unit: '公斤',
    rate: 0,
    kgFactor: 1,
    targetKg: 2400,
    treeCategory: '作废演示类',
    scheduleKg: 2160,
    arriveDay: 4,
    arriveKg: 2160,
  }
  const overScheduled = {
    index: 15,
    skuId: '场景D品|3#多排',
    product: '场景D品',
    color: '3#多排',
    unit: '公斤',
    rate: 0,
    kgFactor: 1,
    targetKg: 2400,
    treeCategory: '作废演示类',
    scheduleKg: 2640,
    arriveDay: 4,
    arriveKg: 2640,
  }
  const batchSku = {
    index: 16,
    skuId: '场景E品|1#分批',
    product: '场景E品',
    color: '1#分批',
    unit: '公斤',
    rate: 0,
    kgFactor: 1,
    targetKg: 2400,
    treeCategory: '分批演示类',
    batches: [
      { weightKg: 800, arriveDay: 3 },
      { weightKg: 800, arriveDay: 4 },
      { weightKg: 800, arriveDay: 5 },
    ],
  }
  return [...ladder, oweKg, oweYd, extra, autoVoid, underScheduled, overScheduled, batchSku]
}

/** 某一天时，这个 SKU 的在仓（公斤）：回货已经发生过就是到货量，否则 0 */
function warehouseOf(sku, day) {
  if (sku.batches) {
    return sku.batches.reduce((total, batch) => total + (day >= batch.arriveDay ? batch.weightKg : 0), 0)
  }
  if (sku.neverScheduled) return 0
  if (sku.arriveDay) return day >= sku.arriveDay ? sku.arriveKg ?? sku.targetKg : 0
  if (sku.scheduleOnly || sku.index >= 10) return 0
  for (const plan of ARRIVAL_PLAN) {
    if (plan.day <= day && plan.indexes.includes(sku.index)) return sku.targetKg
  }
  return 0
}

/** 某一天时，这个 SKU 是否还压在排期快照里（回货当天就消失） */
function pendingOf(sku, day) {
  if (sku.batches) return day >= 2 && sku.batches.some((batch) => day < batch.arriveDay)
  if (sku.neverScheduled) return false
  if (sku.arriveDay) return day >= 2 && day < sku.arriveDay
  if (sku.scheduleOnly) return true
  if (sku.index >= 10) return false
  if (day < 2) return false
  for (const plan of ARRIVAL_PLAN) {
    if (plan.day <= day && plan.indexes.includes(sku.index)) return false
  }
  return true
}

/** 按表头建列索引：演示行按列名填，不依赖列顺序 */
function indexer(header) {
  const index = new Map(header.map((name, column) => [name, column]))
  return (name) => index.get(name)
}

/* ---------------------------------------------------------------- */
/* 四、造演示行                                                      */
/* ---------------------------------------------------------------- */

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
  const daySeq = new Map()
  for (const sku of catalog) {
    // 每天向下取整到分：总量略小于理论值，「建议需安排」向上取整后才正好等于阶梯值
    const unitRate = sku.rate > 0 ? sku.rate : 1
    const monthlyKg = monthlySalesFor(sku.targetKg)
    const perDay = floor2((monthlyKg * unitRate) / MONTH_LAST_DAY)
    for (const { year, month } of months) {
      for (let day = 1; day <= MONTH_LAST_DAY; day += 1) {
        seq += 1
        const dateKey = dateText(year, month, day)
        const daily = (daySeq.get(dateKey) ?? 0) + 1
        daySeq.set(dateKey, daily)
        rows.push({
          serial: excelSerial(year, month, day),
          dateText: dateKey,
          sku,
          cells: [
            // 单号使用实际导出格式：ED-20261021-0014
            `ED-${year}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}-${String(
              daily,
            ).padStart(4, '0')}`,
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

/** 演示 SKU 在某一分表里的行（按表头列名填） */
function productRow(sku, at) {
  const row = new Array(at.__width).fill(undefined)
  row[at('品名')] = sku.product
  row[at('颜色')] = sku.color
  if (at('颜色状态') !== undefined) row[at('颜色状态')] = '可用'
  if (at('树形分类') !== undefined) row[at('树形分类')] = sku.treeCategory
  if (at('单位') !== undefined) row[at('单位')] = sku.unit
  if (at('默认入库方式') !== undefined) row[at('默认入库方式')] = '总数'
  if (at('多颜色') !== undefined) row[at('多颜色')] = '是'
  if (at('状态') !== undefined) row[at('状态')] = '可用'
  return row
}

function rateRow(product, rate, at) {
  const row = new Array(at.__width).fill(undefined)
  row[at('品名')] = product
  if (at('树形分类') !== undefined) row[at('树形分类')] = '演示类'
  row[at('出码率')] = rate
  if (at('单位') !== undefined) row[at('单位')] = '码'
  return row
}

function stockRow(sku, day, at) {
  const row = new Array(at.__width).fill(undefined)
  row[at('树形分类')] = sku.treeCategory
  row[at('品名')] = sku.product
  row[at('颜色')] = sku.color
  if (at('单位') !== undefined) row[at('单位')] = sku.unit
  const kg = warehouseOf(sku, day)
  const qty = Math.round((kg / sku.kgFactor) * 100) / 100
  if (at('条数') !== undefined) row[at('条数')] = Math.round(qty / 20)
  row[at('数量')] = qty
  if (at('仓库') !== undefined) row[at('仓库')] = 'A番禺条码仓（扫码）'
  return row
}

function oweRow(sku, at) {
  const row = new Array(at.__width).fill(undefined)
  if (at('序号') !== undefined) row[at('序号')] = sku.index
  if (at('档口') !== undefined) row[at('档口')] = '天达网布'
  if (at('销售员') !== undefined) row[at('销售员')] = '演示'
  if (at('产品名') !== undefined) row[at('产品名')] = sku.product
  if (at('品名') !== undefined) row[at('品名')] = sku.product
  row[at('颜色')] = sku.color
  if (at('欠货数量') !== undefined) row[at('欠货数量')] = sku.backorder
  if (at('欠货总数量') !== undefined) row[at('欠货总数量')] = sku.backorder
  if (at('是否异常') !== undefined) row[at('是否异常')] = '否'
  if (at('生产状态') !== undefined) row[at('生产状态')] = '生产中'
  return row
}

function scheduleRow(
  sku,
  day,
  at,
  { returned = false, seq = 1, omitOrderDate = false, batchIndex = null, weightKg = null } = {},
) {
  const serial = excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day) + day - 2
  const orderDate = dateTextFromSerial(serial)
  const inboundDate = dateTextFromSerial(serial + 3)
  const row = new Array(at.__width).fill(undefined)
  // 生产卡号 / 缸号按 SKU + 批次稳定生成：排期行停留多天时跨天仍是同一批，不能每天重新编号。
  const stable = String(sku.index + 1).padStart(3, '0')
  const suffix = batchIndex === null ? stable : `${stable}-${batchIndex + 1}`
  row[at('缸号')] = `GH-${suffix}`
  if (at('生产卡号') !== undefined) row[at('生产卡号')] = `J${suffix}`
  // 下单日期 = 数据截止日（这份快照覆盖到的那天），业务日 = 下单日期 + 1
  if (at('下单日期') !== undefined && !omitOrderDate) row[at('下单日期')] = orderDate
  if (at('进仓日期') !== undefined) row[at('进仓日期')] = inboundDate
  if (at('回货日期') !== undefined) row[at('回货日期')] = returned ? orderDate : ''
  if (at('染厂名称') !== undefined) row[at('染厂名称')] = '连江治建霞'
  row[at('品名')] = sku.product
  if (at('天鸿颜色') !== undefined) row[at('天鸿颜色')] = sku.color
  else row[at('颜色')] = sku.color
  if (at('跟单人') !== undefined) row[at('跟单人')] = '生产-阿婷'
  const kg = weightKg ?? sku.scheduleKg ?? sku.scheduleOnly ?? sku.targetKg
  if (at('实际胚布用量') !== undefined) row[at('实际胚布用量')] = kg
  if (at('进仓重量') !== undefined) row[at('进仓重量')] = kg
  if (at('状态') !== undefined) row[at('状态')] = returned ? '成品入库' : '染色'
  return row
}

/* ---------------------------------------------------------------- */
/* 五、写盘                                                          */
/* ---------------------------------------------------------------- */

function writeTable(dir, fileName, header, rows) {
  const sheet = XLSX.utils.aoa_to_sheet([header, ...rows])
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, sheet, 'Sheet')
  // 共享重复文本，减少演示工作簿体积。
  XLSX.writeFile(book, join(dir, fileName), { compression: true, bookSST: true })
}

function buildDay({ catalog, history, day, outDir, first }) {
  const dir = join(outDir, `day-${String(day).padStart(2, '0')}`)
  mkdirSync(dir, { recursive: true })

  // ① 不变的三张（产品资料 / 出码率 / 欠货）：第一天写入模拟行，之后直接拷贝
  if (first) {
    const productAt = indexer(TABLE_HEADERS.产品资料)
    productAt.__width = TABLE_HEADERS.产品资料.length
    writeTable(
      dir,
      FILE_OF_ROLE.产品资料,
      TABLE_HEADERS.产品资料,
      catalog.map((sku) => productRow(sku, productAt)),
    )

    const rateAt = indexer(TABLE_HEADERS.出码率)
    rateAt.__width = TABLE_HEADERS.出码率.length
    const rates = [
      [SPUS[0], RATE_LADDER],
      [SPUS[1], RATE_LADDER],
      ['场景C品', 20],
    ]
    writeTable(
      dir,
      FILE_OF_ROLE.出码率,
      TABLE_HEADERS.出码率,
      rates.map(([product, rate]) => rateRow(product, rate, rateAt)),
    )

    const oweAt = indexer(TABLE_HEADERS.欠货)
    oweAt.__width = TABLE_HEADERS.欠货.length
    writeTable(
      dir,
      FILE_OF_ROLE.欠货,
      TABLE_HEADERS.欠货,
      catalog.filter((sku) => sku.backorder).map((sku) => oweRow(sku, oweAt)),
    )
  } else {
    copyFileSync(join(outDir, 'day-01', FILE_OF_ROLE.产品资料), join(dir, FILE_OF_ROLE.产品资料))
    copyFileSync(join(outDir, 'day-01', FILE_OF_ROLE.出码率), join(dir, FILE_OF_ROLE.出码率))
    copyFileSync(join(outDir, 'day-01', FILE_OF_ROLE.欠货), join(dir, FILE_OF_ROLE.欠货))
  }

  // ② 出入库明细：只写演示 SKU 的合成历史，第一天生成后面拷贝
  if (first) {
    writeTable(
      dir,
      FILE_OF_ROLE.出入库明细,
      TABLE_HEADERS.出入库明细,
      history.map((entry) => [entry.dateText, ...entry.cells]),
    )
  } else {
    copyFileSync(
      join(outDir, 'day-01', FILE_OF_ROLE.出入库明细),
      join(dir, FILE_OF_ROLE.出入库明细),
    )
  }

  // ③ 库存结存表：只写演示 SKU（回仓后按码数写在仓）
  const stockAt = indexer(TABLE_HEADERS.库存结存表)
  stockAt.__width = TABLE_HEADERS.库存结存表.length
  writeTable(
    dir,
    FILE_OF_ROLE.库存结存表,
    TABLE_HEADERS.库存结存表,
    catalog.map((sku) => stockRow(sku, day, stockAt)),
  )

  // ④ 生产排期：当日快照，只保留当天仍在生产中的演示行
  const scheduleAt = indexer(TABLE_HEADERS.生产排单)
  scheduleAt.__width = TABLE_HEADERS.生产排单.length
  const scheduleRows = []
  let seq = 0
  for (const sku of catalog) {
    if (!pendingOf(sku, day)) continue
    if (sku.batches) {
      sku.batches.forEach((batch, batchIndex) => {
        if (day >= batch.arriveDay) return
        seq += 1
        scheduleRows.push(
          scheduleRow(sku, day, scheduleAt, {
            omitOrderDate: day === 1,
            batchIndex,
            weightKg: batch.weightKg,
          }),
        )
      })
      continue
    }
    seq += 1
    scheduleRows.push(
      scheduleRow(sku, day, scheduleAt, {
        seq,
        omitOrderDate: day === 1,
      }),
    )
  }
  // D3 额外留一行「已回货但导出还没刷新」的旧数据：带回货日期，清洗时必须剔除
  if (day === 3) {
    scheduleRows.push(
      scheduleRow(catalog[0], day, scheduleAt, { returned: true, seq: 99 }),
    )
  }
  writeTable(dir, FILE_OF_ROLE.生产排单, TABLE_HEADERS.生产排单, scheduleRows)

  return { dir, scheduleRows: scheduleRows.length }
}

/* ---------------------------------------------------------------- */
/* 六、自检：清洗引擎 + 在途 + 面板排序                               */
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
  return {
    total: result.tables.总表,
    sales: result.tables.销售表,
    dataDate: result.dataDate,
    productionRows: result.productionRows ?? [],
    stats: result.stats,
  }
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
    warehouseStock: at('在仓库存'),
    weeklySales: at('周销量'),
    backorder: at('欠货'),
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
      warehouseStock: number('warehouseStock'),
      weeklySales: number('weeklySales'),
      backorder: number('backorder'),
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

const failures = []
function check(label, actual, expected, tolerance = 0.01) {
  const ok =
    typeof expected === 'number'
      ? Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
      : actual === expected
  if (!ok) failures.push(`${label}：期望 ${expected}，实际 ${actual}`)
}

function loadDefaultVatRule() {
  const file = fileURLToPath(new URL('../../src/purchase/settings.json', import.meta.url))
  const settings = JSON.parse(readFileSync(file, 'utf8'))
  const rules = Array.isArray(settings.vatRules) ? settings.vatRules : []
  return rules.find((rule) => rule.id === settings.defaultVatRuleId) ?? rules[0] ?? null
}

function checkVatAligned(label, suggested, rule) {
  const plan = planOrderQuantity(suggested, rule)
  const total = (Number(plan.vatCount) || 0) * (Number(plan.kgPerVat) || 0)
  check(`${label} · 自动分订单量 = 建议需安排（${plan.vatCount}×${plan.kgPerVat}）`, total, suggested)
}

async function selfCheck(catalog, outDir) {
  console.log('\n自检：按剧本逐日跑清洗引擎 + 在途口径…')
  const evaluator = createEvaluator(createDefaultConfig(), { baselineMonth: null })
  const firstBusinessDate = dateTextFromSerial(
    excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day),
  )
  const firstBusinessRange = dayRangeOf(firstBusinessDate)
  const orderAt = new Date(
    Date.parse(firstBusinessRange.from) + 60 * 60 * 1000,
  ).toISOString()
  const orders = catalog
    .filter((sku) => sku.index < 10 || sku.product === '场景D品')
    .map((sku, index) => ({
      id: `so-${index + 1}`,
      skuId: sku.skuId,
      quantity: sku.targetKg,
      receivedQty: 0,
      status: 'active',
      submittedAt: orderAt,
    }))
  const orderIndex = buildOrderIndex(orders)

  const rowsByDay = new Map()
  const itemsByDay = new Map()
  const productionByDay = new Map()
  const buildRows = (items, salesIndex, orderTotals) => {
    const inTransit = buildInTransitIndex({ items, pendingOrderTotals: orderTotals })
    const rows = new Map()
    for (const item of items) {
      const sales = salesIndex.get(item.skuId) ?? null
      const monthlyAvgCount =
        sales && sales.activeMonths > 0
          ? Math.round((sales.cumulativeCount / sales.activeMonths) * 100) / 100
          : 0
      const evaluated = evaluateItem(
        {
          ...item,
          monthlyAvgCount,
          monthSales: sales?.monthSales ?? null,
          activeCustomers: sales?.activeCustomers ?? 0,
        },
        evaluator,
      )
      rows.set(
        item.skuId,
        calculateInventoryRow({ ...evaluated, ...(inTransit.get(item.skuId) ?? {}) }),
      )
    }
    return rows
  }

  let firstSales = null
  for (let day = 1; day <= DAYS; day += 1) {
    const dir = join(outDir, `day-${String(day).padStart(2, '0')}`)
    const cleaned = await cleanDay(dir)
    const items = itemsFromTotal(cleaned.total)
    const salesIndex = salesIndexOf(cleaned.sales)
    if (day === 1) firstSales = { salesIndex }
    const expectedDataDate = dateTextFromSerial(
      excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day) + day - 2,
    )
    check(`D${day} · 排期下单日期决定数据日`, cleaned.dataDate, expectedDataDate)
    check(`D${day} · 总表仅有演示 SKU`, items.length, catalog.length)
    const businessDate = dateTextFromSerial(
      excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day) + day - 1,
    )
    const businessRange = dayRangeOf(businessDate)
    const dayOrders = day === 1 ? buildOrderIndex([]) : orderIndex
    const rows = buildRows(items, salesIndex, pendingOrderTotalsOf(dayOrders, businessRange))
    rowsByDay.set(day, rows)
    itemsByDay.set(day, items)
    productionByDay.set(day, cleaned.productionRows)
    if (day === 1) {
      rowsByDay.set(
        '1-order',
        buildRows(items, salesIndex, pendingOrderTotalsOf(orderIndex, firstBusinessRange)),
      )
    }

    const ladderRows = catalog.filter((sku) => sku.index < 10).map((sku) => rows.get(sku.skuId))
    console.log(
      `  D${day}：在仓 ${ladderRows.map((row) => Math.round(row.warehouseKg ?? 0)).join('/')}` +
        ` · 生产中 ${ladderRows.map((row) => Math.round(row.producingKg ?? 0)).join('/')}` +
        ` · 今日已下单 ${ladderRows.map((row) => Math.round(row.pendingOrderKg ?? 0)).join('/')}`,
    )
  }

  const first = rowsByDay.get(1)
  const firstOrdered = rowsByDay.get('1-order')
  const second = rowsByDay.get(2)
  const third = rowsByDay.get(3)
  const fourth = rowsByDay.get(4)
  const fifth = rowsByDay.get(5)
  const vatRule = loadDefaultVatRule()
  catalog.forEach((sku, index) => {
    if (sku.index >= 10) return
    const d1 = first.get(sku.skuId)
    const d1Ordered = firstOrdered.get(sku.skuId)
    const d2 = second.get(sku.skuId)
    const d3 = third.get(sku.skuId)
    const d5 = fifth.get(sku.skuId)
    check(`L${index + 1} · D1 建议需安排`, getSuggestedPlanned(d1), sku.targetKg)
    checkVatAligned(`L${index + 1}`, getSuggestedPlanned(d1), vatRule)
    check(`L${index + 1} · D1 下单后今日已下单`, d1Ordered?.pendingOrderKg, sku.targetKg)
    check(`L${index + 1} · D1 下单后预计库存`, d1Ordered?.projectedStock, sku.targetKg)
    check(`L${index + 1} · D2 生产中`, d2?.producingKg, sku.targetKg)
    check(`L${index + 1} · D2 今日已下单归零`, d2?.pendingOrderKg, 0)
    check(`L${index + 1} · D3 预计库存 = 下单量`, d3?.projectedStock, sku.targetKg)
    check(`L${index + 1} · D5 生产中归零`, d5?.producingKg, 0)
    check(`L${index + 1} · D5 在仓 = 下单量`, d5?.warehouseKg, sku.targetKg)
  })
  // D3 的前 4 行已回仓：排期里带「回货日期」的那条旧行必须被剔除，不能重复算进在途
  check('D3 · 已回货的旧排期行被剔除（生产中归零）', third.get('场景A品|1#深蓝')?.producingKg, 0)
  check('D3 · 回仓在在仓里', third.get('场景A品|1#深蓝')?.warehouseKg, 3600)

  // —— 场景E品：同一 SKU 分批到账（D3 800 / D4 800 / D5 800） ——
  const batchSku = catalog.find((sku) => sku.batches)
  const batchD1 = first.get(batchSku.skuId)
  const batchD2 = second.get(batchSku.skuId)
  const batchD3 = third.get(batchSku.skuId)
  const batchD4 = fourth.get(batchSku.skuId)
  const batchD5 = fifth.get(batchSku.skuId)
  check('分批 · D1 建议需安排', getSuggestedPlanned(batchD1), batchSku.targetKg)
  check('分批 · D2 生产中 = 2400', batchD2?.producingKg, 2400)
  check('分批 · D3 生产中 = 1600', batchD3?.producingKg, 1600)
  check('分批 · D3 在仓 = 800', batchD3?.warehouseKg, 800)
  check('分批 · D3 预计库存不跳', batchD3?.projectedStock, 2400)
  check('分批 · D4 生产中 = 800', batchD4?.producingKg, 800)
  check('分批 · D4 在仓 = 1600', batchD4?.warehouseKg, 1600)
  check('分批 · D4 预计库存不跳', batchD4?.projectedStock, 2400)
  check('分批 · D5 生产中归零', batchD5?.producingKg, 0)
  check('分批 · D5 在仓 = 2400', batchD5?.warehouseKg, 2400)

  // —— 场景D品：下少 / 下多 / 没下成 ——
  const demoD = catalog.filter((sku) => sku.product === '场景D品')
  const voidSku = demoD.find((sku) => sku.neverScheduled)
  const underSku = demoD.find((sku) => sku.color === '2#少排')
  const overSku = demoD.find((sku) => sku.color === '3#多排')
  for (const sku of demoD) {
    const d1 = first.get(sku.skuId)
    const d1Ordered = firstOrdered.get(sku.skuId)
    check(`${sku.color} · D1 建议需安排`, getSuggestedPlanned(d1), sku.targetKg)
    checkVatAligned(sku.color, getSuggestedPlanned(d1), vatRule)
    check(`${sku.color} · D1 下单后今日已下单`, d1Ordered?.pendingOrderKg, sku.targetKg)
  }
  check('作废 · D2 生产中 = 0', second.get(voidSku.skuId)?.producingKg, 0)
  check('作废 · D2 在途 = 0', second.get(voidSku.skuId)?.inTransitKg, 0)
  check('少排 · D2 生产中 = 2160', second.get(underSku.skuId)?.producingKg, 2160)
  check('多排 · D2 生产中 = 2640', second.get(overSku.skuId)?.producingKg, 2640)

  // D1 → D2 的迁移报表：作废 / 少排 / 多排三种结果都要算对
  const d1Range = firstBusinessRange
  const yesterdayPending = pendingOrderTotalsOf(orderIndex, d1Range)
  const baseline = captureImportBaseline(
    itemsByDay.get(1),
    yesterdayPending,
    productionByDay.get(1),
  )
  const secondDataDate = dateTextFromSerial(
    excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day),
  )
  const secondBusinessDate = dateTextFromSerial(
    excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day) + 1,
  )
  const diff = buildImportDiff(baseline, itemsByDay.get(2), {
    at: dayRangeOf(secondBusinessDate).from,
    dataDate: secondDataDate,
    businessDate: secondBusinessDate,
    productionRows: productionByDay.get(2),
  })
  check('D2 · 迁移报表数据日', diff.dataDate, secondDataDate)
  check('D2 · 迁移报表业务日', diff.businessDate, secondBusinessDate)
  const rowsOf = (skuId) => diff.rows.filter((row) => row.skuId === skuId)
  const voidRows = rowsOf(voidSku.skuId)
  check('作废 · 只有一条作废行', voidRows.length, 1)
  check('作废 · 2,400 公斤', voidRows[0]?.amount, 2400)
  const underRows = rowsOf(underSku.skuId)
  check(
    '少排 · 进排期 2,160',
    underRows.find((row) => row.kind === 'toProducing' && row.from === 'pendingOrder')?.amount,
    2160,
  )
  check('少排 · 作废 240', underRows.find((row) => row.kind === 'voided')?.amount, 240)
  const overRows = rowsOf(overSku.skuId)
  check(
    '多排 · 进排期 2,400',
    overRows.find((row) => row.kind === 'toProducing' && row.from === 'pendingOrder')?.amount,
    2400,
  )
  check(
    '多排 · 外部 240',
    overRows.find((row) => row.kind === 'toProducing' && row.from === 'external')?.amount,
    240,
  )
  const voidPlan = planVoidOrders(orders, { skuId: voidSku.skuId, amount: 2400, ...d1Range })
  check('作废 · 自动取消整单', voidPlan.orderIds.length, 1)
  check('作废 · 无未匹配零头', voidPlan.remainingKg, 0)
  const cancelledOrderIds = []
  applyAutoVoid(diff, {
    orders,
    ...d1Range,
    cancelOrders: (orderIds) => cancelledOrderIds.push(...orderIds),
  })
  check('作废 · 执行取消回调', cancelledOrderIds.length, 1)
  check('作废 · 已取消整单公斤数', voidRows[0]?.cancelledKg, 2400)
  check('作废 · 无人工核对零头', voidRows[0]?.manualKg, 0)
  check(
    '少排 · 整单不可拆，240 公斤留人工核对',
    underRows.find((row) => row.kind === 'voided')?.manualKg,
    240,
  )

  const oweKg = first.get('场景C品|1#欠货KG')
  const oweYd = first.get('场景C品|2#欠货码')
  check('欠货 KG · 欠货按公斤展示', oweKg?.backorder, 600)
  check('欠货 KG · 欠货不影响建议', getSuggestedPlanned(oweKg), 1800)
  check('欠货 Y · 6000 码折 300 公斤', oweYd?.backorder, 300)
  check('欠货 Y · 欠货不影响建议', getSuggestedPlanned(oweYd), 2100)

  const extra = first.get('场景C品|3#外单货')
  check('外单 · 在途 = 排期快照', extra?.inTransitKg, 3120)
  check('外单 · 下过单 = 0', extra?.ordered, 0)
  check('外单 · 建议 0', getSuggestedPlanned(extra), 0)

  // D2 → D3：同一 SKU 停留多天不能被当成退出；分批首批只掉 800
  const d3Baseline = {
    items: new Map(itemsByDay.get(2).map((item) => [item.skuId, { ...item, pendingKg: 0 }])),
    productionRows: productionByDay.get(2),
  }
  const d3Diff = buildImportDiff(d3Baseline, itemsByDay.get(3), {
    productionRows: productionByDay.get(3),
  })
  check('D3 · 没有昨日已下单不作废', d3Diff.summary.voidedKg, 0)
  check('D3 · 停留批次不误记进入生产', d3Diff.summary.toProducingKg, 0)
  check(
    'D3 · 进仓 = 4 个阶梯 + 分批首批 800',
    d3Diff.summary.toStockKg,
    3600 + 3360 + 3120 + 2880 + 800,
  )
  check('D3 · 有批次停留', d3Diff.summary.unchanged > 0, true)

  // —— 排序：两个阶梯 SPU 在模拟样本中排最前面 ——
  const monthlyByProduct = new Map()
  for (const [skuId, sales] of firstSales.salesIndex) {
    const product = skuId.split('|')[0]
    const months = sales.activeMonths
    const monthly = months > 0 ? sales.cumulativeCount / months : 0
    monthlyByProduct.set(product, (monthlyByProduct.get(product) ?? 0) + monthly)
  }
  const ranked = [...monthlyByProduct.entries()].sort((a, b) => b[1] - a[1])
  for (const product of [...SPUS, '场景C品', '场景D品']) {
    const value = monthlyByProduct.get(product) ?? 0
    console.log(`  演示 ${product}：${value.toFixed(1)} 条/月`)
  }
  check('阶梯 SPU A 排序第一', ranked[0]?.[0], SPUS[0])
  check('阶梯 SPU B 排序第二', ranked[1]?.[0], SPUS[1])

  if (failures.length) {
    console.error(`\n✗ 自检未通过（${failures.length} 项）：`)
    for (const failure of failures) console.error(`  · ${failure}`)
    process.exitCode = 1
  } else {
    console.log('\n✓ 自检全部通过：演示 SKU 排在最上面，状态迁移不跳动，欠货只展示')
  }
}

/* ---------------------------------------------------------------- */
/* 七、主流程                                                        */
/* ---------------------------------------------------------------- */

const options = parseArgs(process.argv.slice(2))
const out = options.out ? resolve(process.cwd(), options.out) : DEFAULT_OUT

const catalog = buildCatalog()
const history = buildHistoryRows(catalog)
console.log(`纯模拟 SKU ${catalog.length} 个 · 合成历史出库 ${history.length} 行`)

if (existsSync(out)) {
  for (let day = 1; day <= 99; day += 1) {
    const dir = join(out, `day-${String(day).padStart(2, '0')}`)
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
}

const startedAt = Date.now()
for (let day = 1; day <= DAYS; day += 1) {
  const result = buildDay({ catalog, history, day, outDir: out, first: day === 1 })
  const bytes = ['产品资料', '出码率', '出入库明细', '库存结存表', '欠货', '生产排单'].reduce(
    (sum, role) => sum + statSync(join(result.dir, FILE_OF_ROLE[role])).size,
    0,
  )
  console.log(
    `day-${String(day).padStart(2, '0')}：SKU ${catalog.length} 个 · 排期 ${result.scheduleRows} 行 · ${(bytes / 1024 / 1024).toFixed(2)} MB → ${result.dir}`,
  )
}
console.log(`生成耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)} 秒`)

if (options.check) await selfCheck(catalog, out)
