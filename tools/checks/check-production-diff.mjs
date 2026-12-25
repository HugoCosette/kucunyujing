// 生产中按行比对自检：node tools/checks/check-production-diff.mjs（任意目录执行均可）
// 覆盖：停留 / 退出 / 新进入 / 部分到账 / 同日新进 + 老出 / 重复行待核实 / 少排 / 多排。
import { buildImportDiff, captureImportBaseline } from '../../src/data/importDiff.js'
import { diffProductionRows } from '../../src/data/productionDiff.js'
import { applyAutoVoid } from '../../src/purchase/autoVoid.js'
import { ORDER_STATUS } from '../../src/purchase/validate.js'
import { runCleaning } from '../cleaning/engine.mjs'

const failures = []
function check(label, actual, expected) {
  if (actual !== expected) failures.push(`${label}：期望 ${expected}，实际 ${actual}`)
}
function near(label, actual, expected) {
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > 0.01) {
    failures.push(`${label}：期望 ${expected}，实际 ${actual}`)
  }
}

function row(skuId, cardNo, weightKg, extra = {}) {
  return {
    skuId,
    cardNo,
    orderDate: '2026-01-01',
    inboundDate: '2026-01-05',
    factory: '测试染厂',
    weightKg,
    ...extra,
  }
}

function item(skuId, pendingKg = 0) {
  return { skuId, product: `${skuId}品名`, color: `${skuId}色`, pendingKg }
}

function diffRows(previousRows, currentRows, pendingKg = 0, previousPending = pendingKg) {
  const baseline = {
    items: new Map([[previousRows[0]?.skuId ?? currentRows[0]?.skuId, item(previousRows[0]?.skuId ?? currentRows[0]?.skuId, previousPending)]]),
    productionRows: previousRows,
  }
  return buildImportDiff(baseline, [item(previousRows[0]?.skuId ?? currentRows[0]?.skuId, pendingKg)], {
    productionRows: currentRows,
  })
}

function kinds(diff) {
  return diff.rows.map((entry) => `${entry.kind}:${entry.from}->${entry.to}:${entry.amount}`)
}

// 1. 同批次停留
{
  const result = diffProductionRows([row('A', 'C1', 2400)], [row('A', 'C1', 2400)])
  near('停留 · 进入 0', result.get('A').enteredKg, 0)
  near('停留 · 退出 0', result.get('A').exitedKg, 0)
  check('停留 · unchanged', result.get('A').unchangedRows.length, 1)
}

// 2. 批次退出
{
  const result = diffProductionRows([row('A', 'C1', 2400)], [])
  near('退出 · 退出 2400', result.get('A').exitedKg, 2400)
  near('退出 · 进入 0', result.get('A').enteredKg, 0)
}

// 3. 同日新批次进入 + 老批次退出：订单不能误作废
{
  const diff = diffRows([row('A', 'C1', 2400)], [row('A', 'C2', 2400)], 2400, 2400)
  near('重叠 · 进仓 2400', diff.summary.toStockKg, 2400)
  near('重叠 · 进入生产 2400', diff.summary.toProducingKg, 2400)
  near('重叠 · 作废 0', diff.summary.voidedKg, 0)
  check('重叠 · 行数', diff.rows.length, 2)
}

// 4. 老批次退出、没有新批次：订单作废
{
  const diff = diffRows([row('A', 'C1', 2400)], [], 2400, 2400)
  near('无进入 · 作废 2400', diff.summary.voidedKg, 2400)
  check('无进入 · review=false', diff.rows.find((entry) => entry.kind === 'voided')?.review, false)
}

// 5. 同批次重量变小：部分到账
{
  const result = diffProductionRows([row('A', 'C1', 2400)], [row('A', 'C1', 1200)])
  near('部分到账 · 退出 1200', result.get('A').exitedKg, 1200)
  near('部分到账 · 进入 0', result.get('A').enteredKg, 0)
}

// 6. 完全相同的重复行 + 有昨日已下单：标待核实，不自动取消
{
  const previous = [row('A', 'C1', 2400), row('A', 'C1', 2400)]
  const current = [row('A', 'C1', 2400), row('A', 'C1', 2400)]
  const diff = diffRows(previous, current, 2400, 2400)
  const voided = diff.rows.find((entry) => entry.kind === 'voided')
  check('重复行 · review=true', voided?.review, true)
  const cancelled = []
  applyAutoVoid(diff, {
    orders: [
      {
        id: 'o1',
        skuId: 'A',
        status: ORDER_STATUS.ACTIVE,
        quantity: 2400,
        receivedQty: 0,
        submittedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    from: '2026-01-01T00:00:00.000Z',
    to: '2026-01-02T00:00:00.000Z',
    cancelOrders: (ids) => cancelled.push(...ids),
  })
  check('重复行 · 不自动取消', cancelled.length, 0)
}

// 7. 少排：进入 2160，差额 240 只标「少下」，不生成作废行
{
  const diff = diffRows([row('A', 'C1', 1000)], [row('A', 'C2', 2160)], 2400, 2400)
  near('少排 · 进入 2160', diff.summary.toProducingKg, 2160)
  near('少排 · 少下 240', diff.summary.shortKg, 240)
  near('少排 · 作废 0', diff.summary.voidedKg, 0)
  near('少排 · 进仓 1000', diff.summary.toStockKg, 1000)
  check('少排 · 没有作废行', diff.rows.some((entry) => entry.kind === 'voided'), false)
  check(
    '少排 · 生产中行带少下 240',
    diff.rows.find((entry) => entry.kind === 'toProducing')?.shortKg,
    240,
  )

  const cancelled = []
  applyAutoVoid(diff, {
    orders: [
      {
        id: 'o1',
        skuId: 'A',
        status: ORDER_STATUS.ACTIVE,
        quantity: 2400,
        receivedQty: 0,
        submittedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    from: '2026-01-01T00:00:00.000Z',
    to: '2026-01-02T00:00:00.000Z',
    cancelOrders: (ids) => cancelled.push(...ids),
  })
  check('少排 · 整单不可拆，不取消订单', cancelled.length, 0)
  check('少排 · 少下仍挂在生产中行', diff.rows.find((entry) => entry.kind === 'toProducing')?.shortKg, 240)
}

// 7.1 同 SKU 两张单：一张进排期、一张没进 → 只有没进的那张整单作废
{
  const diff = diffRows([row('A', 'C1', 1000)], [row('A', 'C2', 2400)], 4800, 4800)
  near('两张单 · 进入 2400', diff.summary.toProducingKg, 2400)
  near('两张单 · 少下 2400', diff.summary.shortKg, 2400)
  near('两张单 · 作废 0（还没匹配到整单）', diff.summary.voidedKg, 0)

  const cancelled = []
  applyAutoVoid(diff, {
    orders: [
      {
        id: 'o1',
        skuId: 'A',
        status: ORDER_STATUS.ACTIVE,
        quantity: 2400,
        receivedQty: 0,
        submittedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'o2',
        skuId: 'A',
        status: ORDER_STATUS.ACTIVE,
        quantity: 2400,
        receivedQty: 0,
        submittedAt: '2026-01-01T01:00:00.000Z',
      },
    ],
    from: '2026-01-01T00:00:00.000Z',
    to: '2026-01-02T00:00:00.000Z',
    cancelOrders: (ids) => cancelled.push(...ids),
  })
  check('两张单 · 取消先提交的那张', cancelled.join(','), 'o1')
  check('两张单 · 只剩一条作废行', diff.rows.filter((entry) => entry.kind === 'voided').length, 1)
  check('两张单 · 作废 2400', diff.rows.find((entry) => entry.kind === 'voided')?.amount, 2400)
  check('两张单 · 少下清零', diff.rows.find((entry) => entry.kind === 'toProducing')?.shortKg, 0)
}

// 8. 多排：实际进排期 2640，并成一行标「多下 240」（不再单列外部）
{
  const diff = diffRows([row('A', 'C1', 1000)], [row('A', 'C2', 2640)], 2400, 2400)
  const producing = diff.rows.find((entry) => entry.from === 'pendingOrder')
  check('多排 · 一行进排期 2640（实际量）', producing?.amount, 2640)
  check('多排 · 标注多下 240', producing?.extraKg, 240)
  check('多排 · 少下 0', producing?.shortKg, 0)
  check('多排 · 没有单独的外部行', diff.rows.some((entry) => entry.from === 'external'), false)
  near('多排 · 进入生产合计 2640', diff.summary.toProducingKg, 2640)
  near('多排 · 作废 0', diff.summary.voidedKg, 0)
  near('多排 · 进仓 1000', diff.summary.toStockKg, 1000)
}

// 8.1 昨天没下单、今天排期里出现新批次：这才是「外部」（外单 / 提前备货）
{
  const baseline = {
    items: new Map([['A', { skuId: 'A', producing: 0, pendingKg: 0 }]]),
    productionRows: [],
  }
  const diff = buildImportDiff(baseline, [{ skuId: 'A', producing: 1200 }], {
    productionRows: [row('A', 'C9', 1200)],
  })
  check('外部 · 一行 1200', diff.rows.find((entry) => entry.from === 'external')?.amount, 1200)
  check('外部 · 没有多下标注', diff.rows.some((entry) => entry.extraKg > 0), false)
}

// 9. 新 SKU（导入前主面板没有、本次总表有）：按主面板 SKU 集合差记「新增」，不要求有排期量
{
  const baseline = {
    items: new Map([['A', item('A', 0)]]),
    productionRows: [row('A', 'C1', 1000)],
  }
  const diff = buildImportDiff(baseline, [item('A'), item('B')], {
    productionRows: [row('A', 'C1', 1000), row('B', 'B1', 800)],
  })
  const added = diff.rows.find((entry) => entry.kind === 'added')
  check('新增 SKU · 记新增', added?.skuId, 'B')
  check('新增 SKU · 原状态为空', added?.from, 'new')
  check('新增 SKU · 新状态主面板', added?.to, 'panel')
  check('新增 SKU · 变化数量留空', added?.amount, null)
  check('新增 SKU · summary.added = 1', diff.summary.added, 1)
  check('新增 SKU · 不重复出生产中', diff.rows.some((entry) => entry.kind === 'toProducing'), false)
  near('新增 SKU · 进仓 0', diff.summary.toStockKg, 0)
}

// 9.1 新 SKU 没有任何排期 / 生产中量，仍按主面板 SKU 集合差记新增
{
  const baseline = captureImportBaseline([item('A')], null, [row('A', 'C1', 1000)])
  const diff = buildImportDiff(
    baseline,
    [item('A'), { skuId: 'B|红', product: 'B', color: '红' }],
    { productionRows: [row('A', 'C1', 1000)] },
  )
  const added = diff.rows.find((entry) => entry.kind === 'added')
  check('新增无排期 · 记新增', added?.skuId, 'B|红')
  check('新增无排期 · 品名颜色取总表行', `${added?.product}/${added?.color}`, 'B/红')
  check('新增无排期 · 变化数量留空', added?.amount, null)
}

// 9.2 只监控新增：主面板少的 SKU 不再产出「消失」行
{
  const baseline = captureImportBaseline([item('A'), item('B')], null, [row('A', 'C1', 1000)])
  const diff = buildImportDiff(baseline, [item('A')], {
    productionRows: [row('A', 'C1', 1000)],
  })
  check('消失 · 不再产出消失行', diff.rows.some((entry) => entry.kind === 'removed'), false)
  check('消失 · summary.removed 恒 0', diff.summary.removed, 0)
}

// 9.3 不再有消失行，但昨日已下单没进排期的作废提示照常（订单自动取消不受影响）
{
  const baseline = captureImportBaseline(
    [
      { skuId: 'A', producing: 0 },
      { skuId: 'B', producing: 0 },
    ],
    new Map([['B', 1200]]),
    [row('A', 'C1', 1000)],
  )
  const diff = buildImportDiff(baseline, [item('A')], {
    dataDate: '2026-01-02',
    productionRows: [row('A', 'C1', 1000)],
  })
  check('消失场景 · 无消失行', diff.rows.some((entry) => entry.kind === 'removed'), false)
  const voided = diff.rows.find((entry) => entry.kind === 'voided' && entry.skuId === 'B')
  near('消失场景 · 作废量 1200', voided?.amount, 1200)
  const cancelled = []
  applyAutoVoid(diff, {
    orders: [
      {
        id: 'o3',
        skuId: 'B',
        status: ORDER_STATUS.ACTIVE,
        quantity: 1200,
        receivedQty: 0,
        submittedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    from: '2026-01-01T00:00:00.000Z',
    to: '2026-01-02T00:00:00.000Z',
    cancelOrders: (ids) => cancelled.push(...ids),
  })
  check('消失场景 · 自动取消订单', cancelled.join(','), 'o3')
}

// 9.4 手工添加的 SKU（MANUAL-####）不是分表来的，不参与新增（也不产消失行）
{
  const baseline = captureImportBaseline(
    [
      item('A'),
      { skuId: 'MANUAL-0001', product: '手工', color: '红' },
    ],
    null,
    [],
  )
  const diff = buildImportDiff(
    baseline,
    [
      item('A'),
      { skuId: 'MANUAL-0002', product: '手工2', color: '蓝' },
    ],
    { productionRows: [] },
  )
  check('手工 SKU · 不进新增', diff.rows.some((entry) => entry.kind === 'added'), false)
  check('手工 SKU · 无消失行', diff.rows.some((entry) => entry.kind === 'removed'), false)
}

// 9.5 SKU 集合不变：普通一天导入不报新增（即使排期有进出），也不产消失行
{
  const baseline = captureImportBaseline([item('A')], null, [row('A', 'C1', 1000)])
  const diff = buildImportDiff(baseline, [item('A')], {
    productionRows: [row('A', 'C2', 1200)],
  })
  check('集合不变 · 无新增', diff.rows.some((entry) => entry.kind === 'added'), false)
  check('集合不变 · 无消失行', diff.rows.some((entry) => entry.kind === 'removed'), false)
}

// 10. 上一份快照没有排期明细（升级前的旧快照）：聚合口径的作废不自动执行
{
  const baseline = captureImportBaseline(
    [
      { skuId: 'A', producing: 1200 },
      { skuId: 'B', producing: 0 },
    ],
    new Map([
      ['A', 1200],
      ['B', 1200],
    ]),
    [],
  )
  const diff = buildImportDiff(baseline, [
    { skuId: 'A', producing: 1200 },
    { skuId: 'B', producing: 0 },
  ])
  const voidedA = diff.rows.find((entry) => entry.skuId === 'A' && entry.kind === 'voided')
  const voidedB = diff.rows.find((entry) => entry.skuId === 'B' && entry.kind === 'voided')
  check('旧快照 · 有在产的 SKU 作废标待核实', voidedA?.review, true)
  check('旧快照 · 本来就没有在产的 SKU 仍可直接作废', voidedB?.review, false)

  const orders = ['A', 'B'].map((skuId, index) => ({
    id: `o${index + 1}`,
    skuId,
    status: ORDER_STATUS.ACTIVE,
    quantity: 1200,
    receivedQty: 0,
    submittedAt: '2026-01-01T00:00:00.000Z',
  }))
  const cancelled = []
  applyAutoVoid(diff, {
    orders,
    from: '2026-01-01T00:00:00.000Z',
    to: '2026-01-02T00:00:00.000Z',
    cancelOrders: (ids) => cancelled.push(...ids),
  })
  check('旧快照 · 只取消确定没进排期的单', cancelled.join(','), 'o2')
}

// 10.1 上一份没有排期明细，但本次排期行带「下单日期 = 数据日」：仍能认出昨天下的单进了排期
{
  const baseline = captureImportBaseline(
    [{ skuId: 'A', producing: 1200 }],
    new Map([['A', 1200]]),
    [],
  )
  const diff = buildImportDiff(baseline, [{ skuId: 'A', producing: 1200 }], {
    dataDate: '2026-01-02',
    productionRows: [row('A', 'C2', 1200, { orderDate: '2026-01-02' })],
  })
  near('无上一份明细 · 进入生产 1200', diff.summary.toProducingKg, 1200)
  near('无上一份明细 · 作废 0', diff.summary.voidedKg, 0)
  check('无上一份明细 · 没有作废行', diff.rows.some((entry) => entry.kind === 'voided'), false)
  check('无上一份明细 · 没有待核实行', diff.rows.some((entry) => entry.review), false)
}

// 10.2 上一份没有排期明细、本次排期有行但下单日期对不上：仍然算进了排期（按该 SKU 今天的排期总量）
{
  const baseline = captureImportBaseline(
    [{ skuId: 'A', producing: 1200 }],
    new Map([['A', 1200]]),
    [],
  )
  const diff = buildImportDiff(baseline, [{ skuId: 'A', producing: 1200 }], {
    dataDate: '2026-01-02',
    productionRows: [row('A', 'C2', 1200, { orderDate: '2025-12-30' })],
  })
  const producing = diff.rows.find((entry) => entry.kind === 'toProducing')
  check('无明细 · 匹配到 SKU 就算进排期', producing?.amount, 1200)
  check('无明细 · 没有作废行', diff.rows.some((entry) => entry.kind === 'voided'), false)
}

// 10.3 上一份没有排期明细时，多下同样并进一行标注
{
  const baseline = captureImportBaseline(
    [{ skuId: 'A', producing: 0 }],
    new Map([['A', 2400]]),
    [],
  )
  const diff = buildImportDiff(baseline, [{ skuId: 'A', producing: 2880 }], {
    dataDate: '2026-01-02',
    productionRows: [row('A', 'C2', 2880, { orderDate: '2026-01-02' })],
  })
  const producing = diff.rows.find((entry) => entry.kind === 'toProducing')
  check('无明细多下 · 实际 2880', producing?.amount, 2880)
  check('无明细多下 · 多下 480', producing?.extraKg, 480)
  check('无明细多下 · 没有外部行', diff.rows.some((entry) => entry.from === 'external'), false)
}

// 11. 清洗引擎输出排期明细（生产卡号 / 下单日期 / 进仓日期 / 染厂 / 重量）
{
  const { productionRows } = await runCleaning({
    readRecords: (source, fields, handle) => {
      if (source.label === '产品资料') {
        handle({ 品名: 'P', 颜色: 'C', 单位: '公斤' })
      }
      if (source.label === '生产排单') {
        handle({
          品名: 'P',
          颜色: 'C',
          实际胚布用量: '1200',
          生产卡号: 'C1',
          下单日期: '2026-01-01',
          进仓日期: '2026-01-05',
          染厂名称: 'F',
        })
        handle({
          品名: 'P',
          颜色: 'C',
          实际胚布用量: '800',
          生产卡号: 'C2',
          下单日期: '2026-01-01',
          进仓日期: '2026-01-06',
          染厂名称: 'F',
        })
      }
    },
  })
  check('排期明细 · 行数', productionRows.length, 2)
  check('排期明细 · 卡号', productionRows[0].cardNo, 'C1')
  near('排期明细 · 重量', productionRows[1].weightKg, 800)
}

// 12. 排期里出现、但导入前后主面板都没有的 SKU（不在字典 / 不在总表）：不属于主面板变化，不算新增
{
  const diff = buildImportDiff(
    { items: new Map([['A', item('A')]]), productionRows: [row('A', 'C1', 1000)] },
    [item('A')],
    { productionRows: [row('新外单|1#黑色', 'C9', 1200)] },
  )
  check('排期未知 SKU · 不算新增', diff.rows.some((entry) => entry.kind === 'added'), false)
  check('排期未知 SKU · 也不另列生产中', diff.rows.some((entry) => entry.kind === 'toProducing'), false)
}

// 13. diff 记录本次导入缺出码率的新 SKU 名单（给弹窗「新增缺出码率」用；按品名+颜色去重）
{
  const diff = buildImportDiff(
    { items: new Map([['A', item('A')]]), productionRows: [] },
    [item('A')],
    {
      missingRateSkus: [
        { product: '新品G', color: '测试色G', treeCategory: '新分类', inLedger: true },
        { product: '新品G', color: '测试色G', treeCategory: '新分类' },
        { product: ' ', color: 'x' },
      ],
    },
  )
  check('缺出码率名单 · 去重 1 条', diff.missingRateSkus.length, 1)
  check('缺出码率名单 · 品名', diff.missingRateSkus[0].product, '新品G')
  check('缺出码率名单 · 颜色', diff.missingRateSkus[0].color, '测试色G')
  check('缺出码率名单 · 分类', diff.missingRateSkus[0].treeCategory, '新分类')
  check('缺出码率名单 · 空品名剔除', diff.missingRateSkus.some((entry) => !entry.product), false)
}

if (failures.length) {
  console.error(`✗ 生产中按行比对未通过（${failures.length} 项）：`)
  for (const failure of failures) console.error(`  · ${failure}`)
  process.exitCode = 1
} else {
  console.log('✓ 生产中按行比对全部通过')
}
