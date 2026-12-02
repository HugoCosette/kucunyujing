/**
 * 九日滚动演示数据（16 个纯模拟 SKU）
 * ==================================================================
 * 每组日文件只包含 16 个模拟 SKU，用来演「下单 → 进排期 → 进仓 / 作废」这条链路；
 * 不读取或合并 `tools/cleaning/data/` 中的真实分表，也不放欠货分表：
 * 欠货是可选分表，不导入时总表整列记 0，正好一并演示。
 *
 *   场景A品 / 场景B品 各 5 色 = 阶梯 L1~L10：需安排就是建议值，全部是 240 的整数倍 →
 *                下单面板自动带出的分订单正好等于需安排，直接确认即可
 *   场景A品 还演第二轮：D6 客户各提走 2,160 公斤 → 在仓落到红线以下、再次红色预警 →
 *                照建议再下一轮（各 2,160 = 9 缸）→ D7 进排期 → D8 / D9 分批回仓；
 *                场景B品 全程不动，作为「不用补货」的对照组
 *   场景C品 6 色 = 特殊情况矩阵，每色只演一件事：
 *     1#外单     D1 排期里已有 1,200（外部先下的），D2 又冒出一批 1,200 → 报表记「外部」；
 *                本系统从未下单 → 建议恒 0；D4 那批回仓
 *     2#没下成   D1 下单 2,400，D2 排期里不出现 → 昨日已下单 2,400 全部作废
 *     3#少排     D1 下单 2,400，D2 排期只有 2,160 → 进排期 2,160、作废 240
 *     4#多排     D1 下单 2,400，D2 排期 2,880 → 一行「→生产中 2,880」并标「多下 480」
 *     5#分批     D1 下单 2,400，D2 排期 3 行各 800 → D3 / D4 / D5 每天掉出 1 行
 *     6#新老交替 D1 排期里已有 1,100 的老批次（外部量，已安排），正常库存 2,300 → 需安排 1,200；
 *                D2 老批次回仓、新批次进排期 = 同一天「老出 + 新进」，不能误作废
 *
 * 演示 SKU 要排在主面板最上面：阶梯用「码」单位 + 出码率 50，
 * 场景C 是公斤单位，条数天然远低于阶梯，便于打开后直接看到主流程。
 *
 * 用法（在 tools/cleaning 下执行）：
 *   node simulate-ladder.mjs            # 生成 9 天 + 自检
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

const DAYS = 9
// 窗口第一天 = 业务日（数据截止日 + 1）；分表的「截止」日期 = 前一天。
const WINDOW_START = { year: 2026, month: 10, day: 22 }

// 第二轮补货（场景A 5 色）：D6 客户各提走 2,160 公斤，在仓掉到目标的一半以下 → 红色；
// 这批出库记在 D6 的数据日（第一轮窗口第 6 天的数据日 = 10-26）。
const SECOND_ROUND = {
  saleDay: 6,
  saleKg: 2160,
  orderDay: 6,
  producingFrom: 7,
  // 回仓日按面板顺序：前 3 色 D8 回仓，后 2 色 D9 回仓（再演一次分批回仓）
  returnDay: [8, 8, 8, 9, 9],
}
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
const SPECIAL_PRODUCT = '场景C品'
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
 *   special 6 个（场景C品 6 色），公斤单位，每色演一种特殊情况
 *
 * 每个 SKU 用 flows 描述「这一批货在排期快照里活多久」：
 * from~to 天出现在排期里，to+1 天回仓、同时从快照消失。
 */
function buildCatalog() {
  const ladder = LADDER.map((targetKg, index) => {
    const arrival = ARRIVAL_PLAN.find((plan) => plan.indexes.includes(index))
    // 场景A（前 5 个）走第二轮；场景B（后 5 个）不动，作为对照组
    const secondRound = index < 5
    const returnDay = SECOND_ROUND.returnDay[index]
    return {
      index,
      skuId: `${SPUS[index < 5 ? 0 : 1]}|${COLORS[index % 5]}`,
      product: SPUS[index < 5 ? 0 : 1],
      color: COLORS[index % 5],
      unit: '码',
      rate: RATE_LADDER,
      kgFactor: 1 / RATE_LADDER,
      targetKg,
      treeCategory: '阶梯演示类',
      orderOnDay1: true,
      // 第二轮：客户先提走 2,160，再按差额补 2,160 回来
      saleKg: secondRound ? SECOND_ROUND.saleKg : 0,
      sales: secondRound ? [{ day: SECOND_ROUND.saleDay, kg: SECOND_ROUND.saleKg }] : [],
      flows: [
        { kg: targetKg, from: 2, to: arrival.day - 1, tank: 'A' },
        ...(secondRound
          ? [
              {
                kg: SECOND_ROUND.saleKg,
                from: SECOND_ROUND.producingFrom,
                to: returnDay - 1,
                tank: 'B',
              },
            ]
          : []),
      ],
    }
  })
  const special = [
    // 外单：本系统从未下单。D1 排期里已有一批 1,200（外部先下的），
    // D2 又有一批 1,200 突然出现在排期里 → 报表记「外部 → 生产中」；D4 这批回仓。
    {
      color: '1#外单',
      targetKg: 1200,
      flows: [
        { kg: 1200, from: 1, to: DAYS, tank: 1 },
        { kg: 1200, from: 2, to: 3, tank: 2 },
      ],
    },
    // 没下成：D1 下单 2,400，D2 排期完全没有 → 整单作废、分订单自动取消
    { color: '2#没下成', targetKg: 2400, orderOnDay1: true, flows: [] },
    // 少排：D1 下单 2,400，D2 只排 2,160 → 进 2,160、作废 240（整单不可拆 → 人工核对）
    { color: '3#少排', targetKg: 2400, orderOnDay1: true, flows: [{ kg: 2160, from: 2, to: 3 }] },
    // 多排：D1 下单 2,400，D2 排 2,880（12 缸）→ 一行「→生产中 2,880」+ 标注「多下 480」
    { color: '4#多排', targetKg: 2400, orderOnDay1: true, flows: [{ kg: 2880, from: 2, to: 3 }] },
    // 分批：一次下单 2,400，排期拆成 3 行各 800，D3 / D4 / D5 各掉出 1 行
    {
      color: '5#分批',
      targetKg: 2400,
      orderOnDay1: true,
      flows: [
        { kg: 800, from: 2, to: 2, tank: 1 },
        { kg: 800, from: 2, to: 3, tank: 2 },
        { kg: 800, from: 2, to: 4, tank: 3 },
      ],
    },
    // 新老交替：D1 排期里已有 1,100 的老批次（外部量，已安排），正常库存 2,300 → 需安排 1,200，
    // 两个数不同才好区分「生产中」和「需安排」；D2 老批次回仓、新批次进排期 = 同一天「老出 + 新进」，
    // 按 SKU 聚合会被误判成没进生产
    {
      color: '6#新老交替',
      targetKg: 2300,
      orderOnDay1: true,
      flows: [
        { kg: 1100, from: 1, to: 1, tank: 'A' },
        { kg: 1200, from: 2, to: 3, tank: 'B' },
      ],
    },
  ]
  const specialSkus = special.map((spec, offset) => ({
    index: 10 + offset,
    skuId: `${SPECIAL_PRODUCT}|${spec.color}`,
    product: SPECIAL_PRODUCT,
    color: spec.color,
    unit: '公斤',
    rate: 0,
    kgFactor: 1,
    treeCategory: '特殊演示类',
    ...spec,
  }))
  return [...ladder, ...specialSkus]
}

/** 生产卡号：单批次用 J011；同一 SKU 多批次用 J015-1 / J016-A，跨天保持稳定 */
function scheduleCardsOf(sku) {
  const stable = String(sku.index + 1).padStart(3, '0')
  const multi = (sku.flows?.length ?? 0) > 1
  return sku.flows.map((flow) => (multi ? `J${stable}-${flow.tank}` : `J${stable}`))
}

/** 某一天时，这个 SKU 的在仓（公斤）：to 天之后回仓的批次已计入结存，再减去已经出库的销售 */
function warehouseOf(sku, day) {
  const arrived = (sku.flows ?? []).reduce(
    (total, flow) => total + (day > flow.to ? flow.kg : 0),
    0,
  )
  const sold = (sku.sales ?? []).reduce((total, sale) => total + (day >= sale.day ? sale.kg : 0), 0)
  return arrived - sold
}

/** 某一天时，这个 SKU 还压在排期快照里的行（回货当天就消失） */
function scheduleRowsOf(sku, day) {
  const cards = scheduleCardsOf(sku)
  return sku.flows
    .map((flow, index) => ({ flow, card: cards[index] }))
    .filter(({ flow }) => day >= flow.from && day <= flow.to)
    .map(({ flow, card }) => ({ kg: flow.kg, card }))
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
    // 第二轮那 2,160 公斤是从 10 月上旬「挪」到 10-26 的。挪完以后十月总销量不变，
    // 加权月销量 / 正常库存也就不会跳。注意只在导出里已经有这笔出库（D6 起）时才挪：
    // D1~D5 的导出截止 10-21 还没有这笔，那时少算就等于把第一轮的建议量改小了。
    const movedKg = sku.saleKg ?? 0
    const isLastMonth = (year, month) => year === HISTORY_LAST.year && month === HISTORY_LAST.month
    for (const { year, month } of months) {
      const perDay = floor2((monthlyKg * unitRate) / MONTH_LAST_DAY)
      const perDayMoved =
        movedKg > 0 && isLastMonth(year, month)
          ? floor2(((monthlyKg - movedKg) * unitRate) / MONTH_LAST_DAY)
          : perDay
      for (let day = 1; day <= MONTH_LAST_DAY; day += 1) {
        seq += 1
        const dateKey = dateText(year, month, day)
        const daily = (daySeq.get(dateKey) ?? 0) + 1
        daySeq.set(dateKey, daily)
        rows.push({
          serial: excelSerial(year, month, day),
          dateText: dateKey,
          orderNo: `ED-${year}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}-${String(
            daily,
          ).padStart(4, '0')}`,
          sku,
          customer: CUSTOMERS[seq % CUSTOMERS.length],
          perDay,
          perDayMoved,
        })
      }
    }
  }
  return rows.sort((a, b) => a.serial - b.serial)
}

/** 出入库明细的一行：出库数量按 SKU 自己的单位（码）记，公斤 = 数量 × 公斤系数 */
function historyCells(entry, units) {
  return [
    entry.dateText,
    entry.orderNo,
    '销售单',
    entry.sku.product,
    entry.sku.color,
    entry.sku.unit,
    0,
    0,
    0,
    units,
    entry.customer,
  ]
}

/**
 * 第二轮那批出库：场景A 5 色各 2,160 公斤，做账日期 = D6 的数据日（10-26）。
 * 只放进 D6 及以后的出入库明细里（按「做账日期 ≤ 数据日」截断），前面的日期看不到。
 */
function buildSaleRows(catalog) {
  const serial =
    excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day) + SECOND_ROUND.saleDay - 2
  const dateKey = dateTextFromSerial(serial)
  const stamp = dateKey.replaceAll('-', '')
  let seq = 0
  return catalog
    .filter((sku) => (sku.saleKg ?? 0) > 0)
    .map((sku) => {
      seq += 1
      // 出库数量是 SKU 自己的单位（码），公斤 = 数量 × 公斤系数
      const units = Math.round(sku.saleKg / sku.kgFactor)
      return {
        serial,
        dateText: dateKey,
        orderNo: `ED-${stamp}-${String(seq).padStart(4, '0')}`,
        sku,
        customer: CUSTOMERS[seq % CUSTOMERS.length],
        perDay: units,
        perDayMoved: units,
      }
    })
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

function scheduleRow(
  sku,
  day,
  at,
  { returned = false, omitOrderDate = false, card = null, weightKg = null } = {},
) {
  const serial = excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day) + day - 2
  const orderDate = dateTextFromSerial(serial)
  const inboundDate = dateTextFromSerial(serial + 3)
  const row = new Array(at.__width).fill(undefined)
  // 生产卡号 / 缸号按 SKU + 批次稳定生成：排期行停留多天时跨天仍是同一批，不能每天重新编号。
  const rowCard = card ?? scheduleCardsOf(sku)[0]
  row[at('缸号')] = `GH-${rowCard.replace(/^J/, '')}`
  if (at('生产卡号') !== undefined) row[at('生产卡号')] = rowCard
  // 下单日期 = 数据截止日（这份快照覆盖到的那天），业务日 = 下单日期 + 1
  if (at('下单日期') !== undefined && !omitOrderDate) row[at('下单日期')] = orderDate
  if (at('进仓日期') !== undefined) row[at('进仓日期')] = inboundDate
  if (at('回货日期') !== undefined) row[at('回货日期')] = returned ? orderDate : ''
  if (at('染厂名称') !== undefined) row[at('染厂名称')] = '连江治建霞'
  row[at('品名')] = sku.product
  if (at('天鸿颜色') !== undefined) row[at('天鸿颜色')] = sku.color
  else row[at('颜色')] = sku.color
  if (at('跟单人') !== undefined) row[at('跟单人')] = '生产-阿婷'
  const kg = weightKg ?? sku.targetKg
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

function buildDay({ catalog, history, sales, day, outDir, first }) {
  const dir = join(outDir, `day-${String(day).padStart(2, '0')}`)
  mkdirSync(dir, { recursive: true })

  // ① 不变的两张（产品资料 / 出码率）：第一天写入模拟行，之后直接拷贝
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
    ]
    writeTable(
      dir,
      FILE_OF_ROLE.出码率,
      TABLE_HEADERS.出码率,
      rates.map(([product, rate]) => rateRow(product, rate, rateAt)),
    )
  } else {
    copyFileSync(join(outDir, 'day-01', FILE_OF_ROLE.产品资料), join(dir, FILE_OF_ROLE.产品资料))
    copyFileSync(join(outDir, 'day-01', FILE_OF_ROLE.出码率), join(dir, FILE_OF_ROLE.出码率))
  }

  // ② 出入库明细：逐日导出，只到当天为止（D6 起多出「客户提走 2,160」那 5 行，
  //    同时 10 月上旬的历史行按挪走后的量写，保证十月总销量不变）
  const daySerial =
    excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day) + day - 2
  const moved = day >= SECOND_ROUND.saleDay
  writeTable(
    dir,
    FILE_OF_ROLE.出入库明细,
    TABLE_HEADERS.出入库明细,
    [...history, ...sales]
      .filter((entry) => entry.serial <= daySerial)
      .map((entry) => historyCells(entry, moved ? entry.perDayMoved : entry.perDay)),
  )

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
  for (const sku of catalog) {
    for (const flow of scheduleRowsOf(sku, day)) {
      scheduleRows.push(
        scheduleRow(sku, day, scheduleAt, {
          omitOrderDate: day === 1,
          card: flow.card,
          weightKg: flow.kg,
        }),
      )
    }
  }
  // D3 额外留一行「已回货但导出还没刷新」的旧数据：带回货日期，清洗时必须剔除
  if (day === 3) {
    scheduleRows.push(scheduleRow(catalog[0], day, scheduleAt, { returned: true }))
  }
  writeTable(dir, FILE_OF_ROLE.生产排单, TABLE_HEADERS.生产排单, scheduleRows)

  return { dir, scheduleRows: scheduleRows.length }
}

/* ---------------------------------------------------------------- */
/* 六、自检：清洗引擎 + 在途 + 面板排序                               */
/* ---------------------------------------------------------------- */

async function cleanDay(dir) {
  const readRecords = async (source, fields, handle) => {
    // 可选分表（欠货 / 出码率）不导出时按缺失处理，与页面上的「不导则该列记 0」一致
    const fileName = FILE_OF_ROLE[source.label]
    const file = fileName ? join(dir, fileName) : null
    if (!file || !existsSync(file)) {
      if (source.optional) return { sheetName: source.label }
      throw new Error(`缺少分表文件：${fileName ?? source.label}`)
    }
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
  const rowsByDay = new Map()
  const itemsByDay = new Map()
  const salesByDay = new Map()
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

  for (let day = 1; day <= DAYS; day += 1) {
    const dir = join(outDir, `day-${String(day).padStart(2, '0')}`)
    const cleaned = await cleanDay(dir)
    const items = itemsFromTotal(cleaned.total)
    const salesIndex = salesIndexOf(cleaned.sales)
    const expectedDataDate = dateTextFromSerial(
      excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day) + day - 2,
    )
    check(`D${day} · 排期下单日期决定数据日`, cleaned.dataDate, expectedDataDate)
    check(`D${day} · 总表仅有演示 SKU`, items.length, catalog.length)
    // 演示只在 D1 下单，之后的「今日已下单」都为 0
    const rows = buildRows(items, salesIndex, new Map())
    rowsByDay.set(day, rows)
    itemsByDay.set(day, items)
    salesByDay.set(day, salesIndex)
    productionByDay.set(day, cleaned.productionRows)

    const ladderRows = catalog.filter((sku) => sku.index < 10).map((sku) => rows.get(sku.skuId))
    console.log(
      `  D${day}：在仓 ${ladderRows.map((row) => Math.round(row.warehouseKg ?? 0)).join('/')}` +
        ` · 生产中 ${ladderRows.map((row) => Math.round(row.producingKg ?? 0)).join('/')}` +
        ` · 今日已下单 ${ladderRows.map((row) => Math.round(row.pendingOrderKg ?? 0)).join('/')}`,
    )
  }

  // D1 照建议需安排下单：阶梯 10 个 + 场景C 5 个（外单不下单）。
  // 「6#新老交替」已有一批 1,100 在产，正常库存 2,300 → 建议 1,200，直接确认即可，不用改量。
  const orders = catalog
    .filter((sku) => sku.orderOnDay1)
    .map((sku, index) => ({
      id: `so-${index + 1}`,
      skuId: sku.skuId,
      quantity: getSuggestedPlanned(rowsByDay.get(1).get(sku.skuId)),
      receivedQty: 0,
      status: 'active',
      submittedAt: orderAt,
    }))
  const orderIndex = buildOrderIndex(orders)
  const first = rowsByDay.get(1)
  const firstOrdered = buildRows(
    itemsByDay.get(1),
    salesByDay.get(1),
    pendingOrderTotalsOf(orderIndex, firstBusinessRange),
  )
  const second = rowsByDay.get(2)
  const third = rowsByDay.get(3)
  const fourth = rowsByDay.get(4)
  const fifth = rowsByDay.get(5)
  const vatRule = loadDefaultVatRule()
  const suggestedOf = (sku) => getSuggestedPlanned(first.get(sku.skuId))
  const specialOf = (color) => catalog.find((sku) => sku.color === color)
  const externalSku = specialOf('1#外单')
  const voidSku = specialOf('2#没下成')
  const underSku = specialOf('3#少排')
  const overSku = specialOf('4#多排')
  const batchSku = specialOf('5#分批')
  const handoverSku = specialOf('6#新老交替')

  // —— 阶梯 L1~L10：D1 下单 → D2 进生产中 → D3 / D4 / D5 分批回仓 ——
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

  // —— 场景C品 · 1#外单：本系统从未下单；D2 忽现一批 → 外部，D4 回仓 ——
  const externalTransitByDay = { 1: 1200, 2: 2400, 3: 2400, 4: 1200, 5: 1200, 6: 1200, 7: 1200, 8: 1200, 9: 1200 }
  for (let day = 1; day <= DAYS; day += 1) {
    const row = rowsByDay.get(day).get(externalSku.skuId)
    check(`外单 · D${day} 在途 = ${externalTransitByDay[day]}`, row?.inTransitKg, externalTransitByDay[day])
    check(`外单 · D${day} 建议 0`, getSuggestedPlanned(row), 0)
    check(`外单 · D${day} 下过单 0`, row?.ordered, 0)
  }

  // —— 场景C品 · 2#没下成：D1 下单 2,400，D2 排期完全没有 ——
  check('没下成 · D1 建议需安排', suggestedOf(voidSku), 2400)
  checkVatAligned('没下成', 2400, vatRule)
  check('没下成 · D2 生产中 = 0', second.get(voidSku.skuId)?.producingKg, 0)
  check('没下成 · D2 在途 = 0', second.get(voidSku.skuId)?.inTransitKg, 0)
  check('没下成 · D2 预警回退（建议 2,400）', getSuggestedPlanned(second.get(voidSku.skuId)), 2400)

  // —— 场景C品 · 3#少排 / 4#多排 ——
  check('少排 · D1 建议需安排', suggestedOf(underSku), 2400)
  checkVatAligned('少排', 2400, vatRule)
  check('少排 · D2 生产中 = 2160', second.get(underSku.skuId)?.producingKg, 2160)
  check('少排 · D4 在仓 = 2160', fourth.get(underSku.skuId)?.warehouseKg, 2160)
  check('多排 · D1 建议需安排', suggestedOf(overSku), 2400)
  checkVatAligned('多排', 2400, vatRule)
  check('多排 · D2 生产中 = 2880', second.get(overSku.skuId)?.producingKg, 2880)
  check('多排 · D4 在仓 = 2880', fourth.get(overSku.skuId)?.warehouseKg, 2880)

  // —— 场景C品 · 5#分批：同一 SKU 3 行各 800，D3 / D4 / D5 各掉 1 行 ——
  check('分批 · D1 建议需安排', suggestedOf(batchSku), 2400)
  checkVatAligned('分批', 2400, vatRule)
  check('分批 · D2 生产中 = 2400', second.get(batchSku.skuId)?.producingKg, 2400)
  check('分批 · D3 生产中 = 1600', third.get(batchSku.skuId)?.producingKg, 1600)
  check('分批 · D3 在仓 = 800', third.get(batchSku.skuId)?.warehouseKg, 800)
  check('分批 · D3 预计库存不跳', third.get(batchSku.skuId)?.projectedStock, 2400)
  check('分批 · D4 生产中 = 800', fourth.get(batchSku.skuId)?.producingKg, 800)
  check('分批 · D4 在仓 = 1600', fourth.get(batchSku.skuId)?.warehouseKg, 1600)
  check('分批 · D4 预计库存不跳', fourth.get(batchSku.skuId)?.projectedStock, 2400)
  check('分批 · D5 生产中归零', fifth.get(batchSku.skuId)?.producingKg, 0)
  check('分批 · D5 在仓 = 2400', fifth.get(batchSku.skuId)?.warehouseKg, 2400)

  // —— 场景C品 · 6#新老交替：D1 已有一批 1,100 在产 → 需安排 1,200；D2 老出 + 新进 ——
  check('新老交替 · D1 在途 = 1100（老批次）', first.get(handoverSku.skuId)?.inTransitKg, 1100)
  check('新老交替 · D1 建议需安排 = 1200', suggestedOf(handoverSku), 1200)
  checkVatAligned('新老交替', 1200, vatRule)
  check('新老交替 · D1 下单后今日已下单', firstOrdered.get(handoverSku.skuId)?.pendingOrderKg, 1200)
  check('新老交替 · D2 在仓 = 1100（老批次回仓）', second.get(handoverSku.skuId)?.warehouseKg, 1100)
  check('新老交替 · D2 生产中 = 1200（新批次）', second.get(handoverSku.skuId)?.producingKg, 1200)
  check('新老交替 · D2 预计库存不跳', second.get(handoverSku.skuId)?.projectedStock, 2300)
  check('新老交替 · D3 生产中仍 1200（停留）', third.get(handoverSku.skuId)?.producingKg, 1200)
  check('新老交替 · D4 生产中归零', fourth.get(handoverSku.skuId)?.producingKg, 0)
  check('新老交替 · D4 在仓 = 2300', fourth.get(handoverSku.skuId)?.warehouseKg, 2300)

  // —— 欠货分表本轮不导出：总表整列记 0 ——
  check('欠货 · 不导入时整列为 0', itemsByDay.get(1).every((item) => item.backorder === 0), true)

  // —— D1 → D2 的迁移报表：作废 / 少排 / 多排 / 新老交替 ——
  const yesterdayPending = pendingOrderTotalsOf(orderIndex, firstBusinessRange)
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
  const producingRowOf = (skuId, from) =>
    rowsOf(skuId).find((row) => row.kind === 'toProducing' && row.from === from)

  const voidRows = rowsOf(voidSku.skuId)
  check('没下成 · 只有一条作废行', voidRows.length, 1)
  check('没下成 · 2,400 公斤', voidRows[0]?.amount, 2400)

  // 外单：D1 那批停留不出行；D2 新冒出来的那批记「外部」
  const externalRows = rowsOf(externalSku.skuId)
  check('外单 · 只有一条外部行', externalRows.length, 1)
  check('外单 · 外部 1,200', externalRows[0]?.from, 'external')
  check('外单 · 外部公斤数', externalRows[0]?.amount, 1200)
  check('外单 · 没有少下 / 多下标注', Boolean(externalRows[0]?.shortKg || externalRows[0]?.extraKg), false)

  const underRows = rowsOf(underSku.skuId)
  check('少排 · 进排期 2,160', producingRowOf(underSku.skuId, 'pendingOrder')?.amount, 2160)
  check('少排 · 少下 240（不当作废）', producingRowOf(underSku.skuId, 'pendingOrder')?.shortKg, 240)
  check('少排 · 没有作废行', underRows.some((row) => row.kind === 'voided'), false)

  const overRows = rowsOf(overSku.skuId)
  check('多排 · 进排期 2,880（实际量）', producingRowOf(overSku.skuId, 'pendingOrder')?.amount, 2880)
  check('多排 · 标注多下 480', producingRowOf(overSku.skuId, 'pendingOrder')?.extraKg, 480)
  check('多排 · 只剩一行', overRows.filter((row) => row.kind === 'toProducing').length, 1)

  // 新老交替：老批次退出 + 新批次进入在同一天，按 SKU 聚合会净算成 0 → 误作废
  const handoverRows = rowsOf(handoverSku.skuId)
  check('新老交替 · 没有作废行', handoverRows.some((row) => row.kind === 'voided'), false)
  check('新老交替 · 进排期 1,200', producingRowOf(handoverSku.skuId, 'pendingOrder')?.amount, 1200)
  check('新老交替 · 老批次进仓 1,100', handoverRows.find((row) => row.kind === 'toStock')?.amount, 1100)
  check('新老交替 · 没有待核实', handoverRows.some((row) => row.review), false)

  const voidPlan = planVoidOrders(orders, {
    skuId: voidSku.skuId,
    amount: 2400,
    ...firstBusinessRange,
  })
  check('没下成 · 自动取消整单', voidPlan.orderIds.length, 1)
  check('没下成 · 无未匹配零头', voidPlan.remainingKg, 0)
  const cancelledOrderIds = []
  applyAutoVoid(diff, {
    orders,
    ...firstBusinessRange,
    cancelOrders: (orderIds) => cancelledOrderIds.push(...orderIds),
  })
  check('没下成 · 执行取消回调', cancelledOrderIds.length, 1)
  check('没下成 · 已取消整单公斤数', voidRows[0]?.cancelledKg, 2400)
  check('没下成 · 无人工核对零头', voidRows[0]?.manualKg, 0)
  check(
    '少排 · 整单不可拆，订单不被取消',
    cancelledOrderIds.some((id) => orders.find((order) => order.id === id)?.skuId === underSku.skuId),
    false,
  )
  check(
    '新老交替 · 分订单不被取消',
    cancelledOrderIds.some(
      (id) => orders.find((order) => order.id === id)?.skuId === handoverSku.skuId,
    ),
    false,
  )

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

  // D3 → D4：外单后冒出来的那批回仓（→ 进仓 1,200），不是本系统的单也不生成作废
  const d4Baseline = {
    items: new Map(itemsByDay.get(3).map((item) => [item.skuId, { ...item, pendingKg: 0 }])),
    productionRows: productionByDay.get(3),
  }
  const d4Diff = buildImportDiff(d4Baseline, itemsByDay.get(4), {
    productionRows: productionByDay.get(4),
  })
  const externalStockRow = d4Diff.rows.find(
    (row) => row.skuId === externalSku.skuId && row.kind === 'toStock',
  )
  check('外单 · D4 回仓 1,200', externalStockRow?.amount, 1200)
  check('外单 · D4 不当作废', d4Diff.rows.some((row) => row.kind === 'voided'), false)

  // —— 场景A 第二轮：D6 客户各提走 2,160 → 红色 → 再下单 → D7 进排期 → D8 / D9 分批回仓 ——
  const sixth = rowsByDay.get(6)
  const seventh = rowsByDay.get(7)
  const eighth = rowsByDay.get(8)
  const ninth = rowsByDay.get(9)
  const windowSerial = excelSerial(WINDOW_START.year, WINDOW_START.month, WINDOW_START.day)
  const dateOfDay = (day, offset = 0) => dateTextFromSerial(windowSerial + day - 2 + offset)
  const roundTwoRange = dayRangeOf(dateOfDay(6, 1))
  const roundTwoOrderAt = new Date(Date.parse(roundTwoRange.from) + 60 * 60 * 1000).toISOString()
  const roundTwoSkus = catalog.filter((sku) => (sku.saleKg ?? 0) > 0)
  const roundTwoOrders = roundTwoSkus.map((sku, index) => ({
    id: `so2-${index + 1}`,
    skuId: sku.skuId,
    quantity: getSuggestedPlanned(sixth.get(sku.skuId)),
    receivedQty: 0,
    status: 'active',
    submittedAt: roundTwoOrderAt,
  }))
  const allOrdersIndex = buildOrderIndex([...orders, ...roundTwoOrders])
  const roundTwoPending = pendingOrderTotalsOf(allOrdersIndex, roundTwoRange)
  const sixthOrdered = buildRows(itemsByDay.get(6), salesByDay.get(6), roundTwoPending)

  for (const sku of roundTwoSkus) {
    const label = `第二轮 ${sku.color}`
    const returnDay = sku.flows[1].to + 1
    const d6 = sixth.get(sku.skuId)
    const ordered6 = sixthOrdered.get(sku.skuId)
    const d7 = seventh.get(sku.skuId)
    const back = (returnDay === 8 ? eighth : ninth).get(sku.skuId)
    check(
      `${label} · D6 在仓 = 目标 − 2,160`,
      d6?.warehouseKg,
      sku.targetKg - SECOND_ROUND.saleKg,
    )
    check(
      `${label} · D6 理论库存 = 在仓（没有在途）`,
      d6?.theoreticalStock,
      sku.targetKg - SECOND_ROUND.saleKg,
    )
    check(`${label} · D6 建议需安排 2,160`, getSuggestedPlanned(d6), SECOND_ROUND.saleKg)
    check(`${label} · D6 紧急补货（红）`, d6?.urgencyText, '紧急补货')
    check(`${label} · D6 周销量包含这批出库`, d6?.weeklySales >= SECOND_ROUND.saleKg, true)
    checkVatAligned(label, getSuggestedPlanned(d6), vatRule)
    check(`${label} · D6 下单后今日已下单`, ordered6?.pendingOrderKg, SECOND_ROUND.saleKg)
    check(`${label} · D6 下单后预计 = 目标`, ordered6?.projectedStock, sku.targetKg)
    check(`${label} · D6 下单后回绿`, ordered6?.urgencyText, '无需补货')
    check(`${label} · D7 生产中 = 2,160`, d7?.producingKg, SECOND_ROUND.saleKg)
    check(`${label} · D7 需安排归零`, getSuggestedPlanned(d7), 0)
    check(`${label} · D7 预计 = 目标`, d7?.projectedStock, sku.targetKg)
    check(`${label} · D${returnDay} 回仓后生产中归零`, back?.producingKg, 0)
    check(`${label} · D${returnDay} 在仓 = 目标`, back?.warehouseKg, sku.targetKg)
    check(`${label} · D${returnDay} 建议归零`, getSuggestedPlanned(back), 0)
    if (returnDay === 9) {
      check(
        `${label} · D8 仍在生产（停留）`,
        eighth.get(sku.skuId)?.producingKg,
        SECOND_ROUND.saleKg,
      )
    } else {
      check(`${label} · D9 仍在仓`, ninth.get(sku.skuId)?.warehouseKg, sku.targetKg)
    }
  }

  // 场景B 是对照组：没人来提货，全程不用补
  for (const sku of catalog.filter((entry) => entry.index >= 5 && entry.index < 10)) {
    const d6 = sixth.get(sku.skuId)
    check(`场景B ${sku.color} · D6 在仓 = 目标`, d6?.warehouseKg, sku.targetKg)
    check(`场景B ${sku.color} · D6 建议 0`, getSuggestedPlanned(d6), 0)
    check(`场景B ${sku.color} · D6 无需补货`, d6?.urgencyText, '无需补货')
  }

  // D5 → D6：库存下降不进变动报表（口径 11 只比排单 / 进仓）
  const d6Baseline = {
    items: new Map(itemsByDay.get(5).map((item) => [item.skuId, { ...item, pendingKg: 0 }])),
    productionRows: productionByDay.get(5),
  }
  const d6Diff = buildImportDiff(d6Baseline, itemsByDay.get(6), {
    productionRows: productionByDay.get(6),
  })
  check('D6 · 库存下降不在变动报表里', d6Diff.rows.length, 0)

  // D6 → D7：第二轮 5 张单都进排期，不多不少
  const d7Baseline = captureImportBaseline(
    itemsByDay.get(6),
    roundTwoPending,
    productionByDay.get(6),
  )
  const d7Diff = buildImportDiff(d7Baseline, itemsByDay.get(7), {
    at: roundTwoRange.from,
    dataDate: dateOfDay(7),
    businessDate: dateOfDay(7, 1),
    productionRows: productionByDay.get(7),
  })
  const roundTwoProducing = d7Diff.rows.filter((row) => row.kind === 'toProducing')
  check('D7 · 五色都进排期', roundTwoProducing.length, 5)
  check(
    'D7 · 每条进排期 2,160',
    roundTwoProducing.every((row) => Math.abs(row.amount - SECOND_ROUND.saleKg) < 0.01),
    true,
  )
  check(
    'D7 · 没有少下 / 多下',
    roundTwoProducing.some((row) => row.shortKg > 0 || row.extraKg > 0),
    false,
  )
  check('D7 · 没有作废', d7Diff.rows.some((row) => row.kind === 'voided'), false)

  // D7 → D8 / D8 → D9：两批分批回仓
  const d8Baseline = {
    items: new Map(itemsByDay.get(7).map((item) => [item.skuId, { ...item, pendingKg: 0 }])),
    productionRows: productionByDay.get(7),
  }
  const d8Diff = buildImportDiff(d8Baseline, itemsByDay.get(8), {
    productionRows: productionByDay.get(8),
  })
  check('D8 · 前 3 色回仓 2,160', d8Diff.summary.toStockKg, 3 * SECOND_ROUND.saleKg)
  check('D8 · 没有误作废', d8Diff.rows.some((row) => row.kind === 'voided'), false)

  const d9Baseline = {
    items: new Map(itemsByDay.get(8).map((item) => [item.skuId, { ...item, pendingKg: 0 }])),
    productionRows: productionByDay.get(8),
  }
  const d9Diff = buildImportDiff(d9Baseline, itemsByDay.get(9), {
    productionRows: productionByDay.get(9),
  })
  check('D9 · 后 2 色回仓 2,160', d9Diff.summary.toStockKg, 2 * SECOND_ROUND.saleKg)

  // —— 排序：两个阶梯 SPU 在模拟样本中排最前面 ——
  const monthlyByProduct = new Map()
  for (const [skuId, sales] of salesByDay.get(1)) {
    const product = skuId.split('|')[0]
    const months = sales.activeMonths
    const monthly = months > 0 ? sales.cumulativeCount / months : 0
    monthlyByProduct.set(product, (monthlyByProduct.get(product) ?? 0) + monthly)
  }
  const ranked = [...monthlyByProduct.entries()].sort((a, b) => b[1] - a[1])
  for (const product of [...SPUS, SPECIAL_PRODUCT]) {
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
    console.log('\n✓ 自检全部通过：演示 SKU 排在最上面，状态迁移不跳动，新老同日交替不误作废')
  }
}

/* ---------------------------------------------------------------- */
/* 七、主流程                                                        */
/* ---------------------------------------------------------------- */

const options = parseArgs(process.argv.slice(2))
const out = options.out ? resolve(process.cwd(), options.out) : DEFAULT_OUT

const catalog = buildCatalog()
const history = buildHistoryRows(catalog)
const sales = buildSaleRows(catalog)
console.log(
  `纯模拟 SKU ${catalog.length} 个 · 合成历史出库 ${history.length} 行 · 第二轮出库 ${sales.length} 行`,
)

if (existsSync(out)) {
  for (let day = 1; day <= 99; day += 1) {
    const dir = join(out, `day-${String(day).padStart(2, '0')}`)
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
}

const startedAt = Date.now()
for (let day = 1; day <= DAYS; day += 1) {
  const result = buildDay({ catalog, history, sales, day, outDir: out, first: day === 1 })
  const bytes = ['产品资料', '出码率', '出入库明细', '库存结存表', '生产排单'].reduce(
    (sum, role) => sum + statSync(join(result.dir, FILE_OF_ROLE[role])).size,
    0,
  )
  console.log(
    `day-${String(day).padStart(2, '0')}：SKU ${catalog.length} 个 · 排期 ${result.scheduleRows} 行 · ${(bytes / 1024 / 1024).toFixed(2)} MB → ${result.dir}`,
  )
}
console.log(`生成耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)} 秒`)

if (options.check) await selfCheck(catalog, out)
