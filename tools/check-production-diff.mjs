// 生产中按行比对自检：node tools/check-production-diff.mjs
// 覆盖：停留 / 退出 / 新进入 / 部分到账 / 同日新进 + 老出 / 重复行待核实 / 少排 / 多排。
import { buildImportDiff } from '../src/data/importDiff.js'
import { diffProductionRows } from '../src/data/productionDiff.js'
import { applyAutoVoid } from '../src/purchase/autoVoid.js'
import { ORDER_STATUS } from '../src/purchase/validate.js'
import { runCleaning } from '../tools/cleaning/engine.mjs'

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

// 7. 少排：进入 2160，作废 240
{
  const diff = diffRows([row('A', 'C1', 1000)], [row('A', 'C2', 2160)], 2400, 2400)
  near('少排 · 进入 2160', diff.summary.toProducingKg, 2160)
  near('少排 · 作废 240', diff.summary.voidedKg, 240)
  near('少排 · 进仓 1000', diff.summary.toStockKg, 1000)
}

// 8. 多排：进入 2400，外部 240
{
  const diff = diffRows([row('A', 'C1', 1000)], [row('A', 'C2', 2640)], 2400, 2400)
  check(
    '多排 · 待排期进入 2400',
    diff.rows.find((entry) => entry.from === 'pendingOrder')?.amount,
    2400,
  )
  check(
    '多排 · 外部 240',
    diff.rows.find((entry) => entry.from === 'external')?.amount,
    240,
  )
  near('多排 · 进入生产合计 2640', diff.summary.toProducingKg, 2640)
  near('多排 · 作废 0', diff.summary.voidedKg, 0)
  near('多排 · 进仓 1000', diff.summary.toStockKg, 1000)
}

// 9. 新 SKU 无昨日已下单：记新增
{
  const baseline = {
    items: new Map([['A', item('A', 0)]]),
    productionRows: [row('A', 'C1', 1000)],
  }
  const diff = buildImportDiff(baseline, [item('A'), item('B')], {
    productionRows: [row('A', 'C1', 1000), row('B', 'B1', 800)],
  })
  const added = diff.rows.find((entry) => entry.kind === 'added')
  near('新增 SKU · 新增 800', added?.amount, 800)
  near('新增 SKU · 进仓 0', diff.summary.toStockKg, 0)
}

// 10. 清洗引擎输出排期明细（生产卡号 / 下单日期 / 进仓日期 / 染厂 / 重量）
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
          进仓重量: '1200',
          生产卡号: 'C1',
          下单日期: '2026-01-01',
          进仓日期: '2026-01-05',
          染厂名称: 'F',
        })
        handle({
          品名: 'P',
          颜色: 'C',
          进仓重量: '800',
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

if (failures.length) {
  console.error(`✗ 生产中按行比对未通过（${failures.length} 项）：`)
  for (const failure of failures) console.error(`  · ${failure}`)
  process.exitCode = 1
} else {
  console.log('✓ 生产中按行比对全部通过')
}
