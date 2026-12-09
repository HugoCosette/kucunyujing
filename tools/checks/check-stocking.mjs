// 备货口径自检：直接读 src/stocking/config.json 里当前启用的方案，
// 用固定的样例 SKU 跑一遍「模式判定 → 加权月销量 → 三档库存 → 预警灯 → 建议需安排」，
// 逐项与手算值比对；任何一项不符就以非零码退出，改完口径可以一键回归。
//
// 用法：node tools/checks/check-stocking.mjs（任意目录执行均可）
//
// 样例的库存一律按「公斤」给：码单位用 kgFactor = 1 / 出码率 换算（与清洗口径一致）。

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  createEvaluator,
  evaluateItem,
  resolveBaseMonthIndex,
  weightedMonthlySales,
} from '../../src/stocking/engine.js'
import { computeGrowthRate, isGrowthZeroHit, resolveGrowthMonths } from '../../src/stocking/scoring.js'
import { getActiveProfile, normalizeProfileFile, validateConfig } from '../../src/stocking/validate.js'
import { calculateInventoryRow, getSuggestedPlanned } from '../../src/utils/inventory.js'
import { reconcileSku } from '../../src/purchase/inTransit.js'
import { buildOrderIndex, pendingOrderTotalsOf } from '../../src/purchase/resolve.js'

const CONFIG_PATH = fileURLToPath(new URL('../../src/stocking/config.json', import.meta.url))

const failures = []
function record(ok, message) {
  if (!ok) failures.push(message)
  return ok
}

// 浮点比较：公斤 / 天数一律留 0.01 的容差。
function near(label, actual, expected, tolerance = 0.01) {
  const ok = Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
  return record(ok, `${label}：期望 ${expected}，实际 ${actual}`)
}

function same(label, actual, expected) {
  return record(actual === expected, `${label}：期望 ${expected}，实际 ${actual}`)
}

// 演示行：12 个月销量都等于 monthlyKg；动销月份按是否有销量给。
function makeSku({
  skuId,
  monthlyAvg,
  monthlyKg,
  category = '黑白',
  kgFactor = 1,
  stock = 0,
  customers = 3,
}) {
  return {
    skuId,
    product: `${skuId}品名`,
    color: `${skuId}色`,
    category,
    treeCategory: '',
    monthlyAvgCount: monthlyAvg,
    monthSales: new Array(12).fill(monthlyKg),
    monthCounts: new Array(12).fill(0),
    activeMonths: monthlyAvg > 0 ? 12 : 0,
    activeCustomers: customers,
    cumulativeCount: 0,
    cumulativeSales: monthlyAvg * 12,
    totalOrders: 0,
    kgFactor,
    warehouseStock: stock,
    producing: 0,
    turnoverIn: 0,
    totalOutbound: 0,
    planned: null,
  }
}

// —— 配置 ——
const profileFile = normalizeProfileFile(JSON.parse(readFileSync(CONFIG_PATH, 'utf8')))
const activeProfile = getActiveProfile(profileFile)
const config = activeProfile.config

console.log(`配置方案：${activeProfile.name}（${activeProfile.id}）`)
const validation = validateConfig(config)
console.log(
  `校验：ok=${validation.ok}，errors=${validation.errors.length}，warnings=${validation.warnings.length}`,
)
record(
  validation.ok,
  `配置校验未通过：${validation.errors.map((error) => error.message).join('；')}`,
)
for (const warning of validation.warnings) console.log(`  ⚠ ${warning.message}`)

console.log('\n模式（顺序即判定优先级）')
const modes = config.strategies?.[0]?.modes ?? []
for (const mode of modes) {
  const range =
    mode.range.from === null && mode.range.to === null
      ? '不限'
      : `${mode.range.from ?? '-∞'} ~ ${mode.range.to ?? '+∞'}`
  const comparison = mode.participates
    ? mode.metric === 'days'
      ? '按日库销比（天）'
      : '按公斤库存'
    : '不参与'
  console.log(`  ${String(mode.name).padEnd(4)} 月均 ${range.padEnd(14)} ${comparison}`)
}

const weights = config.salesWindow?.weights ?? []
console.log(
  `\n销量权重：${weights
    .map((entry) => `近 ${entry.months} 个月 ${Math.round(entry.weight * 100)}%`)
    .join(' + ')}`,
)

// —— 加权月销量：缺失月份按 0（样例里只有最后一个月有 30 公斤）——
{
  const counts = new Array(12).fill(0)
  counts[11] = 30
  const monthlyMean = (months) => {
    let sum = 0
    for (let offset = 0; offset < months; offset += 1) sum += counts[11 - offset] ?? 0
    return sum / months
  }
  const expected = weights.reduce(
    (sum, entry) => sum + entry.weight * monthlyMean(entry.months),
    0,
  )
  near('加权月销量（基准月 = 最后一个完整月）', weightedMonthlySales(counts, 11, weights), expected)
  near('加权月销量（基准月缺省 → 最后一个桶）', weightedMonthlySales(counts, null, weights), expected)
}

// —— 滚动月桶：跨年窗口不被截断，环比跨年也能取到数 ——
{
  const monthKeys = [
    '2025-12',
    '2026-01',
    '2026-02',
    '2026-03',
    '2026-04',
    '2026-05',
    '2026-06',
    '2026-07',
    '2026-08',
    '2026-09',
    '2026-10',
    '2026-11',
  ]
  same('基准月下标（数据截止 11-30 → 11 月）', resolveBaseMonthIndex(monthKeys, '2026-11-30'), 11)
  same('基准月下标（数据截止 12-01 → 退回 11 月）', resolveBaseMonthIndex(monthKeys, '2026-12-01'), 11)

  // 只在 2025-12 卖过 6 公斤：近 12 个月必须算进这 6 公斤，不能因为跨年丢掉
  const counts = new Array(12).fill(0)
  counts[0] = 6
  const expected = weights.reduce(
    (sum, entry) => sum + entry.weight * (entry.months >= 12 ? 6 / 12 : 0),
    0,
  )
  near('加权月销量（12 个月前的销量计入近 12 个月）', weightedMonthlySales(counts, 11, weights), expected)

  // 业务日 2027-01-05（< 26 号）→ 2026-12 vs 2026-11，跨年不能判「无数据」
  const lastYearKeys = Array.from(
    { length: 12 },
    (_, index) => `2026-${String(index + 1).padStart(2, '0')}`,
  )
  same(
    '环比取月（2027-01-05）',
    JSON.stringify(resolveGrowthMonths('2027-01-05')),
    JSON.stringify({ current: '2026-12', previous: '2026-11' }),
  )
  same(
    '环比取月（2026-12-27）',
    JSON.stringify(resolveGrowthMonths('2026-12-27')),
    JSON.stringify({ current: '2026-12', previous: '2026-11' }),
  )
  const dec = new Array(12).fill(0)
  dec[10] = 40
  dec[11] = 50
  near('环比（跨年 12 月 vs 11 月）', computeGrowthRate(lastYearKeys, dec, '2027-01-05'), 25)

  // 任一月销量为 0 → 环比没有比较基础：数值记 0 占位、标记高风险（不再出现 +100% 或「无数据」）
  const zeroPrev = new Array(12).fill(0)
  zeroPrev[11] = 50
  near('环比（上月为 0）按 0 占位', computeGrowthRate(lastYearKeys, zeroPrev, '2027-01-05'), 0)
  same('环比（上月为 0）判零值', isGrowthZeroHit(lastYearKeys, zeroPrev, '2027-01-05'), true)
  same(
    '环比（两月都为 0）判零值',
    isGrowthZeroHit(lastYearKeys, new Array(12).fill(0), '2027-01-05'),
    true,
  )
  same('环比（两月都非 0）不判零值', isGrowthZeroHit(lastYearKeys, dec, '2027-01-05'), false)
}

// —— 样例 SKU ——
// 码单位：出码率 24 → kgFactor = 1/24；1440 码 = 60 公斤。
const hotCode = makeSku({ skuId: 'hot-code', monthlyAvg: 50, monthlyKg: 50, kgFactor: 1 / 24, stock: 1440 })
const normalKg = makeSku({ skuId: 'normal-kg', monthlyAvg: 15, monthlyKg: 15, stock: 10 })
// 同一形态、库存不同：用来锁住「绿区上沿 = 峰值」的两侧（40 天在绿、50 天超峰）。
const normalOverKg = makeSku({ skuId: 'normal-over', monthlyAvg: 15, monthlyKg: 15, stock: 20 })
const normalPeakKg = makeSku({ skuId: 'normal-peak', monthlyAvg: 15, monthlyKg: 15, stock: 25 })
const bulkKg = makeSku({ skuId: 'bulk-kg', monthlyAvg: 5, monthlyKg: 5, stock: 50 })
const tailKg = makeSku({ skuId: 'tail-kg', monthlyAvg: 1, monthlyKg: 1, stock: 20 })
const slowKg = makeSku({ skuId: 'slow-kg', monthlyAvg: 0, monthlyKg: 0, stock: 0 })
const exclusiveKg = makeSku({
  skuId: 'hot-exclusive',
  monthlyAvg: 50,
  monthlyKg: 50,
  stock: 60,
  customers: 1,
})
const noFactorKg = makeSku({
  skuId: 'no-kg-factor',
  monthlyAvg: 50,
  monthlyKg: 50,
  kgFactor: null,
  stock: 3000,
})
const manualCustomKg = makeSku({ skuId: 'manual-custom', monthlyAvg: 15, monthlyKg: 15, stock: 50 })
const manualOrderKg = makeSku({ skuId: 'manual-order', monthlyAvg: 15, monthlyKg: 15, stock: 50 })

const allSkus = [hotCode, normalKg, bulkKg, tailKg, slowKg, exclusiveKg, noFactorKg]
// 样例都是 12 个满月（每月都有销量）：基准月 = 最后一个桶
const baseIndex = 11
same('基准月下标（12 个满月）', baseIndex, 11)

const evaluator = createEvaluator(config, { baseIndex })

// 期望值按「当前启用的方案」手算；改模式区间 / 系数后这里的数字要一起更新，
// 这正是自检要拦住的漂移：口径变了，预期却没跟着改就会被判失败。
const cases = [
  {
    label: '热销·码单位',
    sku: hotCode,
    modeKey: 'hot',
    tone: 'green',
    urgencyText: '无需补货',
    daysOfStock: 36,
    redLineStock: 33.33,
    normalStock: 66.67,
    peakStock: 100,
    suggested: 7,
  },
  {
    label: '常规·公斤',
    sku: normalKg,
    modeKey: 'normal',
    tone: 'yellow',
    urgencyText: '常规补货',
    daysOfStock: 20,
    redLineStock: 7.5,
    normalStock: 15,
    peakStock: 22.5,
    suggested: 5,
  },
  {
    // 绿区上沿是峰值：日库销比 40 天已超「正常 × 120%」（36 天）但没到峰值 45 天 ——
    // 这是加需安排后最容易踩的右段，必须保持「无需补货」，不能退回黄的「常规补货」。
    label: '常规·偏多',
    sku: normalOverKg,
    modeKey: 'normal',
    tone: 'green',
    urgencyText: '无需补货',
    daysOfStock: 40,
    redLineStock: 7.5,
    normalStock: 15,
    peakStock: 22.5,
    suggested: 0,
  },
  {
    label: '常规·超峰',
    sku: normalPeakKg,
    modeKey: 'normal',
    tone: 'purple',
    urgencyText: '降低库存',
    daysOfStock: 50,
    redLineStock: 7.5,
    normalStock: 15,
    peakStock: 22.5,
    suggested: 0,
  },
  {
    label: '按量·公斤',
    sku: bulkKg,
    modeKey: 'bulk',
    tone: 'yellow',
    urgencyText: '常规补货',
    daysOfStock: 50,
    redLineStock: 40,
    normalStock: 80,
    peakStock: 200,
    suggested: 30,
  },
  {
    label: '尾货',
    sku: tailKg,
    modeKey: 'tail',
    tone: 'unavailable',
    urgencyText: '不参与',
    participates: false,
    suggested: 0,
  },
  {
    label: '滞销',
    sku: slowKg,
    modeKey: 'slow',
    tone: 'unavailable',
    urgencyText: '不参与',
    participates: false,
    suggested: 0,
  },
  {
    label: '专属品',
    sku: exclusiveKg,
    // 专属品口径上挂在手动「订单货模式」上（不计预警、不评分），autoModeKey 仍记热销做统计归因。
    modeKey: 'manual-order',
    tone: 'unavailable',
    urgencyText: '订单货',
    participates: false,
    excluded: true,
    suggested: 0,
  },
  {
    label: '缺出码率',
    sku: noFactorKg,
    modeKey: 'hot',
    tone: 'unavailable',
    urgencyText: '模式缺省',
    strategyIssueShort: '缺出码率',
    suggested: 0,
  },
]

console.log('\n样例评估')
console.log(
  '样例'.padEnd(12) +
    '模式'.padEnd(10) +
    '日销量'.padStart(8) +
    '日库销比'.padStart(10) +
    '红/正/峰'.padStart(18) +
    '灯'.padStart(8) +
    '建议'.padStart(8),
)

const printKg = (value) => (value === null || !Number.isFinite(value) ? '—' : Number(value).toFixed(0))

for (const testCase of cases) {
  const evaluated = evaluateItem(testCase.sku, evaluator)
  const row = calculateInventoryRow(evaluated)
  const name = testCase.label

  console.log(
    name.padEnd(12) +
      String(evaluated.modeLabel).padEnd(10) +
      Number(row.dailySales ?? 0).toFixed(2).padStart(8) +
      (Number.isFinite(row.daysOfStock) ? Number(row.daysOfStock).toFixed(0) : '∞').padStart(10) +
      `${printKg(row.redLineStock)}/${printKg(row.normalStock)}/${printKg(row.peakStock)}`.padStart(18) +
      String(row.urgencyText).padStart(8) +
      String(getSuggestedPlanned(row)).padStart(8),
  )

  same(`${name} · 模式`, evaluated.modeKey, testCase.modeKey)
  same(`${name} · 预警灯`, row.urgencyTone, testCase.tone)
  same(`${name} · 预警文案`, row.urgencyText, testCase.urgencyText)
  if (testCase.participates !== undefined) {
    same(`${name} · 参与计算`, evaluated.modeParticipates, testCase.participates)
  }
  if (testCase.excluded !== undefined) same(`${name} · 默认排除`, row.excluded, testCase.excluded)
  if (testCase.strategyIssueShort !== undefined) {
    same(`${name} · 缺省原因`, row.strategyIssueShort, testCase.strategyIssueShort)
  }
  if (testCase.daysOfStock !== undefined) {
    near(`${name} · 日库销比`, row.daysOfStock, testCase.daysOfStock)
  }
  if (testCase.redLineStock !== undefined) {
    near(`${name} · 红线库存`, row.redLineStock, testCase.redLineStock)
  }
  if (testCase.normalStock !== undefined) {
    near(`${name} · 正常库存`, row.normalStock, testCase.normalStock)
  }
  if (testCase.peakStock !== undefined) {
    near(`${name} · 峰值库存`, row.peakStock, testCase.peakStock)
  }
  near(`${name} · 建议需安排`, getSuggestedPlanned(row), testCase.suggested)
}

// —— 手动策略：自定系数按公斤比库存；订单货完全不参与 ——
const manualEvaluator = createEvaluator(config, {
  baseIndex,
  manualOverrides: new Map([
    [
      'manual-custom',
      { modeId: 'manual-custom', coefficients: { redLine: 30, normal: 60, peak: 90 } },
    ],
    ['manual-order', { modeId: 'manual-order' }],
  ]),
})

console.log('\n手动策略')
{
  const evaluated = evaluateItem(manualCustomKg, manualEvaluator)
  const row = calculateInventoryRow(evaluated)
  console.log(
    `  ${evaluated.modeLabel}：库存 ${row.projectedStock} 公斤，红/正/峰 ${row.redLineStock}/${row.normalStock}/${row.peakStock}，灯=${row.urgencyText}，建议=${getSuggestedPlanned(row)}`,
  )
  same('自定系数 · 策略', evaluated.strategy, 'manual')
  same('自定系数 · 比较方式', evaluated.modeMetric, 'stock')
  near('自定系数 · 正常库存', row.normalStock, 60)
  same('自定系数 · 预警灯', row.urgencyTone, 'green')
  near('自定系数 · 建议需安排', getSuggestedPlanned(row), 10)
}
{
  const evaluated = evaluateItem(manualOrderKg, manualEvaluator)
  const row = calculateInventoryRow(evaluated)
  console.log(`  ${evaluated.modeLabel}：灯=${row.urgencyText}，建议=${getSuggestedPlanned(row)}`)
  same('订单货 · 参与计算', evaluated.modeParticipates, false)
  same('订单货 · 行为', evaluated.manualBehavior, 'order')
  same('订单货 · 预警灯', row.urgencyTone, 'unavailable')
  same('订单货 · 建议需安排', getSuggestedPlanned(row), 0)
}

// —— 专属品阈值：累计客户 ≤ N（默认 1）才记专属品；底子挂在订单货模式上，但标签单独给「专属品」 ——
console.log('\n专属品阈值')
{
  const one = evaluateItem(exclusiveKg, evaluator)
  same('专属品 · 模式', one.modeKey, 'manual-order')
  same('专属品 · 模式标签', one.modeLabel, '专属品')
  same('专属品 · 自动模式归因', one.autoModeKey, 'hot')
  same('专属品 · 默认按订单货', one.manualBehavior, 'order')

  const twoCustomers = makeSku({
    skuId: 'hot-two-customers',
    monthlyAvg: 50,
    monthlyKg: 50,
    stock: 60,
    customers: 2,
  })
  same('阈值 1 · 2 个客户按流通品', evaluateItem(twoCustomers, evaluator).exclusive, false)
  const wideEvaluator = createEvaluator({ ...config, exclusiveCustomerLimit: 2 }, { baseIndex })
  const hitWide = evaluateItem(twoCustomers, wideEvaluator)
  same('阈值 2 · 2 个客户记专属品', hitWide.exclusive, true)
  same('阈值 2 · 自动模式归因', hitWide.autoModeKey, 'hot')
  same('阈值 2 · 不参与计算', hitWide.modeParticipates, false)
  same('阈值 2 · 默认按订单货', hitWide.manualBehavior, 'order')

  // 人工在弹窗里把专属品切成「自动」：按普通模式正常备货（哨兵条目 modeId: 'auto'）
  const autoEvaluator = createEvaluator(config, {
    baseIndex,
    manualOverrides: new Map([[exclusiveKg.skuId, { modeId: 'auto' }]]),
  })
  const autoRow = evaluateItem(exclusiveKg, autoEvaluator)
  same('专属品切自动 · 回到自动模式', autoRow.modeLabel, '热销')
  same('专属品切自动 · 参与计算', autoRow.modeParticipates, true)
  same('专属品切自动 · 不再按专属品', autoRow.exclusive, false)
  same('专属品切自动 · 数据上仍够专属品', autoRow.exclusiveEligible, true)
  same('专属品切自动 · 取到系数', Boolean(autoRow.stockingCoefficients), true)
}

// —— 在途：生产中（排期快照）+ 今日已下单（导入后确认的订单）——
// 两块都是「还没进仓的货」，不相减：排期表是当日快照，回仓的行当天就消失。
console.log('\n在途口径')
{
  const empty = reconcileSku({})
  same('空输入 · 在途', empty.inTransitKg, 0)

  const snapshot = reconcileSku({ producingKg: 1200 })
  same('只有排期快照 · 在途', snapshot.inTransitKg, 1200)
  same('只有排期快照 · 生产中', snapshot.producingKg, 1200)

  const today = reconcileSku({ producingKg: 1200, pendingOrderKg: 800 })
  same('快照 + 今日已下单 · 在途', today.inTransitKg, 2000)
  same('快照 + 今日已下单 · 今日已下单', today.pendingOrderKg, 800)

  const negative = reconcileSku({ producingKg: -50, pendingOrderKg: Number.NaN })
  same('负数与 NaN 按 0', negative.inTransitKg, 0)

  // 今日已下单只认「导入之后确认」的订单：导入前确认的已经在快照里，不能再算一遍
  const orderIndex = buildOrderIndex([
    { skuId: 'sku-a', quantity: 500, receivedQty: 0, status: 'active', submittedAt: '2026-11-01T09:00:00.000Z' },
    { skuId: 'sku-a', quantity: 300, receivedQty: 100, status: 'active', submittedAt: '2026-11-02T09:00:00.000Z' },
    { skuId: 'sku-b', quantity: 400, receivedQty: 0, status: 'cancelled', submittedAt: '2026-11-02T09:00:00.000Z' },
  ])
  const pending = pendingOrderTotalsOf(orderIndex, { from: '2026-11-02T00:00:00.000Z' })
  same('今日已下单 · 只算导入之后确认的单', pending.get('sku-a'), 200)
  same('今日已下单 · 作废单不算', pending.get('sku-b') ?? 0, 0)
  const allPending = pendingOrderTotalsOf(orderIndex, {})
  same('没有导入标记时 · 全部未到货都算', allPending.get('sku-a'), 700)
}

// —— 欠货：只展示，不参与理论 / 预计 / 建议需安排 ——
console.log('\n欠货（只展示）')
{
  const base = makeSku({ skuId: 'owe', monthlyAvg: 15, monthlyKg: 15, stock: 5 })
  const without = calculateInventoryRow(evaluateItem({ ...base }, evaluator))
  const withBackorder = { ...base, backorder: 20 }
  const row = calculateInventoryRow(evaluateItem(withBackorder, evaluator))
  same('欠货原值展示', row.backorder, 20)
  near('欠货不影响理论库存', row.theoreticalStock, without.theoreticalStock)
  near('欠货不影响预计库存', row.projectedStock, without.projectedStock)
  same('欠货不影响建议需安排', getSuggestedPlanned(row), getSuggestedPlanned(without))
  record(row.availableStock === undefined, '行数据不再包含 availableStock')
}

// —— 汇总 ——
if (failures.length) {
  console.error(`\n✗ 自检未通过（${failures.length} 项）：`)
  for (const failure of failures) console.error(`  · ${failure}`)
  process.exitCode = 1
} else {
  console.log('\n✓ 自检全部通过')
}
