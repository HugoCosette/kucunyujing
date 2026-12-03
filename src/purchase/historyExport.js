// 下单导出的 Excel：
// - 下单历史子面板仍用「批次汇总 + 分订单明细」两张表（buildHistoryExportSheets）；
// - 采购下单页统一用单张「下单明细」（buildOrderListSheet）。
// 两者都从订单流水取数，导出的都是「筛选后屏幕上看得到的那些行」。
import { saveWorkbook } from '../utils/xlsxWrite.js'
import { formatHistoryMoment, percentText, vatTextOf } from './history.js'
import { quantityModeOf } from './validate.js'

const BATCH_HEADERS = [
  '批次号',
  '确认时间',
  '月份',
  'SKU 数',
  '分订单',
  '作废单',
  '下单（kg）',
  '已到货（kg）',
  '待收（kg）',
  '到货进度',
  '状态',
]

const ORDER_HEADERS = [
  '批次号',
  '确认时间',
  '品名',
  '颜色',
  '唯一标识',
  '染厂',
  '分单人员',
  '下单方式 / 缸型',
  '下单（kg）',
  '已到货（kg）',
  '待收（kg）',
  '状态',
  '到货记录',
  '撤回记录',
  '改单次数',
  '备注',
]

/** batches: filterHistory() 返回的批次数组。数量字段保持数字，方便在 Excel 里再算。 */
export function buildHistoryExportSheets(batches) {
  const list = Array.isArray(batches) ? batches : []
  const batchRows = [BATCH_HEADERS]
  const orderRows = [ORDER_HEADERS]

  for (const batch of list) {
    batchRows.push([
      batch.code,
      formatHistoryMoment(batch.submittedAt),
      batch.month,
      batch.skuCount,
      batch.orderCount,
      batch.cancelledCount,
      batch.quantity,
      batch.received,
      batch.pending,
      percentText(batch.progress),
      batch.stateLabel,
    ])
    for (const row of batch.orders ?? []) {
      orderRows.push([
        batch.code,
        formatHistoryMoment(row.submittedAt),
        row.product,
        row.color,
        row.skuId,
        row.factoryName,
        row.assignee,
        vatTextOf(row),
        row.quantity,
        row.received,
        row.pending,
        row.stateLabel,
        row.receiptCount,
        row.voidedReceiptCount,
        row.revisionCount,
        row.note,
      ])
    }
  }

  return [
    {
      name: '批次汇总',
      rows: batchRows,
      widths: [18, 18, 10, 8, 9, 9, 12, 12, 12, 10, 16],
    },
    {
      name: '分订单明细',
      rows: orderRows,
      widths: [18, 18, 22, 16, 20, 16, 12, 20, 12, 12, 12, 14, 10, 10, 10, 24],
    },
  ]
}

// 采购下单页的导出只有一张「下单明细」：品名 / 颜色 / 染厂 / 分单人员 / 下单方式 / 缸数 / 缸型 / 下单量 / 备注。
// 按公斤的行没有缸，缸数与缸型留空；下单量单位是公斤。
export const ORDER_LIST_HEADERS = [
  '品名',
  '颜色',
  '染厂',
  '分单人员',
  '下单方式',
  '缸数',
  '缸型（公斤）',
  '下单量',
  '备注',
]

function cellText(value) {
  return String(value ?? '').trim()
}

function orderListRow(order) {
  const isVat = quantityModeOf(order) === 'vat'
  const vatCount = Number(order?.vatCount)
  const kgPerVat = Number(order?.kgPerVat)
  return [
    cellText(order?.product),
    cellText(order?.color),
    cellText(order?.factoryName) || '未指定染厂',
    cellText(order?.assignee),
    isVat ? '按缸' : '按公斤',
    isVat && vatCount >= 1 ? Math.round(vatCount) : '',
    isVat && kgPerVat > 0 ? kgPerVat : '',
    Number(order?.quantity) || 0,
    cellText(order?.note),
  ]
}

/** orders 既可以是订单流水里的原始订单行，也可以是下单历史聚合后的分订单行。 */
export function buildOrderListSheet(orders) {
  const rows = [ORDER_LIST_HEADERS]
  for (const order of Array.isArray(orders) ? orders : []) rows.push(orderListRow(order))
  return {
    name: '下单明细',
    rows,
    widths: [22, 16, 16, 14, 10, 8, 12, 12, 24],
  }
}

export function exportOrderListWorkbook(orders, { baseName = '采购下单', scopeLabel = '' } = {}) {
  const list = Array.isArray(orders) ? orders : []
  saveWorkbook([buildOrderListSheet(list)], buildHistoryExportFileName(scopeLabel, baseName))
  return { orderCount: list.length }
}

/** scopeLabel 写明导出范围（如 2026-11 / 2026-11-23 / 2026-11-01_2026-11-23）。 */
export function buildHistoryExportFileName(scopeLabel = '', baseName = '下单历史') {
  const timestamp = new Date().toLocaleString('sv-SE').replace(/[: ]/g, '-')
  const scope = String(scopeLabel ?? '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .trim()
  return `${baseName}${scope ? `-${scope}` : ''}-${timestamp}.xlsx`
}

export function exportOrderWorkbook(batches, { baseName = '下单历史', scopeLabel = '' } = {}) {
  const list = Array.isArray(batches) ? batches : []
  saveWorkbook(buildHistoryExportSheets(list), buildHistoryExportFileName(scopeLabel, baseName))
  return {
    batchCount: list.length,
    orderCount: list.reduce((sum, batch) => sum + (batch.orders?.length ?? 0), 0),
  }
}
