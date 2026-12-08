/**
 * 日增量造数：每天一套「昨天截至」的三张分表，用来手动验证销售明细湖随日期变化
 * ==================================================================
 * 和 simulate-rolling.mjs 的区别：
 *  - 那边每天的出入库明细是「截止当天累计」，会把明细湖的累积 / 回放效果抹掉；
 *    这里每天只写**当天一天**的流水，对应真实操作「每天只导昨天」。
 *  - 那边自己造 200~1000 个 SKU；这里**以真实导出为底座**（库存结存表 / 生产排期 / 出入库明细），
 *    只在真实数据上替换 100 多个测试 SKU，所以导入后其余 2 万个 SKU 的库存、在产不会被清零。
 *
 * 用法（在 tools/demo-data 下执行）：
 *   node simulate-daily.mjs                          # 10 天，默认 11-23 ~ 12-02
 *   node simulate-daily.mjs --start 2026-11-23 --days 10
 *   node simulate-daily.mjs --skus 200 --out output/daily-10
 *   node simulate-daily.mjs --no-verify              # 跳过引擎自检
 *
 * 产物：{out}/day-01 … day-NN，每天三张可直接导入的 xlsx，文件名带日期，一天一选。
 *
 * 口径约束（从引擎里读出来的，别改回去）：
 *  - 数据日 = 排期「下单日期」最大值 → 每天必须有一行「下单日期 = 当天」的排期（脚本自己补）；
 *  - 明细上限 = min(排期数据日, 系统日 − 1)，所以数据日一律 ≤ 昨天；
 *    另外真实导出最后一天往往只有半天（12-03 实测 73 行），所以默认最后一天取系统日 − 2。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync, gunzipSync } from 'node:zlib'
import XLSX from 'xlsx'

import { runCleaning } from '../cleaning/engine.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const CLEANING = join(HERE, '..', 'cleaning')

/* ---------------------------------------------------------------- */
/* 一、参数                                                          */
/* ---------------------------------------------------------------- */

function pad(value) {
  return String(value).padStart(2, '0')
}

/** Date → 本地 YYYY-MM-DD */
function toDayKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** YYYY-MM-DD + N 天 */
function addDays(dayKey, days) {
  const [year, month, day] = dayKey.split('-').map(Number)
  return toDayKey(new Date(year, month - 1, day + days))
}

/** Excel 1900 日期序列号 */
function excelSerial(dayKey) {
  const [year, month, day] = dayKey.split('-').map(Number)
  return Math.round((Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 30)) / 86400000)
}

function dayOfCell(value) {
  if (typeof value === 'number' && value > 20000) {
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(value) * 86400000).toISOString().slice(0, 10)
  }
  const matched = String(value ?? '').match(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/)
  if (!matched) return ''
  return `${matched[1]}-${pad(matched[2])}-${pad(matched[3])}`
}

function parseArgs(argv) {
  const now = new Date()
  // 真实导出最后一天常常只有半天（12-03 实测 73 行），默认从「系统日 − 2」往前数
  const end = toDayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2))
  const options = {
    days: 10,
    start: addDays(end, -9),
    skus: 128,
    out: 'output/daily-10',
    dataDir: 'data/1203',
    verify: true,
    keep: false,
    refresh: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--start') options.start = argv[(i += 1)]
    else if (arg === '--days') options.days = Math.max(1, Number(argv[(i += 1)]) || options.days)
    else if (arg === '--skus') options.skus = Math.max(10, Number(argv[(i += 1)]) || options.skus)
    else if (arg === '--out') options.out = argv[(i += 1)] || options.out
    else if (arg === '--data-dir') options.dataDir = argv[(i += 1)] || options.dataDir
    else if (arg === '--no-verify') options.verify = false
    else if (arg === '--keep') options.keep = true
    else if (arg === '--refresh') options.refresh = true
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options.start)) throw new Error(`--start 需要 YYYY-MM-DD：${options.start}`)
  return options
}

/* ---------------------------------------------------------------- */
/* 二、固定随机                                                      */
/* ---------------------------------------------------------------- */

function createRandom(seed) {
  let state = seed >>> 0
  return function random() {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pickWeighted(random, list) {
  const total = list.reduce((sum, item) => sum + item[1], 0)
  let hit = random() * total
  for (const item of list) {
    hit -= item[1]
    if (hit <= 0) return item[0]
  }
  return list[list.length - 1][0]
}

/* ---------------------------------------------------------------- */
/* 三、读真实参考表（缓存成 gz，40MB 的明细只解析一次）              */
/* ---------------------------------------------------------------- */

function readSheetRows(file) {
  const workbook = XLSX.read(readFileSync(file), { type: 'buffer' })
  const sheet = workbook.Sheets[workbook.SheetNames[0]]
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, blankrows: false })
  const header = (rows[0] ?? []).map((cell) => String(cell ?? '').trim())
  return { header, rows: rows.slice(1).filter((row) => row.some((cell) => cell !== null && cell !== '')) }
}

function resolveDataFile(dir, matcher, label) {
  const hit = readdirSync(dir)
    .filter((name) => /\.xlsx$/i.test(name) && !name.startsWith('~$'))
    .filter(matcher)
    .sort()
  if (!hit.length) throw new Error(`${label}：${dir} 里没有匹配的文件，换导出后请更新 data 目录`)
  return join(dir, hit[hit.length - 1])
}

function loadReference({ dataDir, dayKeys, refresh }) {
  // 缓存放在被 git 忽略的 output/ 下：它只是 40MB 明细表的中间产物，不该跟着代码发布
  const cacheFile = join(HERE, 'output', '.cache', `daily10Base-${dayKeys[0]}_${dayKeys[dayKeys.length - 1]}.json.gz`)
  if (!refresh && existsSync(cacheFile)) {
    return JSON.parse(gunzipSync(readFileSync(cacheFile)).toString('utf8'))
  }

  const dir = resolve(CLEANING, dataDir)
  const productMaster = JSON.parse(readFileSync(join(CLEANING, 'cache', 'productMaster.json'), 'utf8'))
  const dict = new Set(
    productMaster.map((row) => `${String(row.品名 ?? '').trim()}|${String(row.颜色 ?? '').trim()}`),
  )

  // 1) 出入库明细：只留这 N 天的行（40MB 的表只读这一次）
  const detailSource = readSheetRows(resolveDataFile(dir, (name) => name.startsWith('出库明细表'), '出库明细表'))
  const detailHeader = detailSource.header
  const dayIndex = detailHeader.indexOf('做账日期')
  const detailByDay = {}
  for (const row of detailSource.rows) {
    const day = dayOfCell(row[dayIndex])
    if (!day || !dayKeys.includes(day)) continue
    ;(detailByDay[day] ??= []).push(row)
  }

  // 2) 库存结存：作为底座，只留能挂上产品资料的行（挂不上的导入也会被忽略）
  const stockSource = readSheetRows(resolveDataFile(dir, (name) => name.startsWith('库存结存表'), '库存结存表'))
  const stockHeader = stockSource.header
  const stockProduct = stockHeader.indexOf('品名')
  const stockColor = stockHeader.indexOf('颜色')
  const stockRows = stockSource.rows.filter((row) =>
    dict.has(`${String(row[stockProduct] ?? '').trim()}|${String(row[stockColor] ?? '').trim()}`),
  )

  // 3) 生产排期：当日快照，只留「还没回货」且能挂上产品资料的行
  const scheduleSource = readSheetRows(
    resolveDataFile(dir, (name) => /productionScheduling/i.test(name), '生产排期'),
  )
  const scheduleHeader = scheduleSource.header
  const sProduct = scheduleHeader.indexOf('品名')
  const sColor = scheduleHeader.indexOf('天鸿颜色')
  const sReturned = scheduleHeader.indexOf('回货日期')
  const scheduleRows = scheduleSource.rows.filter((row) => {
    if (String(row[sReturned] ?? '').trim() !== '') return false
    return dict.has(`${String(row[sProduct] ?? '').trim()}|${String(row[sColor] ?? '').trim()}`)
  })

  const payload = {
    days: dayKeys,
    detailHeader,
    detailByDay,
    stockHeader,
    stockRows,
    scheduleHeader,
    scheduleRows,
    source: dataDir,
  }
  mkdirSync(dirname(cacheFile), { recursive: true })
  writeFileSync(cacheFile, gzipSync(Buffer.from(JSON.stringify(payload), 'utf8')))
  return payload
}

/* ---------------------------------------------------------------- */
/* 四、测试 SKU 目录（取自系统字典，保证能挂上产品资料）             */
/* ---------------------------------------------------------------- */

const CUSTOMERS = [
  ['杭州锦程布行', 12],
  ['苏州驰萌布行', 9],
  ['郑州群厚贸易', 8],
  ['深圳凤聪布行', 7],
  ['北京群江纺织', 6],
  ['广州汇美布业', 5],
  ['绍兴柯桥档口', 4],
  ['东莞恒盛面料', 3],
  ['佛山南海布行', 3],
  ['南通家纺城', 2],
  ['青岛锦纶贸易', 2],
  ['义乌小商品批发', 1],
]
// 第 7 天才出现的新客户：用来观察「累计客户 / 客户CR5率」随导入日期变化
const NEW_CUSTOMERS = [
  ['成都新元纺织', 6],
  ['泉州海丝布业', 4],
]

const FACTORIES = ['连江治建霞', '福清长福', '连江东禾晟', '石狮鸿盛']
// 月均出库笔数 → 模式分布（多数是尾货 / 按量，少数热销）
const BANDS = [
  { rows: 1, weight: 3 },
  { rows: 3, weight: 3 },
  { rows: 8, weight: 2 },
  { rows: 16, weight: 1 },
  { rows: 30, weight: 1 },
]

function buildCatalog({ skus: wanted, random }) {
  const productMaster = JSON.parse(readFileSync(join(CLEANING, 'cache', 'productMaster.json'), 'utf8'))
  const rates = JSON.parse(readFileSync(join(CLEANING, 'cache', 'rates.json'), 'utf8'))
  const rateByProduct = new Map(rates.map((row) => [String(row.品名 ?? '').trim(), Number(row.出码率)]))

  const groups = new Map()
  for (const row of productMaster) {
    const product = String(row.品名 ?? '').trim()
    const color = String(row.颜色 ?? '').trim()
    const unit = String(row.单位 ?? '').trim()
    if (!product || !color) continue
    if (unit !== '码' && unit !== '公斤') continue
    // 码单位必须有出码率，否则引擎会把整行剔除
    if (unit === '码' && !(rateByProduct.get(product) > 0)) continue
    const group = groups.get(product) ?? {
      product,
      unit,
      treeCategory: String(row.树形分类 ?? '').trim(),
      colors: [],
    }
    if (group.unit !== unit) continue
    group.colors.push(color)
    groups.set(product, group)
  }

  const all = [...groups.values()]
  const codeGroups = all.filter((group) => group.unit === '码' && group.colors.length >= 4)
  const kgGroups = all.filter((group) => group.unit === '公斤' && group.colors.length >= 4)
  // 固定种子打乱，保证每次生成同一批 SKU
  const shuffle = (list) => [...list].sort(() => random() - 0.5)

  const makeSku = (group, color) => ({
    product: group.product,
    color,
    unit: group.unit,
    treeCategory: group.treeCategory,
    rate: group.unit === '码' ? rateByProduct.get(group.product) : 1,
    // 码：1 条 = 100 码；公斤：1 条 = 20 公斤（与引擎「累积条数」的换算一致）
    unitPerBar: group.unit === '码' ? 100 : 20,
    rowsPerMonth: pickWeighted(random, BANDS.map((band) => [band.rows, band.weight])),
    barMin: 1 + Math.floor(random() * 2),
    barMax: 2 + Math.floor(random() * 3),
    stockKg: 0,
  })

  // 每个品名给 4~6 个颜色：品名父行聚合、分单人员那几列才看得出效果
  const skus = []
  const takeFrom = (list, target, maxProducts) => {
    const pool = shuffle(list)
    const chosen = pool.slice(0, maxProducts)
    const perGroup = Math.max(1, Math.ceil(target / Math.max(1, chosen.length)))
    let taken = 0
    for (let round = 0; round < perGroup && taken < target; round += 1) {
      for (const group of chosen) {
        const color = group.colors[round]
        if (!color) continue
        skus.push(makeSku(group, color))
        taken += 1
        if (taken >= target) break
      }
    }
    for (const group of pool) {
      if (taken >= target) break
      if (chosen.includes(group)) continue
      for (const color of group.colors) {
        if (taken >= target) break
        skus.push(makeSku(group, color))
        taken += 1
      }
    }
    return taken
  }

  // 公斤品名只有 79 个，先按四分之一填，剩下的用码补满
  takeFrom(kgGroups, Math.round(wanted / 4), Math.max(2, Math.round(wanted / 16)))
  takeFrom(codeGroups, wanted - skus.length, Math.max(4, Math.round((wanted * 3) / 4 / 4)))
  return skus.slice(0, wanted)
}

/* ---------------------------------------------------------------- */
/* 五、逐日编排                                                      */
/* ---------------------------------------------------------------- */

function unitsToKg(units, sku) {
  return sku.unit === '码' ? units / sku.rate : units
}

function kgToUnits(kg, sku) {
  return Math.round(sku.unit === '码' ? kg * sku.rate : kg)
}

function monthlyKgOf(sku) {
  const avgBars = (sku.barMin + sku.barMax) / 2
  return Math.round(unitsToKg(sku.rowsPerMonth * avgBars * sku.unitPerBar, sku) * 10) / 10
}

function buildTimeline({ skus, dayKeys, random }) {
  for (const sku of skus) sku.monthlyKg = monthlyKgOf(sku)

  const orders = []
  const daysPlan = []
  let orderSeq = 0
  let docSeq = 0

  const nextDoc = () => (docSeq += 1)

  const detailRow = (sku, day, seq, barCount, pool = CUSTOMERS) => [
    day.slice(0, 7).replace('-', '/'),
    excelSerial(day),
    `BD-${day.replace(/-/g, '')}-${String(seq).padStart(4, '0')}`,
    excelSerial(day) + 0.4,
    '销售单',
    sku.product,
    sku.color,
    sku.unit,
    '',
    '',
    barCount,
    barCount * sku.unitPerBar,
    pickWeighted(random, pool),
    '模拟日增量',
  ]

  const inboundRow = (order, day, units, seq) => [
    day.slice(0, 7).replace('-', '/'),
    excelSerial(day),
    `RK-${day.replace(/-/g, '')}-${String(seq).padStart(4, '0')}`,
    excelSerial(day) + 0.5,
    '生产入库',
    order.sku.product,
    order.sku.color,
    order.sku.unit,
    Math.round(units / order.sku.unitPerBar),
    units,
    0,
    0,
    '',
    '模拟日增量',
  ]

  for (let index = 0; index < dayKeys.length; index += 1) {
    const day = dayKeys[index]
    const salesRows = []
    const returnRows = []
    const events = []
    const soldKg = new Map()
    const returnedKg = new Map()

    // 1) 回货：排期快照里消失 + 明细多一条「生产入库」
    for (const order of orders) {
      if (order.returnDay !== day) continue
      order.returned = true
      const units = kgToUnits(order.kg, order.sku)
      returnedKg.set(order.sku, (returnedKg.get(order.sku) ?? 0) + order.kg)
      returnRows.push(inboundRow(order, day, units, nextDoc()))
      events.push(`回货 ${order.sku.product}/${order.sku.color} ${order.kg}kg`)
    }

    // 2) 当天出库：按「月均笔数 ÷ 30」的概率抽
    for (const sku of skus) {
      if (random() >= Math.min(0.85, sku.rowsPerMonth / 30)) continue
      const barCount = sku.barMin + Math.floor(random() * (sku.barMax - sku.barMin + 1))
      const kg = unitsToKg(barCount * sku.unitPerBar, sku)
      soldKg.set(sku, (soldKg.get(sku) ?? 0) + kg)
      const pool = index >= 6 ? [...CUSTOMERS, ...NEW_CUSTOMERS] : CUSTOMERS
      salesRows.push(detailRow(sku, day, nextDoc(), barCount, pool))
    }

    // 3) 当天下单：保证排期里有一行「下单日期 = 当天」，数据日才等于当天
    const orderCount = 2 + Math.floor(random() * 2)
    for (let i = 0; i < orderCount; i += 1) {
      const sku = skus[Math.floor(random() * skus.length)]
      if (!sku) continue
      orderSeq += 1
      const kg = Math.max(50, Math.round(sku.monthlyKg * (0.4 + random() * 0.8)))
      const order = {
        seq: orderSeq,
        sku,
        kg,
        orderDay: day,
        inboundDay: addDays(day, 1),
        returnDay: addDays(day, 2 + Math.floor(random() * 3)),
        factory: FACTORIES[Math.floor(random() * FACTORIES.length)],
        cardNo: `A${day.replace(/-/g, '').slice(2)}${pad(orderSeq)}`,
        returned: false,
      }
      orders.push(order)
      events.push(`下单 ${sku.product}/${sku.color} ${kg}kg（${order.returnDay} 回货）`)
    }

    daysPlan.push({
      index: index + 1,
      day,
      businessDay: addDays(day, 1),
      salesRows,
      returnRows,
      soldKg,
      returnedKg,
      activeOrders: orders.filter((order) => !order.returned),
      events,
    })
  }

  return daysPlan
}

/* ---------------------------------------------------------------- */
/* 六、库存倒推（终点对齐真实结存，保证和真实数据接得上）            */
/* ---------------------------------------------------------------- */

function applyStockChain({ skus, plans, reference, random }) {
  // 真实结存里这个 SKU 的数量 → 公斤；找不到就给一个「一个月销量」兜底
  const stockIndex = reference.stockHeader.indexOf('数量')
  const productIndex = reference.stockHeader.indexOf('品名')
  const colorIndex = reference.stockHeader.indexOf('颜色')
  const realStock = new Map()
  for (const row of reference.stockRows) {
    const key = `${String(row[productIndex] ?? '').trim()}|${String(row[colorIndex] ?? '').trim()}`
    const qty = Number(row[stockIndex])
    if (Number.isFinite(qty)) realStock.set(key, qty)
  }

  for (const sku of skus) {
    const qty = realStock.get(`${sku.product}|${sku.color}`)
    sku.endStockKg = Number.isFinite(qty)
      ? Math.round(unitsToKg(qty, sku) * 10) / 10
      : Math.round(sku.monthlyKg * (0.6 + random() * 1.2) * 10) / 10
  }

  // 从最后一天往前推：前一天收盘 = 当天收盘 + 当天卖出 − 当天回货
  let closing = new Map(skus.map((sku) => [sku, sku.endStockKg]))
  for (let i = plans.length - 1; i >= 0; i -= 1) {
    const plan = plans[i]
    plan.stock = skus.map((sku) => ({ sku, kg: Math.max(0, Math.round(closing.get(sku) * 10) / 10) }))
    const previous = new Map(closing)
    for (const sku of skus) {
      const next = closing.get(sku) + (plan.soldKg.get(sku) ?? 0) - (plan.returnedKg.get(sku) ?? 0)
      previous.set(sku, Math.max(0, next))
    }
    closing = previous
  }
}

/* ---------------------------------------------------------------- */
/* 七、落盘                                                          */
/* ---------------------------------------------------------------- */

function writeSheet(dir, fileName, header, rows) {
  const sheet = XLSX.utils.aoa_to_sheet([header, ...rows])
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, sheet, 'Sheet1')
  // 共享字符串表 + 压缩：库存表 1.8 万行，不开会膨胀到 7MB（真实导出只有 1.3MB）
  XLSX.writeFile(book, join(dir, fileName), { bookSST: true, compression: true })
}

function writeDay(dir, plan, { reference, skuSet }) {
  mkdirSync(dir, { recursive: true })
  const suffix = plan.day.replace(/-/g, '')

  // 明细 = 真实当天流水（剔掉被替换的测试 SKU）+ 造出来的测试 SKU 流水
  const detailHeader = reference.detailHeader
  const productIndex = detailHeader.indexOf('品名')
  const colorIndex = detailHeader.indexOf('颜色')
  const dayIndex = detailHeader.indexOf('做账日期')
  const realRows = (reference.detailByDay[plan.day] ?? []).filter((row) => {
    if (dayOfCell(row[dayIndex]) !== plan.day) return false
    return !skuSet.has(`${String(row[productIndex] ?? '').trim()}|${String(row[colorIndex] ?? '').trim()}`)
  })
  const detailRows = [...realRows, ...plan.salesRows, ...plan.returnRows]
  writeSheet(dir, `出库明细表_${suffix}.xlsx`, detailHeader, detailRows)

  // 库存 = 真实结存表（底座）+ 测试 SKU 按当日模拟值覆盖
  const stockHeader = reference.stockHeader
  const sProduct = stockHeader.indexOf('品名')
  const sColor = stockHeader.indexOf('颜色')
  const sQty = stockHeader.indexOf('数量')
  const sBars = stockHeader.indexOf('条数')
  const stockByKey = new Map(plan.stock.map((entry) => [`${entry.sku.product}|${entry.sku.color}`, entry]))
  const seen = new Set()
  const stockRows = reference.stockRows.map((row) => {
    const key = `${String(row[sProduct] ?? '').trim()}|${String(row[sColor] ?? '').trim()}`
    const entry = stockByKey.get(key)
    if (!entry) return row
    seen.add(key)
    const next = [...row]
    const units = kgToUnits(entry.kg, entry.sku)
    next[sQty] = units
    if (sBars >= 0) next[sBars] = Math.round(units / entry.sku.unitPerBar)
    return next
  })
  for (const entry of plan.stock) {
    const key = `${entry.sku.product}|${entry.sku.color}`
    if (seen.has(key)) continue
    const units = kgToUnits(entry.kg, entry.sku)
    const row = new Array(stockHeader.length).fill('')
    row[sProduct] = entry.sku.product
    row[sColor] = entry.sku.color
    if (stockHeader.includes('树形分类')) row[stockHeader.indexOf('树形分类')] = entry.sku.treeCategory
    if (stockHeader.includes('单位')) row[stockHeader.indexOf('单位')] = entry.sku.unit
    row[sQty] = units
    if (sBars >= 0) row[sBars] = Math.round(units / entry.sku.unitPerBar)
    stockRows.push(row)
  }
  writeSheet(dir, `库存结存表${suffix}.xlsx`, stockHeader, stockRows)

  // 排期 = 真实快照里「下单日期 ≤ 当天」的行 + 测试 SKU 当天还在产的行
  const scheduleHeader = reference.scheduleHeader
  const scOrder = scheduleHeader.indexOf('下单日期')
  const kept = reference.scheduleRows.filter((row) => {
    const orderDay = dayOfCell(row[scOrder])
    return !orderDay || orderDay <= plan.day
  })
  const synthetic = plan.activeOrders.map((order) => {
    const row = new Array(scheduleHeader.length).fill('')
    row[scheduleHeader.indexOf('供应商')] = '模拟供应商'
    row[scOrder] = order.orderDay
    row[scheduleHeader.indexOf('进仓日期')] = order.inboundDay
    row[scheduleHeader.indexOf('缸号')] = `GH${order.seq}`
    row[scheduleHeader.indexOf('生产卡号')] = order.cardNo
    row[scheduleHeader.indexOf('染厂名称')] = order.factory
    row[scheduleHeader.indexOf('品名')] = order.sku.product
    row[scheduleHeader.indexOf('天鸿颜色')] = order.sku.color
    row[scheduleHeader.indexOf('跟单人')] = '生产-模拟'
    row[scheduleHeader.indexOf('实际胚布用量')] = order.kg
    return row
  })
  const scheduleRows = [...kept, ...synthetic]
  writeSheet(dir, `生产排期Scheduling_${suffix}.xlsx`, scheduleHeader, scheduleRows)

  return {
    detailRows: detailRows.length,
    realRows: realRows.length,
    stockRows: stockRows.length,
    scheduleRows: scheduleRows.length,
    scheduleReal: kept.length,
  }
}

/* ---------------------------------------------------------------- */
/* 八、引擎自检：数据日对不对、行能不能挂上产品资料                  */
/* ---------------------------------------------------------------- */

function readRecordsFor(file) {
  const { header, rows } = readSheetRows(file)
  return { header, records: rows.map((cells) => Object.fromEntries(header.map((field, i) => [field, cells[i] ?? null]))) }
}

async function verifyDay(dir, expectedDay, dictionary) {
  const files = {
    出入库明细: `出库明细表_${expectedDay.replace(/-/g, '')}.xlsx`,
    库存结存表: `库存结存表${expectedDay.replace(/-/g, '')}.xlsx`,
    生产排单: `生产排期Scheduling_${expectedDay.replace(/-/g, '')}.xlsx`,
  }
  const parsed = new Map()
  for (const [label, name] of Object.entries(files)) {
    const file = join(dir, name)
    if (!existsSync(file)) throw new Error(`缺少产物：${file}`)
    parsed.set(label, readRecordsFor(file).records)
  }

  const result = await runCleaning({
    readRecords: (source, fields, handle) => {
      for (const row of dictionary[source.label] ?? parsed.get(source.label) ?? []) handle(row)
    },
  })

  if (result.dataDate !== expectedDay) {
    throw new Error(`${dir} 数据日 ${result.dataDate} ≠ ${expectedDay}（排期「下单日期」没盖到当天？）`)
  }
  const total = result.tables['总表']
  const sales = result.tables['销售表']
  const stockIndex = total.columns.indexOf('在仓库存')
  const factorIndex = total.columns.indexOf('公斤系数')
  const salesIndex = sales.columns.indexOf('累积销量')
  const inventoryKg = total.rows.reduce((sum, row) => {
    const factor = Number(row[factorIndex] ?? 0)
    return sum + Number(row[stockIndex] ?? 0) * (Number.isFinite(factor) ? factor : 0)
  }, 0)
  const productionIndex = total.columns.indexOf('生产中')
  const productionKg = total.rows.reduce((sum, row) => sum + Number(row[productionIndex] ?? 0), 0)
  return {
    dataDate: result.dataDate,
    salesDataDate: result.salesDataDate,
    totalRows: total.rows.length,
    salesRows: sales.rows.filter((row) => Number(row[salesIndex] ?? 0) > 0).length,
    inventoryKg: Math.round(inventoryKg),
    productionKg: Math.round(productionKg),
  }
}

/* ---------------------------------------------------------------- */
/* 九、主流程                                                        */
/* ---------------------------------------------------------------- */

function formatKg(value) {
  return Math.round(value).toLocaleString('zh-CN')
}

function buildReadme({ dayKeys, skus, summary }) {
  const lines = []
  lines.push(`# 日增量造数（${dayKeys.length} 天）`)
  lines.push('')
  lines.push(
    `> 数据日 ${dayKeys[0]} … ${dayKeys[dayKeys.length - 1]}。每天三张：出库明细表 / 库存结存表 / 生产排期Scheduling。`,
  )
  lines.push('> 明细只含当天一天，对应「每天只导昨天」；产品资料与出码率走系统字典，不用选。')
  lines.push('')
  lines.push(
    `底座是 \`tools/cleaning/data/1203\` 的真实导出：库存结存、生产排期、其余 SKU 的当日流水都保持原样，只把 **${skus.length} 个测试 SKU**（码 ${skus.filter((s) => s.unit === '码').length} / 公斤 ${skus.filter((s) => s.unit === '公斤').length}）替换成模拟值。所以导入后主面板不会因为缺库存而整体失真。`,
  )
  lines.push('')
  lines.push('## 操作顺序')
  lines.push('')
  lines.push('主面板「导入分表」→ 选中某一天的 3 个文件（**不要跨天混选**）→ 清洗后直接写入 → 看页头「销售表」胶囊、销售表、主面板。')
  lines.push('')
  lines.push('| 目录 | 数据日 | 业务日 | 明细行（真实 + 模拟） | 在产行（真实 + 模拟） | 当日动作 |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const plan of summary) {
    lines.push(
      `| day-${String(plan.index).padStart(2, '0')} | ${plan.day} | ${plan.businessDay} | ${plan.counts.detailRows}（${plan.counts.realRows} + ${plan.counts.detailRows - plan.counts.realRows}） | ${plan.counts.scheduleRows}（${plan.counts.scheduleReal} + ${plan.counts.scheduleRows - plan.counts.scheduleReal}） | ${plan.events.slice(0, 2).join('；') || '—'} |`,
    )
  }
  lines.push('')
  lines.push('## 每天应该看到什么')
  lines.push('')
  lines.push('- 页头「销售表」胶囊：`补入 1 天 / 覆盖 1 天`（这些日期内置种子里本来就有，所以是整天替换，不是新增区间）。')
  lines.push('- 销售表：`11月 / 12月` 的条数、销量、客户数、客户CR5率只在这 128 个 SKU 上变；第 7 天起多了两个新客户，`累计客户` 会跳一格。')
  lines.push(
    `- 主面板：业务日跟着数据日走（${summary[0].businessDay} → ${summary[summary.length - 1].businessDay}）；这 ${skus.length} 个 SKU 的 \`在仓库存\`、\`周销量\`、\`需安排\` 逐日变化，其余 SKU 不变。`,
  )
  lines.push('- 采购下单页：默认筛选范围按业务日；排期里出现的新批次可以在「下单历史 / 生产状态」里看到。')
  lines.push('')
  lines.push('## 说明')
  lines.push('')
  lines.push(
    '- 重导同一天 = 整天替换，结果不变（幂等）；导入较旧的一天会把业务日拉回那天，但湖里更晚的天不会被删除，重新导入 day-' +
      String(dayKeys.length).padStart(2, '0') +
      ' 即可回到最新业务日。',
  )
  const lastDay = dayKeys[dayKeys.length - 1]
  const systemDay = toDayKey(new Date())
  const yesterday = addDays(systemDay, -1)
  if (lastDay < yesterday) {
    lines.push(
      `- 整段都落在「系统日 − 1」以内（今天 ${systemDay}，上限 ${yesterday}），所以不会被引擎当成半成品天剔除；12-03 那天真实导出只有 73 行半天流水，内置明细湖也没收，所以默认从 12-02 往前数完整天。`,
    )
  } else {
    lines.push(
      `- 最后一天 ${lastDay} 正好等于「系统日 − 1」（今天 ${systemDay}）：那天真实导出只有半天流水，所以明细行数会明显偏少 —— 引擎口径里的「半成品天」只是因为它 ≤ 系统日 − 1 才没被剔除。`,
    )
  }
  lines.push(
    '- 想看湖区间「往前长」：换成最后一天是 12-03 的那套（`node simulate-daily.mjs --start 2026-11-24 --days 10 --out output/daily-10-to-1203`）。导入后页头胶囊会从 `销售表缺 1 天，去补导` 变成 `销售表已完备 ✓`。',
  )
  return `${lines.join('\n')}\n`
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const random = createRandom(20261204)
  const dayKeys = Array.from({ length: options.days }, (_, i) => addDays(options.start, i))
  const outDir = resolve(HERE, options.out)
  if (existsSync(outDir) && !options.keep) rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })

  console.log(`读取真实参考表（首次会解析 40MB 明细表，之后走缓存）…`)
  const reference = loadReference({ dataDir: options.dataDir, dayKeys, refresh: options.refresh })

  const skus = buildCatalog({ skus: options.skus, random })
  const skuSet = new Set(skus.map((sku) => `${sku.product}|${sku.color}`))
  const plans = buildTimeline({ skus, dayKeys, random })
  applyStockChain({ skus, plans, reference, random })

  console.log(`数据日：${dayKeys[0]} … ${dayKeys[dayKeys.length - 1]}，共 ${dayKeys.length} 天`)
  console.log(`测试 SKU：${skus.length} 个（码 ${skus.filter((s) => s.unit === '码').length} / 公斤 ${skus.filter((s) => s.unit === '公斤').length}）`)
  console.log('')

  const summary = plans.map((plan) => {
    const dir = join(outDir, `day-${String(plan.index).padStart(2, '0')}`)
    const counts = writeDay(dir, plan, { reference, skuSet })
    const soldkg = [...plan.soldKg.values()].reduce((sum, kg) => sum + kg, 0)
    const backkg = [...plan.returnedKg.values()].reduce((sum, kg) => sum + kg, 0)
    console.log(
      `day-${String(plan.index).padStart(2, '0')}  数据日 ${plan.day} → 业务日 ${plan.businessDay}  明细 ${counts.detailRows} 行（真实 ${counts.realRows} + 模拟 ${counts.detailRows - counts.realRows}，出库 ${formatKg(soldkg)}kg / 回货 ${formatKg(backkg)}kg）  在产 ${counts.scheduleRows} 行  库存 ${counts.stockRows} 行`,
    )
    if (plan.events.length) console.log(`        ${plan.events.slice(0, 3).join('；')}`)
    return { ...plan, dir, counts }
  })

  if (options.verify) {
    const dictionary = {
      产品资料: JSON.parse(readFileSync(join(CLEANING, 'cache', 'productMaster.json'), 'utf8')),
      出码率: JSON.parse(readFileSync(join(CLEANING, 'cache', 'rates.json'), 'utf8')),
    }
    console.log('\n引擎自检：')
    for (const plan of summary) {
      const cell = await verifyDay(plan.dir, plan.day, dictionary)
      console.log(
        `day-${String(plan.index).padStart(2, '0')}  ✓ 数据日 ${cell.dataDate}  销售截止 ${cell.salesDataDate}  总表 ${cell.totalRows} 行（有销量 ${cell.salesRows}）  在仓 ${formatKg(cell.inventoryKg)}kg  生产中 ${formatKg(cell.productionKg)}kg`,
      )
    }
  }

  writeFileSync(join(outDir, 'README.md'), buildReadme({ dayKeys, skus, summary }), 'utf8')
  console.log(`\n输出目录：${outDir}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
