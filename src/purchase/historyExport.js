// 下单导出的 Excel：
// - 下单历史子面板导出单张「分订单」表，列与面板一致（buildHistoryExportSheets）；
// - 采购下单页统一用单张「下单明细」（buildOrderListSheet）。
// 两者都从订单流水取数，导出的都是「筛选后屏幕上看得到的那些行」。
import { saveWorkbook } from '../utils/xlsxWrite.js'
import { quantityModeOf } from './validate.js'

const ORDER_HEADERS = [
  '品名',
  '颜色',
  '染厂',
  '分单人员',
  '下单方式',
  '缸型',
  '下单（kg）',
  '备注',
]

function orderModeText(row) {
  if (row.quantityMode === 'kg') return '按公斤'
  if (row.quantityMode === 'vat') return '按缸'
  if (row.vatCount && row.kgPerVat) return '按缸'
  return ''
}

function orderVatText(row) {
  if (row.quantityMode === 'kg') return ''
  if (!row.vatCount || !row.kgPerVat) return ''
  return `${row.vatCount} 缸 × ${row.kgPerVat} 公斤/缸`
}

/** batches: filterHistory() 返回的批次数组。数量字段保持数字，方便在 Excel 里再算。 */
export function buildHistoryExportSheets(batches) {
  const list = Array.isArray(batches) ? batches : []
  const orderRows = [ORDER_HEADERS]

  for (const batch of list) {
    for (const row of batch.orders ?? []) {
      orderRows.push([
        String(row.product || row.skuId || '').trim(),
        String(row.color ?? '').trim(),
        String(row.factoryName ?? '').trim(),
        String(row.assignee ?? '').trim(),
        orderModeText(row),
        orderVatText(row),
        Number(row.quantity) || 0,
        String(row.note ?? '').trim(),
      ])
    }
  }

  return [
    {
      name: '分订单',
      rows: orderRows,
      widths: [22, 16, 16, 12, 10, 20, 12, 24],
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
