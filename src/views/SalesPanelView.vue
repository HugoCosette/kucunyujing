<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import {
  ElButton,
  ElCheckbox,
  ElCheckboxGroup,
  ElInput,
  ElMessage,
  ElOption,
  ElSelect,
} from 'element-plus'
import PanelNavigation from '@/components/PanelNavigation.vue'
import SalesTabs from '@/components/SalesTabs.vue'
import SkuDetailDialog from '@/components/SkuDetailDialog.vue'
import SkuDetailTrigger from '@/components/SkuDetailTrigger.vue'
import TableHeaderHint from '@/components/TableHeaderHint.vue'
import { checkSalesColumnHints, salesColumnHint } from '@/data/columnHints'
import { HEAT_FACTOR_FIELDS } from '@/data/quantityFields'
import { schedulePlanPersist } from '@/data/persistence'
import { refreshSalesCoverage, salesCoverage } from '@/data/salesCoverage'
import { SALES_RATIO_COLUMNS, createSalesTableColumns, monthLabel } from '@/data/salesFields'
import { useInventoryStore } from '@/stores/inventory'
import { groupTableRowsByProduct, toQuantityValue } from '@/utils/productGroups'
import { businessTodayKey } from '@/utils/businessClock'

// 销售表：品名、颜色与 5 个动销指标取主面板数据，按月条数 / 销量 / 订单数由「导入销售表」叠加进来。
// 月份是滚动月桶（YYYY-MM，旧 → 新），列头带年份，跨年不会出现两个「1月」。
const inventoryStore = useInventoryStore()
const inventoryItems = inventoryStore.inventoryItems
const salesSheet = computed(() => inventoryStore.salesSheet)
const sheetMonthKeys = computed(() => salesSheet.value?.monthKeys ?? [])
const productCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

// 月列 = 销售明细湖「参与计算」窗口（数据湖日历上框选的范围）：
// 业务日近一年 = 当前不完整月 + 往前 12 个整月，最多 13 个月，与明细湖口径一一对应。
// 湖索引还没就绪时（首帧 / 隐私模式）退回销售表自己的月桶。
const windowMonthKeys = computed(() => {
  const active = salesCoverage.value?.activeMonthKeys ?? []
  return active.length ? active : sheetMonthKeys.value
})

// —— 列筛选：月份区间 + 指标类型（只展示某些月 / 某些指标）——
const METRIC_OPTIONS = [
  { kind: 'count', label: '条数' },
  { kind: 'sales', label: '销量' },
  { kind: 'order', label: '订单数' },
]
const monthFrom = ref('')
const monthTo = ref('')
const shownMetrics = ref(METRIC_OPTIONS.map((option) => option.kind))

// 起止月按窗口下标取：留空贴到窗口两端，选反了自动对调。
const monthBounds = computed(() => {
  const keys = windowMonthKeys.value
  const fromIndex = keys.indexOf(monthFrom.value)
  const toIndex = keys.indexOf(monthTo.value)
  const from = fromIndex >= 0 ? fromIndex : 0
  const to = toIndex >= 0 ? toIndex : keys.length - 1
  return from <= to ? { from, to } : { from: to, to: from }
})

const monthKeys = computed(() => {
  const keys = windowMonthKeys.value
  if (!keys.length) return keys
  const { from, to } = monthBounds.value
  return keys.slice(from, to + 1)
})

// 销售表自己的月桶 → 数组下标（月份可能超出数据湖窗口，取值时按月份名对齐）。
const sheetMonthIndex = computed(() => {
  const index = new Map()
  sheetMonthKeys.value.forEach((key, offset) => index.set(key, offset))
  return index
})

const PRODUCT_INDEX = 0
const COLOR_INDEX = 1
const MONTH_COLUMN_WIDTH = 92
const tableColumns = computed(() => {
  const shown = new Set(shownMetrics.value)
  // 只过滤月度列（带 monthKey）；客户CR5率虽然也有 kind（percent），但不是月度指标。
  const columns = createSalesTableColumns(monthKeys.value).filter(
    (column) => !column.monthKey || shown.has(column.kind),
  )
  return columns.map((column, index) => ({
    ...column,
    index,
    hint: salesColumnHint(column),
    // 品名 / 颜色是维度列，不排序；派生数据与月数据都可点列头排序。
    sortable: index > COLOR_INDEX,
    width:
      index === PRODUCT_INDEX
        ? 170
        : index === COLOR_INDEX
          ? 130
          : column.kind
            ? MONTH_COLUMN_WIDTH
            : 96,
  }))
})

// —— 表头分组：原始数据（品名 / 颜色）/ 派生数据 / 详细数据（年-月 → 条数·销量·订单数）——
const INFO_COLUMN_COUNT = 2
const staticColumns = computed(() => tableColumns.value.filter((column) => !column.monthKey))
const monthColumns = computed(() => tableColumns.value.filter((column) => column.monthKey))
const derivedColumnCount = computed(() =>
  Math.max(0, staticColumns.value.length - INFO_COLUMN_COUNT),
)
// 有月列时静态列跨「大表头 + 分组」两行，没有月列只跨「大表头」一行。
const headerRowCount = computed(() => (monthColumns.value.length ? 3 : 2))
const monthHeaderGroups = computed(() =>
  monthKeys.value
    .map((monthKey) => {
      const columns = monthColumns.value.filter((column) => column.monthKey === monthKey)
      if (!columns.length) return null
      return {
        key: monthKey,
        label: monthLabel(monthKey),
        index: columns[0].index,
        span: columns.length,
      }
    })
    .filter(Boolean),
)
const METRIC_SHORT_LABELS = { count: '条数', sales: '销量', order: '订单数' }
// 三个大列的分界列下标：原始数据 | 派生数据 | 详细数据，表头与单元格都在这些列的左侧画粗竖线。
const groupDividerIndexes = computed(() => {
  const indexes = new Set()
  if (derivedColumnCount.value > 0) indexes.add(INFO_COLUMN_COUNT)
  const detailStart = tableColumns.value.find((column) => column.monthKey)?.index
  if (detailStart !== undefined) indexes.add(detailStart)
  return indexes
})
// 开发态自检：列增删后忘了补 / 清表头说明时在控制台点名（生产构建不执行）。
if (import.meta.env.DEV) {
  watch(
    tableColumns,
    (columns) => checkSalesColumnHints(columns),
    { immediate: true },
  )
}

// 品名、颜色之后全部是数值列，参与品名父行求和；比例列（客户CR5率）单独按权重列加权平均。
const ratioColumnIndexes = computed(
  () =>
    new Set(
      SALES_RATIO_COLUMNS.map((entry) =>
        tableColumns.value.find((column) => column.key === entry.key)?.index,
      ).filter((index) => index !== undefined),
    ),
)
const quantityColumnIndexes = computed(() =>
  tableColumns.value
    .map((column) => column.index)
    .filter((index) => index > 1 && !ratioColumnIndexes.value.has(index)),
)
const ratioColumns = computed(() =>
  SALES_RATIO_COLUMNS.map((entry) => ({
    index: tableColumns.value.find((column) => column.key === entry.key)?.index ?? -1,
    weightIndex: tableColumns.value.find((column) => column.key === entry.weightKey)?.index ?? -1,
  })),
)

function toCellValue(value) {
  return value === null || value === undefined ? '' : value
}

// 与主面板一致：数值列一律取整到整数展示，比例列四舍五入成整数百分比。
function formatValue(value, column) {
  if (value === null || value === undefined || value === '') return ''
  const numeric = Number(value)
  if (column?.kind === 'percent') {
    return Number.isFinite(numeric) ? `${Math.round(numeric * 100)}%` : String(value)
  }
  if (Number.isFinite(numeric) && column?.index > 1) return String(Math.round(numeric))
  return String(value)
}

function formatCell(row, column) {
  return formatValue(row.cells?.[column.index], column)
}

// 月度指标的取值数组：条数（换算值）/ 销量（公斤）/ 订单数，都按销售表自己的月桶下标对齐。
const MONTH_CELL_ARRAYS = { count: 'counts', sales: 'sales', order: 'orders' }

// 单元格按当前可见列逐个取值：月份列按月份名回查销售表下标，
// 数据湖窗口里有、销售表没覆盖的月份留空，不冒充 0。
function buildSalesCells(item, sales, monthIndex) {
  const byKey = {
    product: item.product,
    color: item.color,
    // 客户CR5率只来自销售表，不进主面板与评分。
    customerCr5: sales?.cr5 ?? null,
  }
  // 动销指标保留主面板导入值，销售表文件里的同名列不参与。
  for (const { field } of HEAT_FACTOR_FIELDS) byKey[field] = item[field]
  return tableColumns.value.map((column) => {
    // 月度列靠 monthKey 识别（客户CR5率也有 kind，但不是月度指标）。
    if (column.monthKey) {
      const index = monthIndex.get(column.monthKey)
      if (index === undefined) return ''
      return toCellValue(sales?.[MONTH_CELL_ARRAYS[column.kind]]?.[index] ?? null)
    }
    return toCellValue(byKey[column.key] ?? null)
  })
}

// 3 万行量级：一次性构建普通对象数组（shallowRef），不做逐行深度响应式。
const tableRows = shallowRef([])

function rebuildRows() {
  const bySku = salesSheet.value?.bySku ?? null
  const monthIndex = sheetMonthIndex.value
  // 品名按聚合月均条数排序，与主面板一致：高动销品名在前，且同一品名不被拆散。
  const productMonthlyAvg = new Map()
  for (const item of inventoryItems) {
    productMonthlyAvg.set(
      item.product,
      (productMonthlyAvg.get(item.product) ?? 0) + (item.monthlyAvgCount ?? 0),
    )
  }

  tableRows.value = [...inventoryItems]
    .sort((first, second) => {
      const productDiff =
        (productMonthlyAvg.get(second.product) ?? 0) -
        (productMonthlyAvg.get(first.product) ?? 0)
      if (productDiff !== 0) return productDiff
      // 聚合值相同时按品名排序，保证同一品名的行连续，父行不会被拆成多段。
      const productNameDiff = productCollator.compare(first.product, second.product)
      if (productNameDiff !== 0) return productNameDiff
      const monthlyDiff = (second.monthlyAvgCount ?? 0) - (first.monthlyAvgCount ?? 0)
      if (monthlyDiff !== 0) return monthlyDiff
      return productCollator.compare(first.color, second.color) || first.id - second.id
    })
    .map((item) => {
      const cells = buildSalesCells(item, bySku?.get(item.skuId), monthIndex)
      return {
        id: item.id,
        // 保留原始 SKU 行，颜色单元格的详情弹窗按它现算模式与系数。
        item,
        cells,
        searchProduct: toCellValue(item.product).toLocaleLowerCase('zh-CN'),
        searchColor: toCellValue(item.color).toLocaleLowerCase('zh-CN'),
      }
    })
}

rebuildRows()
// 主面板导入会替换全部库存行，销售表导入会替换叠加数据；列范围（月份窗口 / 指标类型）变了
// 单元格数组的长度和顺序也跟着变，三种情况都要重建。
watch(() => inventoryItems.length, rebuildRows)
watch(salesSheet, rebuildRows)
watch(tableColumns, rebuildRows)

// 当前主面板中命中销售表的 SKU 数：主面板重新导入后可能与导入时不同，按实际匹配展示。
const matchedSkuCount = computed(() => {
  const bySku = salesSheet.value?.bySku
  if (!bySku) return 0
  let matched = 0
  for (const item of inventoryItems) {
    if (bySku.has(item.skuId)) matched += 1
  }
  return matched
})

// 品名 / 颜色两个筛选框各自防抖，避免逐键全量过滤。
const productFilter = ref('')
const colorFilter = ref('')
const appliedProductFilter = ref('')
const appliedColorFilter = ref('')
// 品名父行默认全部展开，只记录被收起（折叠）的品名。
const collapsedProductIds = ref(new Set())
// SKU 详情弹窗挂在页面层级，行内只放触发按钮：弹窗放在虚拟行里会随行卸载，
// 遮罩也会被列表的 transform 容器裁掉。
const skuDetailVisible = ref(false)
const skuDetailItem = ref(null)

function openSkuDetail(item) {
  skuDetailItem.value = item
  skuDetailVisible.value = true
}

// —— 弹窗里的「需安排 / 采纳」——
// 销售表页不展示需安排列，写入只落到 inventory store（与主面板同一份数据、同一条撤销记录），
// 切回主面板时表里的需安排与行内按钮状态就直接是新的。
function storeItemById(id) {
  return inventoryItems.find((row) => row.id === id) ?? null
}

function hasPlannedUndo(id) {
  return Object.prototype.hasOwnProperty.call(inventoryStore.plannedUndoHistory, id)
}

function handleDialogAdoptPlanned({ item, planned } = {}) {
  const target = item ? storeItemById(item.id) : null
  const value = Math.round(Number(planned))
  if (!target || !(value > 0)) return
  if (!hasPlannedUndo(target.id)) {
    inventoryStore.plannedUndoHistory[target.id] = { previousPlanned: target.planned }
  }
  target.planned = value
  // 换成新对象：弹窗的 item 是对象引用，直接改 store 里的行不会让父组件的 props 重新求值，
  // 「已采纳」锁定态就刷不出来（主面板靠重建表格行触发，这里没有那一层）。
  skuDetailItem.value = { ...target }
  schedulePlanPersist(inventoryStore)
  ElMessage.success(`已采纳 ${value} 公斤，已写入需安排（去「采购下单」拆单）`)
}

function handleDialogUndoPlanned({ item } = {}) {
  const target = item ? storeItemById(item.id) : null
  const record = target ? inventoryStore.plannedUndoHistory[target.id] : null
  if (!target || !record) return
  target.planned = record.previousPlanned
  delete inventoryStore.plannedUndoHistory[target.id]
  skuDetailItem.value = { ...target }
  schedulePlanPersist(inventoryStore)
  ElMessage.success('已撤销这次采纳，需安排已恢复原值')
}
let filterDebounceTimer = 0

function applyFilters() {
  filterDebounceTimer = 0
  appliedProductFilter.value = productFilter.value.trim().toLocaleLowerCase('zh-CN')
  appliedColorFilter.value = colorFilter.value.trim().toLocaleLowerCase('zh-CN')
}

watch([productFilter, colorFilter], () => {
  if (filterDebounceTimer) clearTimeout(filterDebounceTimer)
  if (!productFilter.value.trim() && !colorFilter.value.trim()) {
    applyFilters()
    return
  }
  filterDebounceTimer = window.setTimeout(applyFilters, 250)
})

const filteredLeafRows = computed(() => {
  const product = appliedProductFilter.value
  const color = appliedColorFilter.value
  const rows = tableRows.value
  if (!product && !color) return rows
  return rows.filter(
    (row) =>
      (!product || row.searchProduct.includes(product)) &&
      (!color || row.searchColor.includes(color)),
  )
})

// —— 虚拟滚动：只渲染视口内的行，DOM 节点数与数据量解耦 ——
const TABLE_ROW_HEIGHT = 34
const TABLE_OVERSCAN = 8

// 各列按自身宽度分摊剩余空间，宽屏铺满、窄屏横向滚动，右侧不留空白列。
const tableGridTemplate = computed(() =>
  tableColumns.value.map((column) => `minmax(${column.width}px, ${column.width}fr)`).join(' '),
)
const tableTotalWidth = computed(() =>
  tableColumns.value.reduce((total, column) => total + column.width, 0),
)

// 品名（SPU）汇总：父行在前，同品名的颜色行折叠在其下。
const productGroups = computed(() =>
  groupTableRowsByProduct(filteredLeafRows.value, {
    productIndex: PRODUCT_INDEX,
    quantityIndexes: quantityColumnIndexes.value,
    ratioColumns: ratioColumns.value,
    columnCount: tableColumns.value.length,
  }),
)

function toggleProductGroup(row) {
  const next = new Set(collapsedProductIds.value)
  if (next.has(row.id)) next.delete(row.id)
  else next.add(row.id)
  collapsedProductIds.value = next
}

function toggleAllProductGroups() {
  const groupIds = productGroups.value
    .filter((group) => group.isProductGroup)
    .map((group) => group.id)
  collapsedProductIds.value =
    collapsedProductIds.value.size > 0 ? new Set() : new Set(groupIds)
}

// —— 排序：点派生数据 / 月数据列头，降序 → 升序 → 取消 ——
const sortState = ref({ key: '', dir: '' })
const sortColumn = computed(() => {
  const { key, dir } = sortState.value
  if (!key || !dir) return null
  return tableColumns.value.find((column) => column.key === key) ?? null
})

function toggleSort(column) {
  if (!column?.sortable) return
  const { key, dir } = sortState.value
  if (key !== column.key) sortState.value = { key: column.key, dir: 'desc' }
  else if (dir === 'desc') sortState.value = { key: column.key, dir: 'asc' }
  else sortState.value = { key: '', dir: '' }
}

function ariaSortOf(column) {
  if (!column?.sortable) return undefined
  if (sortState.value.key !== column.key) return 'none'
  return sortState.value.dir === 'asc' ? 'ascending' : 'descending'
}

function sortIndicatorOf(column) {
  if (!column?.sortable || sortState.value.key !== column.key) return ''
  return sortState.value.dir === 'asc' ? '▲' : '▼'
}

// 排序比较：空值永远垫底，不随升 / 降序翻转；数值按单元格原文解析。
function compareByColumn(column, dir) {
  return (first, second) => {
    const left = toQuantityValue(first.cells?.[column.index])
    const right = toQuantityValue(second.cells?.[column.index])
    if (left === null && right === null) return 0
    if (left === null) return 1
    if (right === null) return -1
    return dir === 'asc' ? left - right : right - left
  }
}

// 父行按聚合值排，子行在组内按同一列排；没有排序时保持原有「品名聚合月均条数」顺序。
const orderedGroups = computed(() => {
  const groups = productGroups.value
  const column = sortColumn.value
  if (!column) return groups
  const compare = compareByColumn(column, sortState.value.dir)
  return [...groups]
    .sort(compare)
    .map((group) =>
      group.isProductGroup ? { ...group, children: [...group.children].sort(compare) } : group,
    )
})

// 列被筛掉（例如排序用的「订单数」被关掉）时清掉排序，避免停留在看不见的列上。
watch(tableColumns, (columns) => {
  const { key } = sortState.value
  if (key && !columns.some((column) => column.key === key)) {
    sortState.value = { key: '', dir: '' }
  }
})

// 列范围变化会重建表头，重新量一次「详细数据」标签的居中位置。
watch(tableColumns, () => {
  void nextTick(syncDetailLabel)
})

const visibleRows = computed(() => {
  const collapsed = collapsedProductIds.value
  const rows = []
  for (const group of orderedGroups.value) {
    if (!group.isProductGroup) {
      rows.push(group)
      continue
    }
    rows.push(group)
    if (collapsed.has(group.id)) continue
    for (const child of group.children) rows.push(child)
  }
  return rows
})

const tableScrollRef = ref(null)
const tableScrollTop = ref(0)
const tableViewportHeight = ref(600)
// 「详细数据」横跨几十列，标签要跟着横向滚动居停在「本段左边界 ~ 视口右边」的中间。
const detailBandRef = ref(null)
const detailLabelRef = ref(null)
let tableScrollFrame = 0
let tableResizeObserver = null

function syncDetailLabel() {
  const band = detailBandRef.value
  const label = detailLabelRef.value
  const scroller = tableScrollRef.value
  if (!band || !label || !scroller) return
  const bandRect = band.getBoundingClientRect()
  const viewRect = scroller.getBoundingClientRect()
  const visibleLeft = Math.max(bandRect.left, viewRect.left)
  const visibleRight = Math.min(bandRect.right, viewRect.right)
  // 本段完全划出视口时不显示，避免标签浮在别的区段上。
  if (visibleRight <= visibleLeft + 8) {
    label.style.visibility = 'hidden'
    return
  }
  const half = (label.offsetWidth || 48) / 2
  const center = (visibleLeft + visibleRight) / 2 - bandRect.left
  const minLeft = half + 4
  const maxLeft = Math.max(minLeft, bandRect.width - half - 4)
  label.style.left = `${Math.min(Math.max(center, minLeft), maxLeft)}px`
  label.style.visibility = 'visible'
}

function handleTableScroll() {
  if (tableScrollFrame) return
  tableScrollFrame = requestAnimationFrame(() => {
    tableScrollFrame = 0
    tableScrollTop.value = tableScrollRef.value?.scrollTop ?? 0
    syncDetailLabel()
  })
}

// 筛选后回到顶部，避免停留在旧滚动位置看到空白。
watch([appliedProductFilter, appliedColorFilter], () => {
  tableScrollTop.value = 0
  if (tableScrollRef.value) tableScrollRef.value.scrollTop = 0
})

// 窗口随导入 / 明细湖刷新而变化时，把已经不在窗口里的起止月清空（回落到窗口两端）。
watch(windowMonthKeys, (keys) => {
  if (monthFrom.value && !keys.includes(monthFrom.value)) monthFrom.value = ''
  if (monthTo.value && !keys.includes(monthTo.value)) monthTo.value = ''
})

const tableVirtualRows = computed(() => {
  const rows = visibleRows.value
  const total = rows.length
  if (total === 0) return { rows: [], offset: 0, total: 0 }

  const start = Math.max(0, Math.floor(tableScrollTop.value / TABLE_ROW_HEIGHT) - TABLE_OVERSCAN)
  const count = Math.ceil(tableViewportHeight.value / TABLE_ROW_HEIGHT) + TABLE_OVERSCAN * 2
  const end = Math.min(total, start + count)

  return {
    rows: rows.slice(start, end),
    offset: start * TABLE_ROW_HEIGHT,
    total,
  }
})
const tableBodyHeight = computed(() => tableVirtualRows.value.total * TABLE_ROW_HEIGHT)
const filteredRowCount = computed(() => filteredLeafRows.value.length)
const filteredProductCount = computed(
  () => productGroups.value.filter((row) => row.isProductGroup).length,
)
const totalRowCount = computed(() => tableRows.value.length)
const filteredRowCountText = computed(() => filteredRowCount.value.toLocaleString('zh-CN'))
const filteredProductCountText = computed(() =>
  filteredProductCount.value.toLocaleString('zh-CN'),
)
const totalRowCountText = computed(() => totalRowCount.value.toLocaleString('zh-CN'))
function rangeTextOf(keys) {
  if (!keys.length) return ''
  const first = monthLabel(keys[0])
  const last = monthLabel(keys[keys.length - 1])
  return keys.length > 1 ? `${first} ~ ${last}（${keys.length} 个月）` : first
}
// 当前可见的月份范围（列筛选之后），页头据此说明看的是哪一段。
const monthRangeText = computed(() => rangeTextOf(monthKeys.value))
// 销售表文件本身覆盖的月份；比数据湖窗口窄时（比如只导了本年度）标出来，避免误以为窗口缺数。
const sheetMonthRangeText = computed(() => rangeTextOf(sheetMonthKeys.value))
const sheetRangeNarrower = computed(() => {
  const windowKeys = windowMonthKeys.value
  const sheetKeys = sheetMonthKeys.value
  if (!windowKeys.length || !sheetKeys.length) return false
  return (
    sheetKeys[0] > windowKeys[0] ||
    sheetKeys[sheetKeys.length - 1] < windowKeys[windowKeys.length - 1]
  )
})
const businessDayText = computed(() => businessTodayKey())
// 销售表带动销指标列时以它为准，否则沿用总表（或上一次）的值。
const metricSourceText = computed(() =>
  salesSheet.value?.metricFields?.length ? '动销指标取自销售表' : '动销指标沿用总表',
)

const columnsNarrowed = computed(
  () =>
    Boolean(monthFrom.value || monthTo.value) ||
    shownMetrics.value.length < METRIC_OPTIONS.length,
)

function resetColumnFilters() {
  monthFrom.value = ''
  monthTo.value = ''
  shownMetrics.value = METRIC_OPTIONS.map((option) => option.kind)
}

onMounted(() => {
  // 月列按明细湖框选范围取，直接进 /sales（深层链接）时清单还没算过，先刷一次（只读索引）。
  void refreshSalesCoverage()
  void nextTick(syncDetailLabel)
  const element = tableScrollRef.value
  if (!element) return
  tableViewportHeight.value = element.clientHeight || tableViewportHeight.value
  if (typeof ResizeObserver === 'undefined') return

  tableResizeObserver = new ResizeObserver((entries) => {
    tableViewportHeight.value = entries[0]?.contentRect.height ?? tableViewportHeight.value
    syncDetailLabel()
  })
  tableResizeObserver.observe(element)
})

onBeforeUnmount(() => {
  if (tableScrollFrame) cancelAnimationFrame(tableScrollFrame)
  if (filterDebounceTimer) clearTimeout(filterDebounceTimer)
  tableResizeObserver?.disconnect()
})
</script>

<template>
  <main class="sales-page">
    <div class="page-sticky-header">
      <PanelNavigation />
      <div class="page-head">
        <h1 class="page-title">销售表</h1>
        <div class="page-head__actions">
          <span v-if="salesSheet" class="meta" :title="salesSheet.fileName">
            {{ salesSheet.fileName }}
          </span>
          <span class="meta" title="业务日 = 数据日 + 1；筛选、环比与下单时间都按它，不看系统日期">
            业务日 {{ businessDayText }}
          </span>
          <ElButton class="sales-toggle-groups" size="small" @click="toggleAllProductGroups">
            {{ collapsedProductIds.size > 0 ? '全部展开' : '全部收起' }}
          </ElButton>
        </div>
      </div>
      <!-- 销售表的两个子面板：销售表 / 销售明细湖（日期监测清单） -->
      <SalesTabs />
      <div class="page-toolbar" role="search">
        <ElInput
          v-model="productFilter"
          class="sales-filter"
          size="small"
          placeholder="品名"
          aria-label="按品名筛选"
          clearable
        />
        <ElInput
          v-model="colorFilter"
          class="sales-filter"
          size="small"
          placeholder="颜色"
          aria-label="按颜色筛选"
          clearable
        />
        <span class="toolbar__sep"></span>
        <span class="sales-columns-label">月份</span>
        <ElSelect
          v-model="monthFrom"
          class="sales-month-select"
          size="small"
          placeholder="起始月"
          aria-label="月份范围起始"
          clearable
        >
          <ElOption
            v-for="key in windowMonthKeys"
            :key="key"
            :label="monthLabel(key)"
            :value="key"
          />
        </ElSelect>
        <span class="sales-month-dash">~</span>
        <ElSelect
          v-model="monthTo"
          class="sales-month-select"
          size="small"
          placeholder="结束月"
          aria-label="月份范围结束"
          clearable
        >
          <ElOption
            v-for="key in windowMonthKeys"
            :key="key"
            :label="monthLabel(key)"
            :value="key"
          />
        </ElSelect>
        <ElCheckboxGroup
          v-model="shownMetrics"
          class="sales-metrics"
          size="small"
          aria-label="显示哪些月度指标"
        >
          <ElCheckbox
            v-for="option in METRIC_OPTIONS"
            :key="option.kind"
            :value="option.kind"
          >
            {{ option.label }}
          </ElCheckbox>
        </ElCheckboxGroup>
        <ElButton
          v-if="columnsNarrowed"
          class="sales-columns-reset"
          size="small"
          link
          @click="resetColumnFilters"
        >
          恢复全部列
        </ElButton>
        <span class="toolbar__sep"></span>
        <span class="sales-count">
          共 {{ filteredRowCountText }} 行 · {{ filteredProductCountText }} 个品名
        </span>
        <span v-if="filteredRowCount !== totalRowCount" class="sales-total">
          总计 {{ totalRowCountText }} 行
        </span>
        <span v-if="salesSheet" class="sales-hint">
          已叠加销售表“{{ salesSheet.fileName }}”：工作表“{{ salesSheet.sheetName }}” · 月列按业务日近一年（数据湖框选范围）{{
            monthRangeText
          }} · 当前匹配 {{ matchedSkuCount.toLocaleString('zh-CN') }} 个SKU；{{ metricSourceText }}<template
            v-if="sheetRangeNarrower"
          >；销售表本身只覆盖 {{ sheetMonthRangeText }}</template>
        </span>
        <span v-else class="sales-hint">
          未导入销售表：请在需求表用「导入分表」清洗后导入，动销指标与按月条数 / 销量 / 订单数都来自销售表
        </span>
      </div>
    </div>

    <div
      ref="tableScrollRef"
      class="sales-vtable"
      role="table"
      aria-label="销售表数据"
      @scroll.passive="handleTableScroll"
    >
      <div class="sales-vtable__canvas" :style="{ width: `max(100%, ${tableTotalWidth}px)` }">
        <div class="sales-vtable__head">
          <div
            class="sales-vtable__head-grid"
            :style="{ gridTemplateColumns: tableGridTemplate }"
          >
            <!-- 第一行：三个大表头 -->
            <div
              class="sales-vtable__band"
              :style="{ gridRow: 1, gridColumn: `1 / span ${INFO_COLUMN_COUNT}` }"
            >
              原始数据
            </div>
            <div
              v-if="derivedColumnCount > 0"
              class="sales-vtable__band sales-vtable__band--divider"
              :style="{
                gridRow: 1,
                gridColumn: `${INFO_COLUMN_COUNT + 1} / span ${derivedColumnCount}`,
              }"
            >
              派生数据
            </div>
            <div
              v-if="monthHeaderGroups.length"
              ref="detailBandRef"
              class="sales-vtable__band sales-vtable__band--start sales-vtable__band--divider"
              :style="{
                gridRow: 1,
                gridColumn: `${staticColumns.length + 1} / span ${monthColumns.length}`,
              }"
            >
              <span ref="detailLabelRef" class="sales-vtable__band-label">详细数据</span>
            </div>

            <!-- 第二行起：维度列与派生列纵向合并；月列再分「年-月 → 条数·销量·订单数」两层 -->
            <div
              v-for="column in staticColumns"
              :key="column.key"
              class="sales-vtable__head-cell"
              :class="{
                'sales-vtable__cell--divider': groupDividerIndexes.has(column.index),
                'sales-vtable__head-cell--product': column.index === PRODUCT_INDEX,
                'sales-vtable__head-cell--sortable': column.sortable,
              }"
              :style="{ gridRow: `2 / span ${headerRowCount - 1}`, gridColumn: column.index + 1 }"
              role="columnheader"
              :aria-sort="ariaSortOf(column)"
              :title="column.sortable ? '点击排序：降序 → 升序 → 取消' : undefined"
              @click="toggleSort(column)"
            >
              <TableHeaderHint :label="column.label" :hint="column.hint" />
              <span v-if="sortIndicatorOf(column)" class="sales-vtable__sort">
                {{ sortIndicatorOf(column) }}
              </span>
            </div>

            <div
              v-for="group in monthHeaderGroups"
              :key="group.key"
              class="sales-vtable__head-cell sales-vtable__head-cell--month"
              :class="{ 'sales-vtable__cell--divider': groupDividerIndexes.has(group.index) }"
              :style="{
                gridRow: 2,
                gridColumn: `${group.index + 1} / span ${group.span}`,
              }"
              role="columnheader"
            >
              {{ group.label }}
            </div>
            <div
              v-for="column in monthColumns"
              :key="column.key"
              class="sales-vtable__head-cell"
              :class="{
                'sales-vtable__cell--divider': groupDividerIndexes.has(column.index),
                'sales-vtable__head-cell--sortable': column.sortable,
              }"
              :style="{ gridRow: 3, gridColumn: column.index + 1 }"
              role="columnheader"
              :aria-sort="ariaSortOf(column)"
              :title="`${column.label}：点击排序（降序 → 升序 → 取消）`"
              @click="toggleSort(column)"
            >
              <TableHeaderHint
                :label="METRIC_SHORT_LABELS[column.kind] ?? column.label"
                :hint="column.hint"
              />
              <span v-if="sortIndicatorOf(column)" class="sales-vtable__sort">
                {{ sortIndicatorOf(column) }}
              </span>
            </div>
          </div>
        </div>

        <div class="sales-vtable__body" :style="{ height: `${tableBodyHeight}px` }">
          <div
            class="sales-vtable__rows"
            :style="{ transform: `translateY(${tableVirtualRows.offset}px)` }"
          >
            <div
              v-for="row in tableVirtualRows.rows"
              :key="row.id"
              class="sales-vtable__row sales-vtable__row--body"
              :class="{ 'sales-vtable__row--group': row.isProductGroup }"
              role="row"
              :aria-expanded="row.isProductGroup ? !collapsedProductIds.has(row.id) : undefined"
              :style="{
                height: `${TABLE_ROW_HEIGHT}px`,
                gridTemplateColumns: tableGridTemplate,
              }"
              @click="row.isProductGroup && toggleProductGroup(row)"
            >
              <div
                v-for="column in tableColumns"
                :key="column.key"
                class="sales-vtable__cell"
                :class="{
                  'sales-vtable__cell--divider': groupDividerIndexes.has(column.index),
                  'sales-vtable__cell--product': column.index === PRODUCT_INDEX,
                  'sales-vtable__cell--color': column.index === COLOR_INDEX,
                }"
                :title="formatCell(row, column)"
                role="cell"
              >
                <template v-if="row.isProductGroup && column.index === PRODUCT_INDEX">
                  <span
                    class="sales-vtable__caret"
                    :class="{
                      'sales-vtable__caret--expanded': !collapsedProductIds.has(row.id),
                    }"
                    aria-hidden="true"
                  >
                    <svg viewBox="0 0 12 12">
                      <path
                        d="M4 2.5 8 6l-4 3.5"
                        fill="none"
                        stroke="currentColor"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        stroke-width="1.4"
                      />
                    </svg>
                  </span>
                  <span class="sales-vtable__product" :title="row.product">
                    {{ row.product }}
                  </span>
                </template>
                <template v-else-if="column.index === COLOR_INDEX && row.item">
                  <span class="sales-vtable__color" :title="formatCell(row, column)">
                    {{ formatCell(row, column) }}
                  </span>
                  <SkuDetailTrigger :item="row.item" @open="openSkuDetail" />
                </template>
                <template v-else>{{ formatCell(row, column) }}</template>
              </div>
            </div>
          </div>
        </div>

        <div v-if="tableVirtualRows.total === 0" class="sales-vtable__empty">
          {{ productFilter || colorFilter ? '没有匹配的数据' : '暂无数据，请先在需求表用「导入分表」导入' }}
        </div>
      </div>
    </div>

    <SkuDetailDialog
      v-model:visible="skuDetailVisible"
      :item="skuDetailItem"
      planned-editable
      :planned-locked="Boolean(skuDetailItem && hasPlannedUndo(skuDetailItem.id))"
      @adopt-planned="handleDialogAdoptPlanned"
      @undo-planned="handleDialogUndoPlanned"
    />
  </main>
</template>

<style scoped>
.sales-page {
  display: flex;
  flex-direction: column;
  height: 100vh;
  padding: 8px 14px 12px;
  overflow: hidden;
  color: var(--industrial-text);
  background: var(--industrial-page);
}

.page-sticky-header {
  position: relative;
  z-index: 20;
  flex: 0 0 auto;
  margin: 0;
  padding: 0;
  background: transparent;
  box-shadow: none;
}

.sales-filter {
  width: 150px;
}

.sales-columns-label,
.sales-month-dash {
  color: var(--industrial-muted);
  font-size: 12px;
}

.sales-month-select {
  width: 92px;
}

.sales-metrics {
  display: flex;
  align-items: center;
  gap: 10px;
}

.sales-metrics :deep(.el-checkbox) {
  height: 26px;
  margin-right: 0;
}

.sales-metrics :deep(.el-checkbox__label) {
  padding-left: 4px;
  font-size: 12px;
}

.page-toolbar :deep(.el-input__wrapper) {
  min-height: 26px;
  padding: 0 8px;
  border-radius: 3px;
  box-shadow: 0 0 0 1px var(--industrial-grid) inset;
}

.page-toolbar :deep(.el-select__wrapper) {
  min-height: 26px;
  padding: 0 8px;
  border-radius: 3px;
  box-shadow: 0 0 0 1px var(--industrial-grid) inset;
  font-size: 12px;
}

.page-toolbar :deep(.el-select__wrapper.is-focused) {
  box-shadow: 0 0 0 1px var(--industrial-primary) inset;
}

.page-toolbar :deep(.el-input__wrapper.is-focus) {
  box-shadow: 0 0 0 1px var(--industrial-primary) inset;
}

.page-toolbar :deep(.el-input__inner) {
  font-size: 12px;
}

.sales-file-input {
  display: none;
}

.sales-count {
  color: var(--industrial-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.sales-total {
  color: var(--industrial-muted);
  font-size: 11.5px;
}

.sales-hint {
  flex-basis: 100%;
  color: var(--industrial-muted);
  font-size: 11.5px;
  line-height: 1.5;
}

.sales-vtable {
  --vtable-border: var(--industrial-grid);
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--industrial-grid);
  background: var(--industrial-surface);
  color: var(--industrial-text);
  font-size: 13px;
}

.sales-vtable__canvas {
  position: relative;
  min-width: 100%;
}

.sales-vtable__head {
  position: sticky;
  top: 0;
  z-index: 3;
  background: var(--industrial-header);
}

.sales-vtable__head-grid {
  display: grid;
  grid-auto-rows: 26px;
  background: var(--industrial-header);
}

.sales-vtable__band {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  padding: 0 4px;
  overflow: hidden;
  border-right: 1px solid var(--industrial-grid);
  /* 大表头行下沿加粗，与三段之间的粗竖线连成框 */
  border-bottom: 2px solid var(--industrial-text);
  color: var(--industrial-text);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.08em;
  white-space: nowrap;
}

/* 「详细数据」横跨几十列：标签绝对定位，由 syncDetailLabel() 按「本段左边界 ~ 视口右边」居中停放 */
.sales-vtable__band--start {
  position: relative;
}

.sales-vtable__band-label {
  position: absolute;
  top: 50%;
  left: 8px;
  visibility: hidden;
  white-space: nowrap;
  transform: translate(-50%, -50%);
}

/* 信息 | 派生数据 | 详细数据 三段之间的粗竖线，表头三层与数据行对齐成一条 */
.sales-vtable__band--divider {
  border-left: 2px solid var(--industrial-text);
}

.sales-vtable__head-cell--month {
  font-weight: 600;
}

.sales-vtable__head-cell--sortable {
  cursor: pointer;
  user-select: none;
}

.sales-vtable__head-cell--sortable:hover {
  color: var(--industrial-primary);
}

.sales-vtable__sort {
  flex: 0 0 auto;
  margin-left: 2px;
  color: var(--industrial-primary);
  font-size: 9px;
}

.sales-vtable__head-grid > :last-child {
  border-right: 0;
}

.sales-vtable__row {
  display: grid;
  align-items: stretch;
  border-bottom: 1px solid var(--industrial-grid);
}

.sales-vtable__head-cell {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  padding: 3px 4px;
  overflow: hidden;
  color: var(--industrial-text);
  border-right: 1px solid var(--industrial-grid);
  border-bottom: 1px solid var(--industrial-grid-light);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.sales-vtable__row > :last-child {
  border-right: 0;
}

.sales-vtable__body {
  position: relative;
}

.sales-vtable__rows {
  position: absolute;
  top: 0;
  right: 0;
  left: 0;
}

.sales-vtable__row--body {
  background: var(--industrial-surface);
}

/* 信息 / 派生数据 / 详细数据 三段的粗竖线分隔（表头与数据行同一列对齐） */
.sales-vtable__head-cell.sales-vtable__cell--divider,
.sales-vtable__cell.sales-vtable__cell--divider {
  border-left: 2px solid var(--industrial-text);
}

.sales-vtable__row--group {
  background: var(--industrial-header);
  font-weight: 600;
  cursor: pointer;
}

.sales-vtable__caret {
  display: inline-flex;
  flex: 0 0 14px;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  color: var(--industrial-muted);
  transition: transform 120ms ease;
}

.sales-vtable__caret--expanded {
  transform: rotate(90deg);
}

.sales-vtable__caret svg {
  width: 12px;
  height: 12px;
}

.sales-vtable__product {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.sales-vtable__cell {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  padding: 0 4px;
  overflow: hidden;
  border-right: 1px solid var(--industrial-grid-light);
  line-height: 20px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.sales-vtable__cell--product,
.sales-vtable__head-cell--product {
  justify-content: flex-start;
}

.sales-vtable__cell--color {
  gap: 4px;
}

/* 颜色文本占满剩余宽度，详情按钮自然贴到单元格右边缘 */
.sales-vtable__color {
  flex: 1 1 auto;
  overflow: hidden;
  min-width: 0;
  text-align: center;
  text-overflow: ellipsis;
}

.sales-vtable__row--body:hover .sales-vtable__cell {
  box-shadow:
    inset 0 2px rgba(63, 113, 141, 0.58),
    inset 0 -2px rgba(63, 113, 141, 0.58);
}

.sales-vtable__empty {
  padding: 40px 0;
  color: var(--industrial-muted);
  font-size: 13px;
  text-align: center;
}

.sales-vtable {
  --el-border-color: var(--industrial-grid);
  --el-border-color-light: var(--industrial-grid-light);
  --el-bg-color: var(--industrial-surface);
  --el-fill-color-blank: var(--industrial-surface);
}
</style>
