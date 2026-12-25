// 核心业务逻辑单元测试（不用任何第三方框架，node 直接跑）
// 覆盖采购下单两大核心问题：给谁下单（resolve）/ 下多少（vat），以及订单聚合、颜色口径、库存计算、归一化、历史。
// 运行：node tests/unit/core-logic.test.mjs
import { readFileSync } from 'node:fs'
import {
  createDefaultVatRules, planOrderQuantity, resolveVatRule, resolveVatBand,
  vatQuantityOptions, normalizeVatSizes, validateVatRule, normalizeVatRule, VAT_RULE_NONE,
  describeVatBands, ladderBandUpper,
} from '../../src/purchase/vat.js'
import {
  enabledFactories, factoriesForSku, assigneesForSku, assigneesForCategory,
  categoryForSku, summarizeOrders, buildOrderIndex, orderSummaryOf,
  findFactoryById, findFactoryByName,
} from '../../src/purchase/resolve.js'
import { fillTone, FILL_LOW_RATIO } from '../../src/purchase/fillTone.js'
import { getSuggestedPlanned } from '../../src/utils/inventory.js'
import { mergeOrdersDocument, normalizeOrders, normalizeSettings } from '../../src/purchase/validate.js'
import { undoHistoryForPlans } from '../../src/data/serialize.js'
import { buildOrderHistory, filterHistory } from '../../src/purchase/history.js'
import { computeGrowthRate, isGrowthZeroHit, evaluateScoring, resolveBulkTier, normalizeBulkScoring } from '../../src/stocking/scoring.js'
import { createEvaluator, summarizeEvaluation } from '../../src/stocking/engine.js'
import { createDefaultConfig } from '../../src/stocking/defaults.js'
import { normalizeConfig, validateConfig, getAutoModes } from '../../src/stocking/validate.js'
import {
  buildLedgerOutboundFlows,
  buildReturnInboundFlows,
  buildReturnRecordsBySku,
  buildStockRollMap,
  mergeFlowMaps,
} from '../../src/slotBoard/realData.js'
import { simulateSlotBoardRows } from '../../src/slotBoard/simulation.js'
import {
  aggregateSubWarehouseStats,
  buildBalanceView,
  computeAreaStats,
  computeGradeTabs,
  filterDetailRows,
  filterSpuRows,
  groupSpuRows,
  selectScopeRows,
} from '../../src/slotBoard/engine.js'
import {
  PREVIEW_AREA_PLAN,
  PREVIEW_END_DATE,
  PREVIEW_TOTAL_CAPACITY,
} from '../../src/slotBoard/config.js'

let passed = 0, failed = 0
const failures = []
function ok(id, desc, fn) {
  try { fn(); passed++ }
  catch (e) { failed++; failures.push({ id, desc, msg: e.message }); console.log(`FAIL ${id} ${desc}\n     ${e.message}`) }
}
function eq(actual, expected, label = '') {
  const a = JSON.stringify(actual), b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${label} 期望 ${b}，实际 ${a}`)
}
const [STANDARD, SMALL] = createDefaultVatRules()

// ===== A. 下多少 —— 缸规则换算（vat.js）=====
ok('TC-A01', '标准规则 need=20 → 补到 80（1缸）', () => {
  const r = planOrderQuantity(20, STANDARD); eq(r.rounded, 80); eq(r.vatCount, 1); eq(r.action, 'fixed')
})
ok('TC-A02', '标准规则 need=100 → 补到 80', () => eq(planOrderQuantity(100, STANDARD).rounded, 80))
ok('TC-A03', '标准规则边界：need=19 不下单，need=20 → 补到 80', () => {
  const skip = planOrderQuantity(19, STANDARD); eq(skip.rounded, 0); eq(skip.action, 'skip')
  const r = planOrderQuantity(20, STANDARD); eq(r.rounded, 80); eq(r.action, 'fixed')
})
ok('TC-A04', '标准规则边界：need=119 → 80，need=120 进后段 → 200', () => {
  eq(planOrderQuantity(119, STANDARD).rounded, 80)
  const r = planOrderQuantity(120, STANDARD); eq(r.rounded, 200); eq(r.action, 'fixed')
})
ok('TC-A05', '标准规则边界：need=199 → 200，need=200 进「取整百」→ 200', () => {
  eq(planOrderQuantity(199, STANDARD).rounded, 200)
  const r = planOrderQuantity(200, STANDARD); eq(r.rounded, 200); eq(r.action, 'round'); eq(r.kgPerVat, 100)
})
ok('TC-A06', '标准规则 need=201 → 取整百 200（201 离 200 近）', () => {
  const r = planOrderQuantity(201, STANDARD); eq(r.rounded, 200); eq(r.vatCount, 2)
})
ok('TC-A07', '标准规则取整百：need=249 → 200，need=250 半百进位 → 300', () => {
  eq(planOrderQuantity(249, STANDARD).rounded, 200)
  eq(planOrderQuantity(250, STANDARD).rounded, 300)
})
ok('TC-A08', '标准规则取整百：need=360 → 400（4 百）', () => {
  const r = planOrderQuantity(360, STANDARD); eq(r.rounded, 400); eq(r.vatCount, 4)
})
ok('TC-A09', '标准规则取整百：need=420 → 400，need=500 → 500', () => {
  eq(planOrderQuantity(420, STANDARD).rounded, 400)
  eq(planOrderQuantity(500, STANDARD).rounded, 500)
})
ok('TC-A10', '标准规则取整百：need=3371 → 3400（34 百）', () => {
  const r = planOrderQuantity(3371, STANDARD); eq(r.rounded, 3400); eq(r.vatCount, 34)
})
ok('TC-A11', 'need=0 → skip，0公斤', () => {
  const r = planOrderQuantity(0, STANDARD); eq(r.rounded, 0); eq(r.action, 'skip')
})
ok('TC-A12', 'need 为负数按 0 处理 → skip', () => eq(planOrderQuantity(-50, STANDARD).rounded, 0))

// 自定义规则覆盖各 action
const vat100 = normalizeVatRule({ id: 'v', name: '每缸100', bandKey: 'planned', remainder: 'nearest', bands: [{ upTo: null, action: 'vat', value: 100 }] })
ok('TC-A13', 'vat 动作 每缸100 need=250 就近→300（3缸）', () => {
  const r = planOrderQuantity(250, vat100); eq(r.action, 'vat'); eq(r.rounded, 300); eq(r.vatCount, 3)
})
ok('TC-A14', 'vat 动作 remainder=floor need=250 → 200（2缸）', () => {
  const rule = normalizeVatRule({ ...vat100, remainder: 'floor' }); eq(planOrderQuantity(250, rule).rounded, 200)
})
ok('TC-A15', 'vat 动作 remainder=ceil need=210 → 300（3缸）', () => {
  const rule = normalizeVatRule({ ...vat100, remainder: 'ceil' }); eq(planOrderQuantity(210, rule).rounded, 300)
})
ok('TC-A16', 'round 动作 整百 need=155 → 200', () => {
  const rule = normalizeVatRule({ id: 'r', name: '整百', bands: [{ upTo: null, action: 'round', value: 100 }] })
  eq(planOrderQuantity(155, rule).rounded, 200)
})
ok('TC-A16b', 'round 按十 四舍五入：444→440、445→450、446→450', () => {
  const rule = normalizeVatRule({ id: 'r10', name: '整十', bands: [{ upTo: null, action: 'round', value: 10 }] })
  const r = planOrderQuantity(444, rule); eq(r.action, 'round'); eq(r.rounded, 440)
  eq(planOrderQuantity(445, rule).rounded, 450)
  eq(planOrderQuantity(446, rule).rounded, 450)
})
ok('TC-A16c', 'round 按百 四舍五入：840→800、960→1000', () => {
  const rule = normalizeVatRule({ id: 'r100', name: '整百', bands: [{ upTo: null, action: 'round', value: 100 }] })
  eq(planOrderQuantity(840, rule).rounded, 800)
  eq(planOrderQuantity(960, rule).rounded, 1000)
})
ok('TC-A16d', '按十取整不下单/补到混合规则：400 以上 444 → 440', () => {
  const rule = normalizeVatRule({ id: 'mix', name: '混合', bands: [
    { upTo: 100, action: 'fixed', value: 80 },
    { upTo: 400, action: 'fixed', value: 380 },
    { upTo: null, action: 'round', value: 10 },
  ] })
  const r = planOrderQuantity(444, rule); eq(r.rounded, 440); eq(r.action, 'round'); eq(r.kgPerVat, 10)
  eq(planOrderQuantity(446, rule).rounded, 450)
})
ok('TC-A16e', 'round 固定四舍五入，不受规则零头策略影响', () => {
  const floorRule = normalizeVatRule({ id: 'rf', name: '整十', remainder: 'floor', bands: [{ upTo: null, action: 'round', value: 10 }] })
  const ceilRule = normalizeVatRule({ id: 'rc', name: '整百', remainder: 'ceil', bands: [{ upTo: null, action: 'round', value: 100 }] })
  eq(planOrderQuantity(446, floorRule).rounded, 450)
  eq(planOrderQuantity(444, floorRule).rounded, 440)
  eq(planOrderQuantity(840, ceilRule).rounded, 800)
  eq(planOrderQuantity(960, ceilRule).rounded, 1000)
})
ok('TC-A17', 'skip 档 need≤50 → 0（小批量默认）', () => eq(planOrderQuantity(40, SMALL).rounded, 0))
ok('TC-A18', '多缸型 ladder 就近：80/160/240 need=100 → 80', () => {
  const rule = normalizeVatRule({ id: 'L', name: '多缸', bands: [{ upTo: null, action: 'ladder', value: 0, sizes: [80, 160, 240] }] })
  eq(planOrderQuantity(100, rule).rounded, 80)
})
ok('TC-A19', '多缸型 ladder 正好一半取大：need=120 → 160', () => {
  const rule = normalizeVatRule({ id: 'L', name: '多缸', bands: [{ upTo: null, action: 'ladder', value: 0, sizes: [80, 160, 240] }] })
  eq(planOrderQuantity(120, rule).rounded, 160)
})
ok('TC-A20', '无缸型 ladder → 原量下单 + 警告', () => {
  const rule = normalizeVatRule({ id: 'x', name: '空缸', bands: [{ upTo: null, action: 'ladder', value: 0, sizes: [] }] })
  const r = planOrderQuantity(300, rule); eq(r.rounded, 300); ok('warn', '', () => { if (!r.warnings.length) throw new Error('无警告') })
})
ok('TC-A21', '小批量默认：≤50 跳过 / 51–100 补到 60 / ≥101 按十取整', () => {
  eq(SMALL.bands.map((band) => [band.upTo, band.action, band.value]), [
    [50, 'skip', 0],
    [100, 'fixed', 60],
    [null, 'round', 10],
  ])
  eq(planOrderQuantity(50, SMALL).action, 'skip')
  eq(planOrderQuantity(51, SMALL).rounded, 60)
  eq(planOrderQuantity(100, SMALL).rounded, 60)
  eq(planOrderQuantity(101, SMALL).rounded, 100)
  eq(planOrderQuantity(106, SMALL).rounded, 110)
})
ok('TC-A22', '多缸型阶梯区间取大边界：80/160/240 → 0–119 / 120–199 / 200 以上', () => {
  const rule = normalizeVatRule({ id: 'L', name: '多缸', bands: [{ upTo: null, action: 'ladder', value: 0, sizes: [80, 160, 240] }] })
  eq(describeVatBands(rule).map((row) => row.upTo), [119, 199, null])
  eq(ladderBandUpper(80, 160), 119)
  eq(ladderBandUpper(160, 240), 199)
})
ok('TC-A23', '内置默认规则与出厂 settings.json 完全一致', () => {
  const file = JSON.parse(readFileSync(new URL('../../src/purchase/settings.json', import.meta.url), 'utf8'))
  eq(file.vatRules, createDefaultVatRules())
})

// ===== B. 下多少 —— 规则解析与继承（vat.js）=====
// 缸规则只到 SPU：SPU 绑定 > 树形分类 > 默认规则。
const SETTINGS = {
  vatRules: [STANDARD, SMALL],
  defaultVatRuleId: 'vr-standard',
  spuVatRules: { '品名A': 'vr-small', '品名NONE': VAT_RULE_NONE },
  treeCategories: [
    { name: '印花', assignees: [], vatRuleId: 'vr-small' },
    { name: '不取整类', assignees: [], vatRuleId: VAT_RULE_NONE },
  ],
}
ok('TC-B01', 'SPU 绑定优先于树形分类', () => eq(resolveVatRule(SETTINGS, { product: '品名A', category: '不取整类' }).id, 'vr-small'))
ok('TC-B02', 'SPU 级绑定优先于默认', () => eq(resolveVatRule(SETTINGS, { product: '品名A' }).id, 'vr-small'))
ok('TC-B03', '未绑定用默认规则', () => eq(resolveVatRule(SETTINGS, { product: '品名Z' }).id, 'vr-standard'))
ok('TC-B04', '显式 __none__ → 不取整（null）', () => eq(resolveVatRule(SETTINGS, { product: '品名NONE', category: '印花' }), null))
ok('TC-B05', '树形分类绑定在 SPU 未绑定时生效', () => {
  eq(resolveVatRule(SETTINGS, { product: '品名Z', category: '印花' }).id, 'vr-small')
  eq(resolveVatRule(SETTINGS, { product: '品名Z', category: '不取整类' }), null)
})
ok('TC-B05b', '无规则时回落到第一条', () => eq(resolveVatRule({ vatRules: [STANDARD] }, { product: 'x' }).id, 'vr-standard'))
ok('TC-B06', 'resolveVatBand 边界 19→档0，20→档1，120→档2，200→档3', () => {
  eq(resolveVatBand(STANDARD, { planned: 19 }).index, 0)
  eq(resolveVatBand(STANDARD, { planned: 20 }).index, 1)
  eq(resolveVatBand(STANDARD, { planned: 120 }).index, 2)
  eq(resolveVatBand(STANDARD, { planned: 200 }).index, 3)
})
ok('TC-B07', '下拉候选只列缸型 80/200，取整步长 100 不算', () => eq(vatQuantityOptions(STANDARD).map(o => o.quantity), [80, 200]))
ok('TC-B07b', '取整步长不是缸型：下拉候选不列 round 步长', () => {
  const rule = normalizeVatRule({ id: 'mix', name: '混合', bands: [
    { upTo: 50, action: 'skip', value: 0 },
    { upTo: 100, action: 'fixed', value: 60 },
    { upTo: null, action: 'round', value: 10 },
  ] })
  eq(vatQuantityOptions(rule).map(o => o.quantity), [60])
})
ok('TC-B07c', 'spuMonthlyAvg 判据用 context.spuMonthlyAvg，缺省按最低档并警告', () => {
  const rule = normalizeVatRule({ id: 'spu', name: 'SPU月均', bandKey: 'spuMonthlyAvg', bands: [
    { upTo: 100, action: 'skip', value: 0 },
    { upTo: null, action: 'fixed', value: 80 },
  ] })
  const hit = planOrderQuantity(10, rule, { spuMonthlyAvg: 120 })
  eq(hit.action, 'fixed'); eq(hit.rounded, 80)
  eq(planOrderQuantity(10, rule, { spuMonthlyAvg: 80 }).action, 'skip')
  const missing = planOrderQuantity(10, rule, {})
  eq(missing.action, 'skip'); ok('warn', '', () => { if (!missing.warnings.length) throw new Error('缺省应有警告') })
})
ok('TC-B08', 'normalizeVatSizes 去重升序去非正数', () => eq(normalizeVatSizes([240, 80, 0, 160, 80, -5]), [80, 160, 240]))
ok('TC-B09', '校验：末档必须无上限', () => {
  const e = validateVatRule({ name: 'X', bands: [{ upTo: 100, action: 'fixed', value: 80 }] })
  ok('chk', '', () => { if (!e.some(x => x.message.includes('最后一档必须无上限'))) throw new Error('未拦截') })
})
ok('TC-B10', '校验：区间上限必须递增', () => {
  const e = validateVatRule({ name: 'X', bands: [
    { upTo: 100, action: 'fixed', value: 80 },
    { upTo: 90, action: 'fixed', value: 160 },
    { upTo: null, action: 'fixed', value: 240 },
  ] })
  ok('chk', '', () => { if (!e.some(x => x.message.includes('上限必须大于上一档'))) throw new Error('未拦截') })
})
ok('TC-B11', '校验：ladder 必须有缸型', () => {
  const e = validateVatRule({ name: 'X', bands: [{ upTo: null, action: 'ladder', value: 0, sizes: [] }] })
  ok('chk', '', () => { if (!e.some(x => x.message.includes('至少填写一种缸型'))) throw new Error('未拦截') })
})

// ===== C. 给谁下单 —— 染厂/人员/分类（resolve.js）=====
const SET = {
  dyeFactories: [
    { id: 'f1', name: '染厂一', enabled: true },
    { id: 'f2', name: '染厂二', enabled: true },
    { id: 'f3', name: '染厂三', enabled: false },
  ],
  skuFactories: { 'S1': ['f1', 'f3'], 'S2': ['f3'] },
  assignees: ['张三', '李四', '王五'],
  treeCategories: [
    { name: '分类A', assignees: ['张三', '李四'] },
    { name: '分类B', assignees: [] },
  ],
  skuCategoryOverrides: { 'S1': '分类A' },
}
ok('TC-C01', '启用染厂过滤掉停用项', () => eq(enabledFactories(SET).map(f => f.id), ['f1', 'f2']))
ok('TC-C02', 'SKU 配了染厂→只列启用中的', () => eq(factoriesForSku(SET, 'S1').map(f => f.id), ['f1']))
ok('TC-C03', 'SKU 配的染厂都被停用→回退全部启用', () => eq(factoriesForSku(SET, 'S2').map(f => f.id), ['f1', 'f2']))
ok('TC-C04', 'SKU 未配染厂→回退全部启用', () => eq(factoriesForSku(SET, 'S9').map(f => f.id), ['f1', 'f2']))
ok('TC-C05', '分类覆盖优先于导入分类', () => eq(categoryForSku(SET, 'S1', '导入分类'), '分类A'))
ok('TC-C06', '无覆盖用导入分类', () => eq(categoryForSku(SET, 'S9', '导入分类'), '导入分类'))
ok('TC-C07', '分类有人员→只列分类人员', () => eq(assigneesForSku(SET, 'S1', '任意'), ['张三', '李四']))
ok('TC-C08', '分类无人员→回退全部人员', () => eq(assigneesForSku(SET, 'S9', '分类B'), ['张三', '李四', '王五']))
ok('TC-C09', '按 id 找染厂', () => eq(findFactoryById(SET, 'f2').name, '染厂二'))
ok('TC-C10', '按名称找染厂', () => eq(findFactoryByName(SET, '染厂三').id, 'f3'))

// ===== D. 订单聚合 —— 累积下单/待收/到货（resolve.js）=====
const ORDERS = [
  { skuId: 'X', status: 'active', quantity: 800, receivedQty: 300, vatCount: 2 },
  { skuId: 'X', status: 'active', quantity: 200, receivedQty: 0, vatCount: 1 },
  { skuId: 'X', status: 'cancelled', quantity: 500, receivedQty: 100, vatCount: 2 },
  { skuId: 'Y', status: 'active', quantity: 100, receivedQty: 100, vatCount: 1 },
]
ok('TC-D01', '作废单不进聚合：X 累积下单=1000', () => eq(orderSummaryOf(buildOrderIndex(ORDERS), 'X').ordered, 1000))
ok('TC-D02', '待收=累积下单−到货=700', () => eq(orderSummaryOf(buildOrderIndex(ORDERS), 'X').pending, 700))
ok('TC-D03', '到货累计=300', () => eq(orderSummaryOf(buildOrderIndex(ORDERS), 'X').received, 300))
ok('TC-D04', '张数=2（作废不计）', () => eq(orderSummaryOf(buildOrderIndex(ORDERS), 'X').count, 2))
ok('TC-D05', '待收下限保护：Y 收齐→pending=0', () => eq(orderSummaryOf(buildOrderIndex(ORDERS), 'Y').pending, 0))
ok('TC-D06', '无订单返回空聚合', () => eq(orderSummaryOf(buildOrderIndex(ORDERS), 'Z').ordered, 0))
ok('TC-D07', 'summarizeOrders 只统计 quantity>0', () => {
  eq(summarizeOrders([{ quantity: 80, vatCount: 1 }, { quantity: 0 }, { quantity: 160, vatCount: 2 }]), { total: 240, counted: 2, vats: 3 })
})

// ===== E. 下单数量颜色口径（fillTone.js）=====
ok('TC-E01', '未下单 filled=0 → idle', () => eq(fillTone(0, 100, 240), 'idle'))
ok('TC-E02', '低于80% → low', () => eq(fillTone(79, 100, 240), 'low'))
ok('TC-E03', '正好80% → ok', () => eq(fillTone(80, 100, 240), 'ok'))
ok('TC-E04', '正好100% → ok', () => eq(fillTone(100, 100, 240), 'ok'))
ok('TC-E05', '超出但一缸以内 → ok', () => eq(fillTone(110, 100, 240), 'ok'))
ok('TC-E06', '超出超过一缸 → err', () => eq(fillTone(341, 100, 240), 'err'))
ok('TC-E07', '无缸型时超出即 err', () => eq(fillTone(101, 100, 0), 'err'))
ok('TC-E08', '需安排为0且有填量 → ok', () => eq(fillTone(50, 0, 240), 'ok'))

// ===== F. 库存计算与建议（inventory.js）=====
// TC-F01~F05 已移除：它们断言的是 1.5.9 之前的「待收 / 到货 / 锁定需安排」模型
// （projectedStock / pendingOrder），现行口径是「在途 = 生产中 + 今日已下单」，
// 见 docs/specs/滚动备货策略.md。编号保留跳号，避免与历史记录对不上。
ok('TC-F06', '不参与备货→建议=0', () => {
  eq(getSuggestedPlanned({ strategyAvailable: false, normalStock: 1000, theoreticalStock: 100, ordered: 0 }), 0)
})

// ===== G. 数据归一化与迁移（validate.js）=====
ok('TC-G01', 'receivedQty 由 receipts 派生，不信任外部值', () => {
  const doc = normalizeOrders({ version: 2, orders: [
    { skuId: 'X', quantity: 800, receivedQty: 999, receipts: [{ qty: 300 }, { qty: 100, voidedAt: 't' }] },
  ] })
  eq(doc.orders[0].receivedQty, 300)
})
ok('TC-G02', '空白订单行被丢弃', () => {
  const doc = normalizeOrders({ orders: [{ skuId: 'X', quantity: 0, factoryId: '', note: '' }] })
  eq(doc.orders.length, 0)
})
ok('TC-G03', '运行态保留空白草稿行', () => {
  const doc = normalizeOrders({ drafts: { X: [{ quantity: 0 }] } }, { keepBlankEntries: true })
  eq(doc.drafts.X.length, 1)
})
ok('TC-G04', 'v1 map 迁移为 active 流水', () => {
  const doc = normalizeOrders({ orders: { X: [{ factoryName: '染厂一', quantity: 100 }] }, updatedAt: '2026-01-01T00:00:00.000Z' })
  eq(doc.orders[0].status, 'active'); eq(doc.orders[0].skuId, 'X'); ok('batch', '', () => { if (!doc.orders[0].batchId.startsWith('legacy-')) throw new Error('batchId未迁移') })
})
ok('TC-G05', '设置归一化：重复染厂按名去重', () => {
  const s = normalizeSettings({ dyeFactories: [{ name: 'A' }, { name: 'A' }, { name: 'B' }] })
  eq(s.dyeFactories.length, 2)
})
ok('TC-G06', '分类人员必须在总名单内，否则清除', () => {
  const s = normalizeSettings({ assignees: ['张三'], treeCategories: [{ name: 'C', assignees: ['张三', '李四'] }] })
  eq(s.treeCategories[0].assignees, ['张三'])
})
ok('TC-G07', '非法缸规则绑定被丢弃，合法保留', () => {
  const s = normalizeSettings({ vatRules: [STANDARD, SMALL], spuVatRules: { A: 'vr-small', B: '不存在' } })
  eq(s.spuVatRules, { A: 'vr-small' })
})
ok('TC-G08', 'SSE 快照合并：本地没确认的草稿盖过快照，其余以快照为准', () => {
  const server = { drafts: { A: [{ factoryName: '染厂一', quantity: 100 }], B: [{ factoryName: '染厂一', quantity: 200 }] } }
  const local = { A: [{ id: 'x1', factoryName: '染厂二', quantity: 300 }], C: [{ id: 'c1', factoryName: '染厂三', quantity: 50 }] }
  const merged = mergeOrdersDocument(server, local, ['A', 'C'])
  eq(merged.drafts.A[0].quantity, 300)
  eq(merged.drafts.B[0].quantity, 200)
  eq(merged.drafts.C[0].quantity, 50)
})
ok('TC-G09', 'SSE 快照合并：本地草稿已清空时删掉快照里那条', () => {
  const server = { drafts: { A: [{ factoryName: '染厂一', quantity: 100 }] } }
  const merged = mergeOrdersDocument(server, {}, ['A'])
  eq(merged.drafts.A, undefined)
})
ok('TC-G10', '服务端计划没有撤销栈：planned > 0 一律补「撤销即清零」快照', () => {
  eq(undoHistoryForPlans({ A: 458, B: 0, C: null }), { A: { previousPlanned: 0 } })
})

// ===== H. 下单历史（history.js）=====
const HISTORY_ORDERS = [
  { id: 'o1', batchId: 'b1', skuId: 'X', quantity: 800, receivedQty: 300, status: 'active', submittedAt: '2026-11-01T10:00:00.000Z', receipts: [{ qty: 300 }] },
  { id: 'o2', batchId: 'b1', skuId: 'Y', quantity: 200, receivedQty: 0, status: 'active', submittedAt: '2026-11-01T10:01:00.000Z', receipts: [] },
  { id: 'o3', batchId: 'b1', skuId: 'Z', quantity: 500, receivedQty: 100, status: 'cancelled', submittedAt: '2026-11-01T10:02:00.000Z', receipts: [{ qty: 100 }] },
]
ok('TC-H01', '批次聚合：作废单不进账，下单合计=1000', () => {
  const h = buildOrderHistory(HISTORY_ORDERS); eq(h.batches[0].quantity, 1000)
})
ok('TC-H02', '作废数单独统计=1', () => eq(buildOrderHistory(HISTORY_ORDERS).batches[0].cancelledCount, 1))
ok('TC-H03', '批次号按天顺排 PO-YYYYMMDD-01', () => {
  ok('code', '', () => { if (!/^PO-\d{8}-01$/.test(buildOrderHistory(HISTORY_ORDERS).batches[0].code)) throw new Error('批次号格式错误') })
})
ok('TC-H04', '默认筛选 active：作废行被排除', () => {
  const f = filterHistory(buildOrderHistory(HISTORY_ORDERS), {}); eq(f.batches[0].orderCount, 2)
})
ok('TC-H05', '全部状态：作废行保留但合计不变', () => {
  const f = filterHistory(buildOrderHistory(HISTORY_ORDERS), { status: 'all' })
  eq(f.batches[0].orderCount, 3); eq(f.batches[0].quantity, 1000)
})
ok('TC-H06', '关键词筛选按品名/染厂/备注命中', () => {
  const f = filterHistory(buildOrderHistory(HISTORY_ORDERS), { status: 'all', keyword: 'X' })
  eq(f.batches[0].orderCount, 1)
})

// ===== G. 备货口径 —— 销售环比零值 / 专属品阈值与默认订单货 =====
ok('TC-G01', '销售环比：任一月销量为 0 → 判高风险', () => {
  const monthKeys = ['2026-08', '2026-09', '2026-10']
  // 上月为 0（起量）、本月有销量：旧口径算 +100%（低风险），新口径必须高风险
  const counts = [0, 0, 500]
  eq(isGrowthZeroHit(monthKeys, counts, '2026-10-31'), true, '零值命中')
  eq(computeGrowthRate(monthKeys, counts, '2026-10-31'), 0, '零值占位')
  const dims = evaluateScoring({
    config: createDefaultConfig(),
    metrics: { sales: counts, monthlySales: 100, suggestedQuantity: 10, theoreticalStock: 50 },
    monthKeys,
    atKey: '2026-10-31',
  }).dimensions
  const growth = dims.find((d) => d.key === 'growth')
  eq(growth.tier, 'high', '环比档位')
  eq(growth.value, 0, '环比数值')
})

ok('TC-G02', '销售环比：两个月都非 0 仍按公式算', () => {
  const monthKeys = ['2026-08', '2026-09', '2026-10']
  eq(computeGrowthRate(monthKeys, [0, 200, 300], '2026-10-31'), 50, '300 vs 200')
  eq(isGrowthZeroHit(monthKeys, [0, 200, 300], '2026-10-31'), false, '不命中零值')
})

ok('TC-G03', '专属品阈值：默认 1 个客户，改大后 2 个也算专属品', () => {
  const item = { skuId: 'X1', monthlyAvgCount: 35, activeCustomers: 2, category: '黑白', monthSales: [0, 100, 200] }
  const base = createEvaluator(createDefaultConfig(), {})
  const limited = createEvaluator(
    { ...createDefaultConfig(), exclusiveCustomerLimit: 2 },
    {},
  )
  eq(base.evaluate(item).exclusive, false, '默认阈值不算专属品')
  const hit = limited.evaluate(item)
  eq(hit.exclusive, true, '阈值 2 命中专属品')
  // 专属品默认按订单货处理：不计预警、不评分
  eq(hit.manualBehavior, 'order', '默认订单货')
  eq(hit.participates, false, '不参与计算')
  eq(hit.excluded, true, '排除标记')
  // 口径上归手动策略的「订单货模式」，同时保留本来命中的自动模式做统计归因
  eq(hit.modeKey, 'manual-order', '挂到订单货模式')
  eq(hit.autoModeKey, 'hot', '自动模式归因')
})

ok('TC-G05', '专属品统计：命中数含专属品，且单独计专属品数', () => {
  const items = [
    { skuId: 'A', monthlyAvgCount: 35, activeCustomers: 2, category: '黑白', monthSales: [1, 2, 3] },
    { skuId: 'B', monthlyAvgCount: 35, activeCustomers: 8, category: '黑白', monthSales: [1, 2, 3] },
  ]
  const config = { ...createDefaultConfig(), exclusiveCustomerLimit: 2 }
  const summary = summarizeEvaluation(items, config, {})
  eq(summary.counts.get('hot'), 2, '热销命中数含专属品')
  eq(summary.exclusiveCounts.get('hot'), 1, '热销专属品数')
  eq(summary.flowCounts.get('hot'), 1, '热销流通品数')
  // 专属品单独在订单货模式上也有计数，方便将来手动模式列表显示
  eq(summary.counts.get('manual-order'), 1, '订单货模式计数')
})

ok('TC-G04', '专属品阈值下限：0 个客户不算专属品', () => {
  const item = { skuId: 'X2', monthlyAvgCount: 35, activeCustomers: 0, category: '黑白', monthSales: [0, 0, 0] }
  eq(createEvaluator(createDefaultConfig(), {}).evaluate(item).exclusive, false, '0 客户')
})

ok('TC-G06', '专属品显式切「自动」→ 按普通模式备货', () => {
  const item = { skuId: 'X1', monthlyAvgCount: 35, activeCustomers: 1, category: '黑白', monthSales: [10, 20, 30] }
  // 手动清单里的哨兵条目：专属品被人工显式改成自动
  const evaluator = createEvaluator(createDefaultConfig(), {
    manualOverrides: new Map([['X1', { modeId: 'auto' }]]),
  })
  const result = evaluator.evaluate(item)
  eq(result.modeKey, 'hot', '回到自动模式')
  eq(result.modeLabel, '热销', '模式标签')
  eq(result.participates, true, '参与计算')
  eq(result.exclusive, false, '不再按专属品处理')
  eq(result.exclusiveEligible, true, '数据上仍是专属品（弹窗据此保留哨兵）')
  eq(result.strategy, 'auto', '策略')
  eq(Boolean(result.coefficients), true, '取到流通品系数')
})

ok('TC-G07', '自动模式可增删 / 调序，不再限制 5 个', () => {
  const clone = (value) => JSON.parse(JSON.stringify(value))
  const config = createDefaultConfig()
  const auto = config.strategies.find((strategy) => strategy.behavior === 'auto')
  const hot = auto.modes.find((mode) => mode.key === 'hot')
  const bulk = auto.modes.find((mode) => mode.key === 'bulk')
  const customDays = {
    ...clone(hot),
    key: 'mode-1',
    name: '加急',
    range: { from: 100, to: null },
  }
  const customStock = {
    ...clone(bulk),
    key: 'mode-2',
    name: '大单按量',
    range: { from: 4, to: 6 },
    healthScoring: { ratio: { normalFrom: 10, normalTo: 20 }, customers: { normalFrom: 1, normalTo: 2 } },
  }
  const customNone = {
    key: 'mode-3',
    name: '停采',
    range: { from: 0.02, to: 0.04 },
    metric: 'none',
    participates: false,
    splitByCustomer: false,
    coefficients: null,
  }
  // 删掉内置「滞销」、把加急插到最前、把大单按量插到按量之前、追加停采
  auto.modes = auto.modes.filter((mode) => mode.key !== 'slow')
  auto.modes.unshift(customDays)
  auto.modes.splice(auto.modes.findIndex((mode) => mode.key === 'bulk'), 0, customStock)
  auto.modes.push(customNone)
  const normalized = normalizeConfig(config)
  const modes = getAutoModes(normalized)
  eq(modes.map((mode) => mode.key), ['mode-1', 'hot', 'normal', 'mode-2', 'bulk', 'tail', 'mode-3'], '按原顺序保留、可超过 5 个')
  eq(modes[0].name, '加急', '自定义名称')
  eq(modes.find((mode) => mode.key === 'mode-3').participates, false, '不参与模式')
  eq(validateConfig(normalized).errors.length, 0, '动态列表校验通过')
})

ok('TC-G08', '自定义模式：判定优先级与三种备货方式', () => {
  const clone = (value) => JSON.parse(JSON.stringify(value))
  const config = createDefaultConfig()
  const auto = config.strategies.find((strategy) => strategy.behavior === 'auto')
  const hot = auto.modes.find((mode) => mode.key === 'hot')
  const bulk = auto.modes.find((mode) => mode.key === 'bulk')
  auto.modes.unshift({
    ...clone(hot),
    key: 'mode-days',
    name: '加急',
    range: { from: 100, to: null },
  })
  auto.modes.splice(auto.modes.findIndex((mode) => mode.key === 'bulk'), 0, {
    ...clone(bulk),
    key: 'mode-stock',
    name: '大单按量',
    range: { from: 4, to: 6 },
    healthScoring: { ratio: { normalFrom: 10, normalTo: 20 }, customers: { normalFrom: 1, normalTo: 2 } },
  })
  auto.modes.splice(auto.modes.findIndex((mode) => mode.key === 'tail'), 0, {
    key: 'mode-none',
    name: '停采',
    range: { from: 0.02, to: 0.04 },
    metric: 'none',
    participates: false,
    splitByCustomer: false,
    coefficients: null,
  })
  const evaluator = createEvaluator(normalizeConfig(config), {})
  const base = { skuId: 'X', activeCustomers: 3, category: '黑白', monthSales: [10, 10, 10] }
  const daysHit = evaluator.evaluate({ ...base, monthlyAvgCount: 150 })
  eq(daysHit.modeKey, 'mode-days', '按天自定义模式优先命中')
  eq(daysHit.modeKind, 'days', '按天类型')
  eq(daysHit.metric, 'days', '按天指标')

  const stockHit = evaluator.evaluate({ ...base, monthlyAvgCount: 5 })
  eq(stockHit.modeKey, 'mode-stock', '按量自定义模式按顺序先命中')
  eq(stockHit.modeKind, 'stock', '按量类型')
  eq(stockHit.modeHealthScoring.ratio.normalFrom, 10, '按量模式自带健康度区间')
  eq(resolveBulkTier('ratio', 15, normalizeBulkScoring(stockHit.modeHealthScoring)), 'normal', '按模式自己的区间判档')

  const noneHit = evaluator.evaluate({ ...base, monthlyAvgCount: 0.03 })
  eq(noneHit.modeKey, 'mode-none', '不参与自定义模式')
  eq(noneHit.participates, false, '不参与计算')
  eq(noneHit.metric, 'none', '不参与指标')
})

ok('TC-G09', '动态模式校验：重名与按量健康度区间错误会拦下', () => {
  const clone = (value) => JSON.parse(JSON.stringify(value))
  const config = createDefaultConfig()
  const auto = config.strategies.find((strategy) => strategy.behavior === 'auto')
  const bulk = auto.modes.find((mode) => mode.key === 'bulk')
  auto.modes.push({
    ...clone(bulk),
    key: 'mode-bad',
    name: '坏模式',
    range: { from: 4, to: 6 },
    healthScoring: { ratio: { normalFrom: 80, normalTo: 20 }, customers: { normalFrom: 1, normalTo: 2 } },
  })
  const errors = validateConfig(config).errors.map((entry) => entry.message)
  eq(errors.some((message) => message.includes('正常区间下界不能大于上界')), true, '按量健康度校验')
})

// ===== H. 库位看板相接真实库存条数 / 销售明细湖 =====
ok('TC-H01', '库位看板截止日与 12-09 库存对齐', () => {
  eq(PREVIEW_END_DATE, '2026-12-09')
})

ok('TC-H02', '库存条数按 SKU 汇总，未匹配行不混入', () => {
  const result = buildStockRollMap(
    [
      ['品名A', '1#黑', 3],
      ['品名A', '1#黑', 2],
      ['品名B', '2#红', -1],
      ['外部品', '3#白', 5],
    ],
    ['品名A|1#黑', '品名B|2#红'],
  )
  eq(result.bySku.get('品名A|1#黑'), 5)
  eq(result.bySku.get('品名B|2#红'), -1)
  eq(result.stats.matchedRows, 3)
  eq(result.stats.unmatchedRows, 1)
  eq(result.stats.negativeRows, 1)
})

ok('TC-H03', '真实在仓条数直接参与坑位折算，负条数按 0 标异常', () => {
  const rows = simulateSlotBoardRows(
    [
      { skuId: 'A|黑', stockKg: 50, transitKg: 0, treeCategory: '' },
      { skuId: 'B|红', stockKg: 50, transitKg: 0, treeCategory: '' },
    ],
    { stockRollsBySku: new Map([['A|黑', 7], ['B|红', -2]]) },
  )
  eq(rows[0].inRolls, 7, '真实条数')
  eq(rows[0].inRollsSource, 'actual', '实际来源')
  eq(rows[0].usedSlots, 1.4, '7 条 / 5 条一坑')
  eq(rows[1].inRolls, 0, '负条数按 0')
  eq(rows[1].stockRollsAnomaly, true, '异常标记')
})

ok('TC-H07', '未给现场每坑条数时按总量自动模拟估算每坑条数', () => {
  const rows = simulateSlotBoardRows(
    [{ skuId: 'A|黑', stockKg: 15000, transitKg: 0, treeCategory: '' }],
    {
      stockRollsBySku: new Map([['A|黑', 150]]),
      totalCapacity: 100,
      autoRollsPerSlot: true,
      targetUtilization: 0.95,
    },
  )
  eq(rows[0].inRolls, 150, '在仓条数')
  eq(rows[0].rollsPerSlot, 2, '150 条 /（100 坑 × 95%）向上取整为 2 条一坑')
  eq(rows[0].usedSlots, 75, '折合坑位')
})

ok('TC-H04', '销售明细湖逐日出库按 SKU / 日期汇总并换公斤', () => {
  const baseRows = [{ skuId: '品名A|1#黑', kgFactor: 0.02 }]
  const result = buildLedgerOutboundFlows(
    [
      ['品名A', '1#黑', '码', 50, '2026-07-01'],
      ['品名A', '1#黑', '码', 25, '2026-07-01'],
      ['品名A', '1#黑', '公斤', 2, '2026-07-02'],
      ['品名A', '1#黑', '码', 10, '2026-12-10'],
      ['未知品', '1#黑', '公斤', 3, '2026-07-01'],
      ['品名A', '1#黑', '码', 0, '2026-07-01'],
    ],
    baseRows,
    { dateFrom: '2026-07-01', dateTo: '2026-12-09' },
  )
  const events = result.flowsBySku.get('品名A|1#黑') ?? []
  eq(events.length, 2)
  eq(events[0].date, '2026-07-01')
  eq(events[0].qtyKg, 1.5)
  eq(events[1].qtyKg, 2)
  eq(events[0].simulated, false)
  eq(events[0].source, 'sales-ledger')
})

ok('TC-H05', '模拟流入与真实出库可合并，互不覆盖', () => {
  const inflow = new Map([
    ['A', [{ id: 'sim-in', skuId: 'A', date: '2026-07-03', direction: 'in', qtyKg: 9, simulated: true }]],
  ])
  const outflow = new Map([
    ['A', [{ id: 'ledger-out', skuId: 'A', date: '2026-07-02', direction: 'out', qtyKg: 4, simulated: false }]],
  ])
  const events = mergeFlowMaps(inflow, outflow).get('A')
  eq(events.map((event) => event.direction), ['out', 'in'])
  eq(events[0].simulated, false)
  eq(events[1].simulated, true)
})

ok('TC-H06', '分级 Tab 与筛选按 grade 参数工作', () => {
  const tiers = [{ key: 's', label: 'S' }, { key: 'a', label: 'A' }]
  const rows = [
    { gradeKey: 's', warehouseId: 'GZ' },
    { gradeKey: 'a', warehouseId: 'GZ' },
  ]
  const tabs = computeGradeTabs(rows, tiers)
  eq(tabs.map((tab) => tab.label), ['总览', 'S', 'A'])
  eq(tabs.map((tab) => tab.share), [1, 0.5, 0.5])
  eq(selectScopeRows(rows, { grade: 's' }).length, 1)
})

ok('TC-H09', '分仓分组：3号仓合并为 1 个分仓，不设楼层分组', () => {
  eq(PREVIEW_AREA_PLAN.length, 11)
  eq(PREVIEW_TOTAL_CAPACITY, 15265)
  eq(
    [...new Set(PREVIEW_AREA_PLAN.map((area) => area.subWarehouseName))],
    ['1号仓', '2号仓', '3号仓'],
  )
  const third = PREVIEW_AREA_PLAN.filter((area) => area.subWarehouseName === '3号仓')
  eq(third.length, 4)
  eq(third.reduce((sum, area) => sum + area.capacitySlots, 0), 2376)
  eq(PREVIEW_AREA_PLAN.every((area) => !area.levelLabel), true)
})

ok('TC-H13', '分仓汇总：合并区域容量与占坑，利用率按总量重算而不是平均', () => {
  const rows = [
    {
      skuId: 'a', areaCode: 'AB', stockKg: 100, inRolls: 10, usedSlots: 2,
      transitKg: 50, trRolls: 5, needSlots: 1, inflowKg: 30, outflowKg: 10,
      urgencyTone: 'green',
    },
    {
      skuId: 'b', areaCode: 'CE', stockKg: 200, inRolls: 20, usedSlots: 4,
      transitKg: 0, trRolls: 0, needSlots: 0, inflowKg: 0, outflowKg: 20,
      urgencyTone: 'red',
    },
  ]
  const areas = computeAreaStats(
    rows,
    [
      { areaKey: 'W1-AB', areaCode: 'AB', subWarehouseId: 'W1', subWarehouseName: '1号仓', warehouseName: '广州仓', capacitySlots: 5 },
      { areaKey: 'W1-CE', areaCode: 'CE', subWarehouseId: 'W1', subWarehouseName: '1号仓', warehouseName: '广州仓', capacitySlots: 10 },
      { areaKey: 'W1-FK', areaCode: 'FK', subWarehouseId: 'W1', subWarehouseName: '1号仓', warehouseName: '广州仓', capacitySlots: 5 },
    ],
    20,
  )
  const groups = aggregateSubWarehouseStats(areas)
  eq(groups.length, 1)
  const group = groups[0]
  eq(group.subWarehouseName, '1号仓')
  eq(group.warehouseName, '广州仓')
  eq(group.capacitySlots, 20)
  eq(group.areaCodes, ['AB', 'CE', 'FK'])
  eq(group.areaCount, 3)
  eq(group.rows.length, 2)
  eq(group.usedSlots, 6)
  eq(group.needSlots, 1)
  eq(group.totalSlots, 7)
  eq(group.utilization, 0.35, '7 ÷ 20，不是 (2/5 + 4/10 + 0/5) ÷ 3')
  eq(group.remaining, 13)
  eq(group.status.key, 'ok')
  eq(group.stockKg, 300)
  eq(group.inRolls, 30)
  eq(group.transitKg, 50)
  eq(group.trRolls, 5)
  eq(group.totalStockKg, 350)
  eq(group.totalRolls, 35)
  eq(group.inflowKg, 30)
  eq(group.outflowKg, 30)
  eq(group.netKg, 0)
  eq(group.warningCount, 1)
})

ok('TC-H08', '备货明细搜索只按品名 / 颜色匹配，预警筛选保留紧急 / 常规', () => {
  const rows = [
    { skuId: 'a', product: '网A', color: '本白', areaCode: 'AB', stockKg: 10 },
    { skuId: 'b', product: '网B', color: '黑色', areaCode: 'CE', stockKg: 20 },
  ]
  eq(filterDetailRows(rows, { search: 'AB' }).length, 0, '不按库位搜索')
  eq(filterDetailRows(rows, { search: '黑色' }).map((row) => row.skuId), ['b'])
  const warnRows = [
    { skuId: 'r', product: '网R', color: '红', areaCode: 'AB', stockKg: 10, urgencyTone: 'red' },
    { skuId: 'y', product: '网Y', color: '黄', areaCode: 'AB', stockKg: 20, urgencyTone: 'yellow' },
    { skuId: 'g', product: '网G', color: '绿', areaCode: 'AB', stockKg: 30, urgencyTone: 'green' },
  ]
  eq(filterDetailRows(warnRows, { warn: 'warn' }).map((row) => row.skuId).sort(), ['r', 'y'], '仅缺货预警 = 紧急 / 常规')
  eq(filterDetailRows(warnRows, { warn: '' }).length, 3, '全部预警')
})

ok('TC-H12', '备货明细主表按 SPU（品名）聚合全部颜色，再按颜色下钻', () => {
  const rows = [
    { skuId: 'A|白', product: '网A', color: '本白', areaCode: 'AB', stockKg: 10, inRolls: 1, usedSlots: 1, transitKg: 2, trRolls: 1, needSlots: 1, gapKg: 3, normalStock: 10, urgencyTone: 'red', gradeKey: 's', gradeLabel: 'S' },
    { skuId: 'A|黑', product: '网A', color: '黑色', areaCode: 'CE', stockKg: 5, inRolls: 1, usedSlots: 1, transitKg: 1, trRolls: 0, needSlots: 0, gapKg: 0, normalStock: 5, urgencyTone: 'green', gradeKey: 's', gradeLabel: 'S' },
    { skuId: 'B|白', product: '网B', color: '本白', areaCode: 'AB', stockKg: 7, inRolls: 1, usedSlots: 1, transitKg: 0, trRolls: 0, needSlots: 0, gapKg: 0, normalStock: 0, urgencyTone: 'green', gradeKey: 'a', gradeLabel: 'A' },
  ]
  const grouped = groupSpuRows(rows, {
    areaRemainingByCode: new Map([
      ['AB', 100],
      ['CE', 50],
    ]),
  })
  eq(grouped.length, 2, '同品名多颜色合并为一行')
  const first = grouped.find((row) => row.product === '网A')
  eq(first.colorCount, 2)
  eq(first.colors, ['本白', '黑色'])
  eq(first.stockKg, 15)
  eq(first.inRolls, 2)
  eq(first.areaDisplay, '2 个区')
  eq(first.areaRemaining, 150, '涉及区域剩余合计')
  eq(first.gapKg, 3)
  eq(first.warningCount, 1)
  eq(filterSpuRows(grouped, { warn: 'warn' }).map((row) => row.product), ['网A'])
  eq(filterSpuRows(grouped, { search: '黑色' }).map((row) => row.product), ['网A'], '颜色搜索命中所在 SPU')
  eq(filterSpuRows(grouped, { area: 'AB' }).map((row) => row.product), ['网A', '网B'])
  eq(filterSpuRows(grouped, { area: 'CE' }).map((row) => row.product), ['网A'])
})

ok('TC-H10', '回货表按 SKU / 回货日期汇总为真实流入', () => {
  const returnRows = [
    ['品名A', '1#黑', '2026-07-03', 120.5, 'C1', 'T1', '染厂A', '供应商A', '跟单A', '2026-06-30', 3, 'A+', '备注1'],
    ['品名A', '1#黑', '2026-07-03', 80, 'C2', 'T2', '染厂A', '供应商A', '跟单A', '2026-06-29', 4, 'A', '备注2'],
    ['品名B', '2#红', '2026-07-04', 50, '', '', '染厂B', '供应商B', '跟单B', '', null, '', ''],
    ['未知品', '3#白', '2026-07-05', 10, '', '', '', '', '', '', null, '', ''],
    ['品名A', '1#黑', '2026-12-10', 99, '', '', '', '', '', '', null, '', ''],
  ]
  const rows = [{ skuId: '品名A|1#黑' }, { skuId: '品名B|2#红' }]
  const result = buildReturnInboundFlows(returnRows, rows, {
    dateFrom: '2026-07-01',
    dateTo: '2026-12-09',
  })
  const events = result.flowsBySku.get('品名A|1#黑') ?? []
  eq(events.length, 1)
  eq(events[0].date, '2026-07-03')
  eq(events[0].qtyKg, 200.5)
  eq(events[0].direction, 'in')
  eq(events[0].simulated, false)
  eq(events[0].source, 'return-ledger')
  eq(result.stats.sourceRows, 4)
  eq(result.stats.matchedRows, 3)
  eq(result.stats.unmatchedRows, 1)
  eq(result.stats.outsideRangeRows, 1)
  eq(result.stats.aggregatedEvents, 2)
})

ok('TC-H11', '回货记录按 SKU 分组、倒序排列并可用于回货明细', () => {
  const returnRows = [
    ['品名A', '1#黑', '2026-07-03', 120.5, 'C1', 'T1', '染厂A', '供应商A', '跟单A', '2026-06-30', 3, 'A+', '备注1'],
    ['品名A', '1#黑', '2026-07-04', 80, 'C2', 'T2', '染厂A', '供应商A', '跟单A', '2026-06-29', 4, 'A', '备注2'],
    ['未知品', '3#白', '2026-07-05', 10, '', '', '', '', '', '', null, '', ''],
  ]
  const rows = [{ skuId: '品名A|1#黑' }]
  const result = buildReturnRecordsBySku(returnRows, rows)
  const records = result.bySku.get('品名A|1#黑') ?? []
  eq(records.length, 2)
  eq(records[0].returnDate, '2026-07-04')
  eq(records[0].qtyKg, 80)
  eq(records[0].cardNo, 'C2')
  eq(records[0].factory, '染厂A')
  eq(records[0].durationDays, 4)
  eq(records[0].simulated, false)
  eq(result.stats.unmatchedRows, 1)

  const balance = buildBalanceView(
    [
      {
        skuId: '品名A|1#黑',
        product: '品名A',
        color: '1#黑',
        gradeKey: 'a',
        gradeLabel: 'A',
        warehouseId: 'GZ',
        warehouseName: '广州仓',
        areaCode: 'AB',
      },
    ],
    { mode: 'batch' },
    {
      batchDetail: true,
      returnsBySku: result.bySku,
      returnRecordsAvailable: true,
    },
  )
  eq(balance.source, 'return-ledger')
  eq(balance.rows.length, 2)
  eq(balance.summary.qtyKg, 200.5)
})

console.log('\n================ TEST SUMMARY ================')
console.log(`TOTAL: ${passed + failed}  PASS: ${passed}  FAIL: ${failed}`)
if (failures.length) {
  console.log('\n失败用例:')
  for (const f of failures) console.log(`  ${f.id} ${f.desc}`)
}
process.exit(failed ? 1 : 0)
