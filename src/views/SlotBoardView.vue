<script setup>
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
} from 'vue'
import { storeToRefs } from 'pinia'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import PanelNavigation from '@/components/PanelNavigation.vue'
import SlotBoardAreaDrawer from '@/components/slot-board/SlotBoardAreaDrawer.vue'
import SlotBoardCapacityDrawer from '@/components/slot-board/SlotBoardCapacityDrawer.vue'
import SlotBoardDrawer from '@/components/slot-board/SlotBoardDrawer.vue'
import SlotBoardModal from '@/components/slot-board/SlotBoardModal.vue'
import SlotBoardPager from '@/components/slot-board/SlotBoardPager.vue'
import SlotBoardSpuModal from '@/components/slot-board/SlotBoardSpuModal.vue'
import SlotBoardSpec from '@/components/slot-board/SlotBoardSpec.vue'
import { MAIN_PANEL } from '@/data/panels'
import {
  formatDateRange,
  formatFirstIn,
  formatInt,
  formatPercent,
  formatQty,
  formatSignedInt,
  formatSignedQty,
  formatSignedSlot,
  formatSlot,
  gradeToneClass,
  statusClass,
  statusLabel,
} from '@/slotBoard/format'
import { useSlotBoardStore } from '@/stores/slotBoard'
import '@/assets/slot-board.css'

const router = useRouter()
const store = useSlotBoardStore()
const {
  dataset,
  loading,
  loaded,
  error,
  view,
  areaCollapsed,
  board,
  balance,
  meta,
  capabilities,
  warehouses,
  gradeTiers,
  allRows,
  totalCapacity,
  rollsPerSlot,
  rollKgRules,
  fullAreaPlan,
  warehouseHasPlan,
  activeAreaPlan,
  gradeTabs,
  scopeRows,
  scopeSpuCount,
  summary,
  areaStats,
  areaStatByCode,
  subWarehouseStats,
  subWarehouseStatByKey,
  detailRows,
  detailSummary,
  detailWarningCount,
  detailAreaSummary,
  balanceOptions,
  balanceView,
  fullAreaRemainingByCode,
} = storeToRefs(store)

const PAGE_SIZE = 50

const contentRef = ref(null)
const dateFromInput = ref(null)
const dateToInput = ref(null)
const detailPage = ref(1)
const compactDetail = ref(false)
const balancePage = ref(1)
const specVisible = ref(false)
const showSuggest = ref(false)
const drawerType = ref('')
const drawerKey = ref('')
const spuModal = reactive({ open: false, product: '', color: '' })

const stickyProductObservers = new WeakMap()

function syncStickyProductWidth(el) {
  const table = el?.closest?.('table')
  if (!table) return
  const width = el.getBoundingClientRect().width
  if (width > 0) {
    table.style.setProperty('--sb-product-col-width', `${width.toFixed(2)}px`)
  }
}

const vStickyProductWidth = {
  mounted(el) {
    syncStickyProductWidth(el)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => syncStickyProductWidth(el))
    observer.observe(el)
    stickyProductObservers.set(el, observer)
  },
  updated(el) {
    syncStickyProductWidth(el)
  },
  unmounted(el) {
    stickyProductObservers.get(el)?.disconnect()
    stickyProductObservers.delete(el)
  },
}

function warehouseLabel(id) {
  return warehouses.value.find((item) => item.id === (id || ''))?.label || '全部库存仓'
}

const currentBoardWarehouseLabel = computed(() => warehouseLabel(board.value.warehouse))
const currentViewWarehouseLabel = computed(() =>
  view.value === 'balance'
    ? warehouseLabel(balance.value.warehouse)
    : currentBoardWarehouseLabel.value,
)

const scopeGradeLabel = computed(
  () => gradeTabs.value.find((tab) => tab.key === board.value.grade)?.label ?? '总览',
)
const stockRollsReal = computed(() =>
  ['imported', 'reference', 'mixed'].includes(capabilities.value?.stockRolls),
)
const outboundFlowReal = computed(() => capabilities.value?.outboundFlows === 'ledger')
const inboundFlowReal = computed(() => capabilities.value?.inboundFlows === 'return-ledger')
const returnRecordsReal = computed(
  () => capabilities.value?.returnRecords === 'return-ledger',
)
const previewBadgeText = computed(() =>
  stockRollsReal.value ||
  outboundFlowReal.value ||
  inboundFlowReal.value ||
  returnRecordsReal.value
    ? '含模拟数据'
    : '模拟预览',
)

const thresholds = computed(() => ({
  warn: Number(meta.value?.thresholds?.warn) || 0.9,
  over: Number(meta.value?.thresholds?.over) || 1,
}))

const thresholdText = computed(
  () =>
    `紧张 ≥ ${formatPercent(thresholds.value.warn, 0)} · 超仓 > ${formatPercent(
      thresholds.value.over,
      0,
    )}`,
)

const sourceDateTitle = computed(() => {
  const dataDate = meta.value?.sourceDataDate || meta.value?.dataDate
  const businessDate = meta.value?.businessDate
  const parts = []
  if (dataDate) {
    parts.push(`现有系统数据日 ${dataDate}${businessDate ? `，业务日 ${businessDate}` : ''}`)
  }
  parts.push(stockRollsReal.value ? '在仓条数取库存结存表' : '在仓条数按公斤估算')
  parts.push(outboundFlowReal.value ? '流出来自销售明细湖' : '流出为预览模拟')
  parts.push(inboundFlowReal.value ? '流入来自回货表' : '流入为预览模拟')
  parts.push(returnRecordsReal.value ? '回货记录来自回货表' : '批次仍为模拟')
  parts.push('库位分配和货架仍为模拟')
  return parts.join('；')
})

function durationText(value) {
  if (value === null || value === undefined || value === '') return '—'
  const number = Number(value)
  return Number.isFinite(number) ? `${formatInt(number)} 天` : '—'
}

function signedTone(value) {
  const number = Number(value) || 0
  if (number > 0) return 'pos'
  if (number < 0) return 'neg'
  return ''
}

function signedClass(value) {
  const tone = signedTone(value)
  return tone ? `sb-${tone}` : ''
}

// 库存总览表格：在仓 / 在途 / 合计 × 库存 / 条数 / 占坑 / 剩余坑位。
const overviewRows = computed(() => {
  const s = summary.value
  const capacity = Number(totalCapacity.value) || 0
  const remainingStock = capacity - s.usedSlots
  return [
    {
      label: '在仓',
      stock: formatInt(s.stockKg),
      rolls: formatInt(s.inRolls),
      slots: formatSlot(s.usedSlots),
      remain: formatSlot(remainingStock),
      remainNeg: remainingStock < 0,
    },
    {
      label: '在途',
      stock: formatInt(s.transitKg),
      rolls: formatInt(s.trRolls),
      slots: formatSlot(s.needSlots),
      remain: '—',
      remainNeg: false,
    },
    {
      label: '合计',
      stock: formatInt(s.totalStockKg),
      rolls: formatInt(s.totalRolls),
      slots: formatSlot(s.totalSlots),
      remain: formatSlot(s.remaining),
      remainNeg: s.remaining < 0,
      total: true,
    },
  ]
})

// 库存变动表格：流入 / 流出 / 变动 × 库存 / 条数 / 坑位。
const flowRows = computed(() => {
  const s = summary.value
  return [
    {
      label: '流入',
      stock: formatQty(s.inflowKg),
      rolls: formatInt(s.inflowRolls),
      slots: formatSlot(s.inflowSlots),
    },
    {
      label: '流出',
      stock: formatQty(s.outflowKg),
      rolls: formatInt(s.outflowRolls),
      slots: formatSlot(s.outflowSlots),
    },
    {
      label: '变动',
      total: true,
      stock: formatSignedQty(s.netKg),
      rolls: formatSignedInt(s.deltaRolls),
      slots: formatSignedSlot(s.deltaSlots),
      stockTone: signedClass(s.netKg),
      rollsTone: signedClass(s.deltaRolls),
      slotsTone: signedClass(s.deltaSlots),
    },
  ]
})

// 备货明细搜索联想：按 SPU 去重，搜索品名或任一颜色，点开进入品名明细弹窗。
const suggestHits = computed(() => {
  const query = String(board.value.search ?? '').trim().toLowerCase()
  if (!query) return []
  const grouped = new Map()
  for (const row of scopeRows.value) {
    const product = row.product ?? ''
    let item = grouped.get(product)
    if (!item) {
      item = {
        product,
        gradeLabel: row.gradeLabel || '',
        areas: [],
        inRolls: 0,
        trRolls: 0,
        netKg: 0,
        matched: false,
      }
      grouped.set(product, item)
    }
    if (row.areaCode && !item.areas.includes(row.areaCode)) item.areas.push(row.areaCode)
    item.inRolls += Number(row.inRolls) || 0
    item.trRolls += Number(row.trRolls) || 0
    item.netKg += Number(row.netKg) || 0
    if (!item.matched && `${row.product ?? ''} ${row.color ?? ''}`.toLowerCase().includes(query)) {
      item.matched = true
    }
  }
  return [...grouped.values()]
    .filter((item) => item.matched)
    .slice(0, 8)
    .map((item) => ({
      product: item.product,
      gradeLabel: item.gradeLabel,
      areaDisplay:
        item.areas.length <= 3
          ? item.areas.join(' / ') || '—'
          : `${item.areas.slice(0, 3).join(' / ')} +${item.areas.length - 3}`,
      inRolls: item.inRolls,
      trRolls: item.trRolls,
      netKg: item.netKg,
    }))
})
const suggestOpen = computed(
  () => showSuggest.value && Boolean(String(board.value.search ?? '').trim()),
)

const scopeTagText = computed(() =>
  board.value.grade === 'ALL'
    ? '全部 SPU'
    : `${scopeGradeLabel.value} · 占全仓容量`,
)

const remainingRate = computed(() => Number(summary.value.remainingRate) || 0)

const warehouseShellTitle = computed(() =>
  board.value.warehouse
    ? `库存仓 · ${currentBoardWarehouseLabel.value}`
    : currentBoardWarehouseLabel.value,
)

const areaUtilizationHint = computed(() =>
  board.value.grade === 'ALL'
    ? '区域已占折合坑位 ÷ 区域容量'
    : `${scopeGradeLabel.value} 分级在本区域的已占折合坑位 ÷ 区域容量`,
)

function barStyle(used, need, capacity) {
  const safeCapacity = Math.max(1, Number(capacity) || 1)
  const usedPct = Math.min(
    100,
    Math.max(0, ((Number(used) || 0) / safeCapacity) * 100),
  )
  const needPct = Math.min(
    Math.max(0, 100 - usedPct),
    Math.max(0, ((Number(need) || 0) / safeCapacity) * 100),
  )
  return {
    used: `${usedPct}%`,
    need: `${needPct}%`,
  }
}

const summaryBar = computed(() =>
  barStyle(summary.value.usedSlots, summary.value.needSlots, totalCapacity.value),
)

function areaFillStyle(area) {
  const capacity = Math.max(1, Number(area.capacitySlots) || 0)
  const used = Number(area.usedSlots) || 0
  const total = used + (Number(area.needSlots) || 0)
  const scale = Math.max(capacity, total)
  const usedEnd = (used / scale) * 100
  const totalEnd = Math.min(100, (total / scale) * 100)
  return {
    '--sb-fill-used-end': `${usedEnd.toFixed(2)}%`,
    '--sb-fill-total-end': `${totalEnd.toFixed(2)}%`,
  }
}

const areaSummary = computed(() => {
  let ok = 0
  let tight = 0
  let over = 0
  for (const area of areaStats.value) {
    const key = area.status?.key
    if (key === 'over') over += 1
    else if (key === 'tight') tight += 1
    else ok += 1
  }
  return { total: areaStats.value.length, ok, tight, over }
})

const capacityScopeText = computed(
  () => `分级 ${scopeGradeLabel.value} · ${currentBoardWarehouseLabel.value}`,
)

const pageDetailRows = computed(() => {
  const start = (detailPage.value - 1) * PAGE_SIZE
  return detailRows.value.slice(start, start + PAGE_SIZE)
})

const hasDetailFilter = computed(() =>
  Boolean(board.value.search || board.value.area || board.value.warn),
)

const detailEmptyText = computed(() => {
  if (hasDetailFilter.value) return '没有符合当前搜索、库位或预警条件的备货明细'
  if (!scopeRows.value.length) return `当前分级「${scopeGradeLabel.value}」下没有可见 SKU`
  return '当前没有可展示的备货明细'
})

const balanceRows = computed(() => balanceView.value?.rows ?? [])

const pageBalanceRows = computed(() => {
  const start = (balancePage.value - 1) * PAGE_SIZE
  return balanceRows.value.slice(start, start + PAGE_SIZE)
})

const hasBalanceFilter = computed(
  () =>
    Boolean(balance.value.warehouse) ||
    Boolean(balance.value.name) ||
    Boolean(balance.value.color) ||
    balance.value.mode !== 'detail' ||
    Boolean(balance.value.search),
)

const balanceModeOptions = computed(() => {
  const options = [
    { value: 'detail', label: '明细' },
    { value: 'name', label: '按品名汇总' },
  ]
  if (capabilities.value.batchDetail) {
    options.push({
      value: 'batch',
      label: returnRecordsReal.value ? '回货明细' : '批号明细（模拟）',
    })
  }
  return options
})

const balanceCountText = computed(() => {
  const current = balanceView.value
  if (!current) return ''
  if (current.mode === 'name') {
    return `${formatInt(current.sourceCount)} SKU · ${formatInt(current.rows.length)} 个品名`
  }
  if (current.mode === 'batch') {
    const unit = returnRecordsReal.value ? '条回货记录' : '批'
    return `${formatInt(current.sourceCount)} SKU · ${formatInt(current.summary?.count ?? 0)} ${unit}`
  }
  return `共 ${formatInt(current.totalCount)} 条`
})

const balanceHasWarehouseData = computed(() => {
  if (!balance.value.warehouse) return allRows.value.length > 0
  return allRows.value.some((row) => row.warehouseId === balance.value.warehouse)
})

const balanceEmptyText = computed(() => {
  if (!allRows.value.length) return '当前工作区没有可展示的 SKU'
  if (!balanceHasWarehouseData.value) {
    return '该库存仓暂无库位库存数据（当前预览仅模拟了广州仓）'
  }
  if (balance.value.mode === 'batch' && returnRecordsReal.value) {
    return '没有符合条件的回货记录'
  }
  return '没有符合当前筛选条件的库存结存记录'
})

const balanceAreaSummary = computed(() => {
  const codes = new Set()
  for (const row of balanceRows.value) {
    if (Array.isArray(row.areas)) {
      for (const code of row.areas) if (code) codes.add(code)
    } else if (row.areaCode) {
      codes.add(row.areaCode)
    }
  }
  let remaining = 0
  for (const code of codes) {
    remaining += Number(fullAreaRemainingByCode.value.get(code)) || 0
  }
  return { count: codes.size, remaining }
})

const batchStatusCounts = computed(() => {
  const counts = { 在库: 0, 锁定: 0, 残次: 0 }
  for (const row of balanceRows.value) {
    const key = row.status || '其他'
    counts[key] = (counts[key] || 0) + 1
  }
  return counts
})

function compactAreas(areas) {
  const list = Array.isArray(areas) ? areas : []
  if (!list.length) return '—'
  if (list.length <= 3) return list.join('、')
  return `${list.slice(0, 3).join('、')} +${list.length - 3}`
}

function rowTooltip(row) {
  if (row?.isSpu) {
    const parts = [row.product]
    if (row.gradeLabel) parts.push(`SPU 分级 ${row.gradeLabel}`)
    if (row.modeLabels?.length) parts.push(`备货模式 ${row.modeLabels.join(' / ')}`)
    if (row.areaCodes?.length) parts.push(`库位 ${row.areaCodes.join(' / ')}`)
    if (row.colorCount) parts.push(`共 ${row.colorCount} 个颜色`)
    if (row.warningCount > 0) parts.push(`预警颜色 ${row.warningCount} 个`)
    return parts.join(' · ')
  }
  const parts = [`${row.product} / ${row.color}`]
  if (row.gradeLabel) parts.push(`SPU 分级 ${row.gradeLabel}`)
  if (row.modeLabel) parts.push(`备货模式 ${row.modeLabel}`)
  if (row.urgencyText) parts.push(`库存状态 ${row.urgencyText}`)
  if (row.strategyAvailable && row.suggestedPlannedKg > 0) {
    parts.push(`建议需安排 ${formatQty(row.suggestedPlannedKg)} 公斤`)
  }
  if (row.scoreText) parts.push(`评分 ${row.scoreText}`)
  return parts.join(' · ')
}

const activeArea = computed(() =>
  drawerType.value === 'area'
    ? areaStatByCode.value.get(String(drawerKey.value ?? '')) ?? null
    : null,
)

const activeSubWarehouse = computed(() =>
  drawerType.value === 'subwarehouse'
    ? subWarehouseStatByKey.value.get(String(drawerKey.value ?? '')) ?? null
    : null,
)

const spuModalRows = computed(() => {
  if (!spuModal.open || !spuModal.product) return []
  return scopeRows.value.filter((row) => row.product === spuModal.product)
})

const spuModalColorRow = computed(() => {
  if (!spuModal.color) return null
  return spuModalRows.value.find((row) => row.color === spuModal.color) ?? null
})

const spuModalBatches = computed(() =>
  spuModalColorRow.value ? store.batchesOf(spuModalColorRow.value.skuId) : [],
)

const drawerOpen = computed(() => Boolean(drawerType.value))

const drawerTitle = computed(() => {
  if (drawerType.value === 'area') {
    return activeArea.value ? `区域 ${activeArea.value.areaCode}` : '区域占用明细'
  }
  if (drawerType.value === 'subwarehouse') {
    return activeSubWarehouse.value
      ? `分仓 ${activeSubWarehouse.value.subWarehouseName}`
      : '分仓汇总'
  }
  if (drawerType.value === 'capacity') return '区域容量明细'
  return ''
})

const drawerSubtitle = computed(() => {
  if (drawerType.value === 'area' && activeArea.value) {
    return `${activeArea.value.warehouseName || '库存仓'} · ${activeArea.value.subWarehouseName || '区域'}`
  }
  if (drawerType.value === 'subwarehouse' && activeSubWarehouse.value) {
    const group = activeSubWarehouse.value
    const areaText = group.areaCodes?.length ? `（${group.areaCodes.join('、')}）` : ''
    return `${group.warehouseName || '库存仓'} · ${formatInt(group.areaCount || 0)} 个区域${areaText} · 容量 ${formatInt(group.capacitySlots)} 坑`
  }
  if (drawerType.value === 'capacity') {
    return `${currentBoardWarehouseLabel.value} · ${activeAreaPlan.value.length} 个区域 · 总容量 ${formatInt(totalCapacity.value)} 坑位`
  }
  return ''
})

function syncDateInputs() {
  if (dateFromInput.value) dateFromInput.value.value = board.value.dateFrom
  if (dateToInput.value) dateToInput.value.value = board.value.dateTo
}

function handleDateChange(which, event) {
  const raw = String(event.target.value || '')
  if (!raw) {
    syncDateInputs()
    return
  }
  const from = which === 'from' ? raw : board.value.dateFrom
  const to = which === 'to' ? raw : board.value.dateTo
  const beforeFrom = board.value.dateFrom
  const beforeTo = board.value.dateTo
  const swapped = store.setBoardDateRange(from, to)
  if (swapped) {
    ElMessage.info(`起止日期已自动对调：${board.value.dateFrom} 至 ${board.value.dateTo}`)
  } else if (board.value.dateFrom !== beforeFrom || board.value.dateTo !== beforeTo) {
    ElMessage.info(`日期已调整到可查询范围：${board.value.dateFrom} 至 ${board.value.dateTo}`)
  }
  nextTick(syncDateInputs)
}

function restoreFullRange() {
  store.setBoardDateRange(meta.value?.rangeStart, meta.value?.rangeEnd)
  nextTick(syncDateInputs)
}

function selectGrade(key) {
  board.value.grade = key
  detailPage.value = 1
}

function changeBoardWarehouse(value) {
  const target = warehouses.value.find((item) => item.id === value)
  if (target?.disabled) return
  store.setBoardWarehouse(value)
  if (
    board.value.area &&
    !store.activeAreaPlan.some((area) => area.areaCode === board.value.area)
  ) {
    board.value.area = ''
  }
  detailPage.value = 1
}

function resetDetailFilters() {
  store.resetDetailFilters()
  showSuggest.value = false
  detailPage.value = 1
}

function selectSuggest(row) {
  if (!row?.product) return
  showSuggest.value = false
  openSpu(row.product)
}

function resetBalanceFilters() {
  store.resetBalanceFilters()
  balancePage.value = 1
}

async function handleRefresh() {
  if (loading.value) return
  const ok = await store.refresh()
  if (ok) {
    ElMessage.success('已重新读取现有业务数据、库存结存和销售明细湖')
  } else {
    ElMessage.error(store.error || '刷新预览数据失败')
  }
}

function switchView(next) {
  store.setView(next)
  nextTick(() => {
    contentRef.value?.scrollTo({ top: 0 })
  })
}

function openArea(areaCode) {
  if (!areaCode) return
  drawerType.value = 'area'
  drawerKey.value = String(areaCode)
}

function openSubWarehouse(key) {
  if (!key) return
  drawerType.value = 'subwarehouse'
  drawerKey.value = String(key)
}

function openCapacity() {
  drawerType.value = 'capacity'
  drawerKey.value = ''
}

function toggleAreaCollapsed() {
  areaCollapsed.value = !areaCollapsed.value
}

function openSpu(product) {
  if (!product) return
  spuModal.open = true
  spuModal.product = String(product)
  spuModal.color = ''
}

function selectSpuColor(color) {
  if (!color) return
  spuModal.color = String(color)
}

function backToSpu() {
  spuModal.color = ''
}

function closeSpuModal() {
  spuModal.open = false
  spuModal.product = ''
  spuModal.color = ''
}

function closeDrawer() {
  drawerType.value = ''
  drawerKey.value = ''
}

function closeSpec() {
  specVisible.value = false
}

function goMain() {
  router.push({ path: MAIN_PANEL.path })
}

function batchStatusPillClass(status) {
  if (status === '残次') return 'sb-pill--over'
  if (status === '锁定') return 'sb-pill--tight'
  return 'sb-pill--ok'
}

function handleKeydown(event) {
  if (event.key !== 'Escape') return
  if (spuModal.open) {
    if (spuModal.color) backToSpu()
    else closeSpuModal()
    return
  }
  if (showSuggest.value) {
    showSuggest.value = false
    return
  }
  if (specVisible.value) {
    specVisible.value = false
    return
  }
  if (drawerType.value) closeDrawer()
}

watch(
  () => [
    board.value.grade,
    board.value.warehouse,
    board.value.dateFrom,
    board.value.dateTo,
    board.value.search,
    board.value.area,
    board.value.warn,
  ],
  () => {
    detailPage.value = 1
  },
)

watch(
  () => [
    balance.value.warehouse,
    balance.value.name,
    balance.value.color,
    balance.value.mode,
    balance.value.search,
  ],
  () => {
    balancePage.value = 1
  },
)

watch(detailRows, (rows) => {
  const maxPage = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
  if (detailPage.value > maxPage) detailPage.value = maxPage
})

watch(balanceRows, (rows) => {
  const maxPage = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
  if (balancePage.value > maxPage) balancePage.value = maxPage
})

watch(
  () => dataset.value,
  () => {
    detailPage.value = 1
    balancePage.value = 1
    closeSpuModal()
  },
)

onMounted(() => {
  window.addEventListener('keydown', handleKeydown)
  void store.load().then((ok) => {
    if (!ok && !loading.value) {
      ElMessage.error(store.error || '加载库位看板预览数据失败')
    }
    nextTick(syncDateInputs)
  })
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown)
})
</script>

<template>
  <main class="slot-board-page">
    <header class="sb-page-header">
      <PanelNavigation />
      <div class="sb-head">
        <div class="sb-head__left">
          <h1 class="sb-title">库位看板</h1>
          <span class="sb-head__sep" aria-hidden="true" />
          <span class="sb-head__context">{{ currentViewWarehouseLabel }}</span>
          <span class="sb-data-day" :title="sourceDateTitle">
            <i class="sb-data-day__dot" />
            数据日 {{ meta?.dataDate || '—' }}
          </span>
          <span class="sb-badge sb-badge--sim" :title="sourceDateTitle">
            {{ previewBadgeText }}
          </span>
        </div>
        <div class="sb-head__right">
          <div class="sb-view-switch" role="tablist" aria-label="页面视图">
            <button
              type="button"
              role="tab"
              :aria-selected="view === 'board'"
              :class="{ 'is-active': view === 'board' }"
              @click="switchView('board')"
            >
              库位总览
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="view === 'balance'"
              :class="{ 'is-active': view === 'balance' }"
              @click="switchView('balance')"
            >
              库存结存
            </button>
          </div>
          <button type="button" class="sb-btn" @click="specVisible = true">
            口径说明
          </button>
          <button
            type="button"
            class="sb-btn sb-btn--primary"
            :disabled="loading"
            @click="handleRefresh"
          >
            <span v-if="loading" class="sb-btn__spinner" aria-hidden="true" />
            {{ loading ? '刷新中…' : '刷新数据' }}
          </button>
        </div>
      </div>
    </header>

    <div ref="contentRef" class="sb-content">
      <div v-if="!loaded && !error" class="sb-card sb-loading">
        <span class="sb-spinner" aria-hidden="true" />
        <span>正在读取现有库存、库存条数与销售明细湖，并生成库位预览…</span>
      </div>

      <div v-else-if="!loaded && error" class="sb-card sb-empty">
        <div class="sb-empty__title">预览数据构建失败</div>
        <div>{{ error }}</div>
        <button type="button" class="sb-btn sb-btn--primary" @click="store.load()">
          重新加载
        </button>
      </div>

      <div v-else-if="!allRows.length" class="sb-card sb-empty">
        <div class="sb-empty__title">当前工作区没有可展示的 SKU</div>
        <div>请先在需求表导入产品资料与库存结存数据，再回到本页刷新。</div>
        <button type="button" class="sb-btn sb-btn--primary" @click="goMain">
          去需求表
        </button>
      </div>

      <!-- 第一视图：库位总览 -->
      <section
        v-else-if="view === 'board'"
        class="sb-board-view"
        aria-label="库位总览"
      >
        <div class="sb-filter-sticky">
          <div class="sb-filter-bar">
            <div class="sb-filter-row sb-filter-row--grade">
              <span class="sb-filter-caption">分级</span>
              <div class="sb-grade-cards" role="tablist" aria-label="分级筛选">
                <button
                  v-for="tab in gradeTabs"
                  :key="tab.key"
                  type="button"
                  role="tab"
                  class="sb-grade-card"
                  :class="{ 'is-active': board.grade === tab.key }"
                  :aria-selected="board.grade === tab.key"
                  @click="selectGrade(tab.key)"
                >
                  <span class="sb-grade-card__label">{{ tab.label }}</span>
                  <span class="sb-grade-card__meta">
                    {{ formatInt(tab.count) }} 个 SPU · {{ formatPercent(tab.share) }}
                  </span>
                </button>
              </div>
            </div>

            <div class="sb-filter-row">
              <label class="sb-filter-field">
                <span>库存仓</span>
                <select
                  class="sb-select sb-warehouse-select"
                  :value="board.warehouse"
                  aria-label="库存仓筛选"
                  @change="changeBoardWarehouse($event.target.value)"
                >
                  <option
                    v-for="item in warehouses"
                    :key="item.id"
                    :value="item.id"
                    :disabled="Boolean(item.disabled)"
                  >
                    {{ item.disabled ? `${item.label}（暂无数据）` : item.label }}
                  </option>
                </select>
              </label>

              <div class="sb-filter-field">
                <span>流量区间</span>
                <input
                  ref="dateFromInput"
                  type="date"
                  class="sb-input sb-date"
                  :value="board.dateFrom"
                  :min="meta?.rangeStart || ''"
                  :max="meta?.rangeEnd || ''"
                  aria-label="流量区间开始日期"
                  @change="handleDateChange('from', $event)"
                />
                <span class="sb-date-sep">—</span>
                <input
                  ref="dateToInput"
                  type="date"
                  class="sb-input sb-date"
                  :value="board.dateTo"
                  :min="meta?.rangeStart || ''"
                  :max="meta?.rangeEnd || ''"
                  aria-label="流量区间结束日期"
                  @change="handleDateChange('to', $event)"
                />
                <button
                  v-if="meta && (board.dateFrom !== meta.rangeStart || board.dateTo !== meta.rangeEnd)"
                  type="button"
                  class="sb-link-btn sb-date-reset"
                  @click="restoreFullRange"
                >
                  恢复全区间
                </button>
                <span
                  class="sb-help"
                  title="流量区间只影响流入 / 流出 / 变动，不影响库存、条数、坑位、容量、分级、预警与评分"
                >
                  ?
                </span>
              </div>
            </div>
          </div>
        </div>

        <div v-if="!warehouseHasPlan" class="sb-card sb-empty sb-empty--warehouse">
          <div class="sb-empty__title">{{ currentBoardWarehouseLabel }}暂无库位规划</div>
          <div>当前预览只为广州仓配置了 11 个区域与 {{ formatInt(totalCapacity) }} 个坑位容量，福建仓和杭州仓暂无库位规划。</div>
          <div class="sb-empty__actions">
            <button type="button" class="sb-btn sb-btn--primary" @click="changeBoardWarehouse('GZ')">
              切回广州仓
            </button>
            <button type="button" class="sb-btn" @click="changeBoardWarehouse('')">
              查看全部库存仓
            </button>
          </div>
        </div>

        <template v-else>
          <section class="sb-kpi-row" aria-label="库位总览指标">
            <article class="sb-card sb-kpi-card sb-kpi-card--overview">
              <div class="sb-kpi-head">
                <h2 class="sb-card-title">
                  {{ board.grade === 'ALL' ? '库存总览' : `${scopeGradeLabel} 库存总览` }}
                </h2>
                <span
                  class="sb-help"
                  :title="`总占 = 在仓占坑 + 在途占坑。每坑条数按全仓反推估算（${rollsPerSlot} 条 / 坑），待重坑率数据接入后替换；${thresholdText}。`"
                >
                  ?
                </span>
              </div>
              <table class="sb-kpi-table" aria-label="库存总览明细">
                <thead>
                  <tr>
                    <th class="sb-kpi-table__rowhead" />
                    <th>库存<small>公斤</small></th>
                    <th>条数<small>条</small></th>
                    <th>占坑<small>个</small></th>
                    <th title="在仓行 = 未含在途前的剩余；合计行 = 在途占坑后的剩余">
                      剩余坑位<small>个</small>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="row in overviewRows"
                    :key="row.label"
                    :class="{ 'is-total': row.total }"
                  >
                    <th class="sb-kpi-table__rowhead" scope="row">{{ row.label }}</th>
                    <td class="sb-num">{{ row.stock }}</td>
                    <td class="sb-num">{{ row.rolls }}</td>
                    <td class="sb-num">{{ row.slots }}</td>
                    <td class="sb-num" :class="{ 'sb-neg': row.remainNeg }">{{ row.remain }}</td>
                  </tr>
                </tbody>
              </table>
            </article>

            <article class="sb-card sb-kpi-card sb-kpi-card--flow">
              <div class="sb-kpi-head">
                <h2 class="sb-card-title">库存变动</h2>
                <span
                  class="sb-help"
                  :title="`变动 = 流入 − 流出。统计区间按回货 / 出库日期；流入${inboundFlowReal ? '来自回货表' : '为模拟'}，流出${outboundFlowReal ? '来自销售明细湖' : '为模拟'}；区间只影响流入 / 流出 / 变动。`"
                >
                  ?
                </span>
                <span class="sb-kpi-range">
                  {{ formatDateRange(board.dateFrom, board.dateTo) }}
                </span>
              </div>
              <table class="sb-kpi-table sb-kpi-table--flow" aria-label="库存变动明细">
                <thead>
                  <tr>
                    <th class="sb-kpi-table__rowhead" />
                    <th>库存<small>公斤</small></th>
                    <th>条数<small>条</small></th>
                    <th>坑位<small>个</small></th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="row in flowRows"
                    :key="row.label"
                    :class="{ 'is-total': row.total }"
                  >
                    <th class="sb-kpi-table__rowhead" scope="row">{{ row.label }}</th>
                    <td class="sb-num" :class="row.stockTone">{{ row.stock }}</td>
                    <td class="sb-num" :class="row.rollsTone">{{ row.rolls }}</td>
                    <td class="sb-num" :class="row.slotsTone">{{ row.slots }}</td>
                  </tr>
                </tbody>
              </table>
            </article>
          </section>

          <section class="sb-warehouse-shell" aria-label="库存仓 · 库位区域">
            <div class="sb-warehouse-shell__head">
              <div class="sb-warehouse-shell__bar">
                <h2 class="sb-card-title">{{ warehouseShellTitle }}</h2>
                <span class="sb-warehouse-shell__scope">{{ scopeTagText }}</span>
                <div class="sb-area-actions">
                  <button
                    type="button"
                    class="sb-link-btn"
                    :aria-expanded="!areaCollapsed"
                    aria-controls="slot-area-list"
                    :title="areaCollapsed ? `展开 ${areaSummary.total} 个区域列表` : '收起区域列表，给下方明细留出空间'"
                    @click="toggleAreaCollapsed"
                  >
                    {{ areaCollapsed ? '展开列表' : '收起列表' }}
                  </button>
                  <button type="button" class="sb-link-btn" @click="openCapacity">
                    容量明细 →
                  </button>
                </div>
              </div>

              <div class="sb-capacity-strip" aria-label="库存仓容量水位">
                <div class="sb-capacity-strip__info">
                  <div class="sb-capacity-strip__rates">
                    <span class="sb-capacity-strip__metric">
                      <span class="sb-capacity-strip__label">利用率</span>
                      <strong class="sb-capacity-strip__value">
                        {{ formatPercent(summary.utilization) }}
                      </strong>
                    </span>
                    <span class="sb-capacity-strip__metric">
                      <span class="sb-capacity-strip__label">剩余率</span>
                      <strong
                        class="sb-capacity-strip__value"
                        :class="{ 'sb-capacity-strip__value--neg': summary.remaining < 0 }"
                      >
                        {{ formatPercent(remainingRate) }}
                      </strong>
                    </span>
                    <span
                      class="sb-capacity-strip__status"
                      :class="`sb-capacity-strip__status--${statusClass(summary.status)}`"
                    >
                      {{ statusLabel(summary.status) }}
                    </span>
                  </div>
                  <div class="sb-capacity-strip__details">
                    <span class="sb-capacity-strip__detail">
                      <i class="sb-dot sb-dot--used" />在仓占坑
                      <b>{{ formatSlot(summary.usedSlots) }}</b>
                    </span>
                    <span class="sb-capacity-strip__detail">
                      <i class="sb-dot sb-dot--need" />在途占坑
                      <b>{{ formatSlot(summary.needSlots) }}</b>
                    </span>
                    <span class="sb-capacity-strip__detail">
                      总占 <b>{{ formatSlot(summary.totalSlots) }}</b> /
                      {{ formatInt(totalCapacity) }} 坑
                    </span>
                    <span
                      class="sb-capacity-strip__detail"
                      :class="{ 'sb-neg': summary.remaining < 0 }"
                    >
                      剩余 <b>{{ formatSlot(summary.remaining) }}</b> 坑
                    </span>
                  </div>
                </div>
                <div class="sb-capacity-strip__bar-wrap">
                  <div
                    class="sb-bar sb-capacity-strip__bar"
                    :class="`sb-bar--${statusClass(summary.status)}`"
                    role="img"
                    :aria-label="`在仓占坑 ${formatSlot(summary.usedSlots)} 坑，在途占坑 ${formatSlot(summary.needSlots)} 坑，容量 ${formatInt(totalCapacity)} 坑`"
                  >
                    <span class="sb-bar__used" :style="{ width: summaryBar.used }" />
                    <span class="sb-bar__need" :style="{ width: summaryBar.need }" />
                  </div>
                </div>
              </div>
            </div>

            <div class="sb-warehouse-shell__body">
              <div
                id="slot-area-list"
                v-show="!areaCollapsed"
                class="sb-warehouse-grid"
              >
              <section
                v-for="group in subWarehouseStats"
                :key="group.subWarehouseKey || group.subWarehouseName"
                class="sb-warehouse-card"
                :class="`sb-warehouse-card--${statusClass(group.status)}`"
                :aria-label="`${group.subWarehouseName} 区域列表`"
              >
                <button
                  type="button"
                  class="sb-warehouse-head"
                  :aria-label="`查看${group.subWarehouseName}分仓汇总`"
                  :title="`${group.subWarehouseName} · 容量 ${formatInt(group.capacitySlots)} 坑 · 剩余 ${formatSlot(group.remaining)} 坑 · 点此查看分仓汇总`"
                  @click="openSubWarehouse(group.subWarehouseKey)"
                >
                  <svg
                    class="sb-warehouse-icon"
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                  >
                    <path
                      d="M1.5 6.2 8 2l6.5 4.2V14h-4V9.8h-5V14h-4z"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.3"
                      stroke-linejoin="round"
                    />
                  </svg>
                  <span class="sb-warehouse-heading">
                    <strong>{{ group.subWarehouseName }}</strong>
                    <small>
                      {{ group.areaCount }} 区 · {{ formatInt(group.capacitySlots) }} 坑
                    </small>
                  </span>
                  <span class="sb-warehouse-metrics">
                    <span class="sb-warehouse-util">
                      利用率 <b>{{ formatPercent(group.utilization) }}</b>
                    </span>
                    <span class="sb-warehouse-metrics__sep" aria-hidden="true">·</span>
                    <span
                      class="sb-warehouse-remaining"
                      :class="{ 'sb-warehouse-remaining--neg': group.remaining < 0 }"
                    >
                      剩余率 <b>{{ formatPercent(group.remainingRate) }}</b>
                    </span>
                    <span class="sb-warehouse-metrics__sep" aria-hidden="true">·</span>
                    <span
                      class="sb-warehouse-status"
                      :class="`sb-warehouse-status--${statusClass(group.status)}`"
                    >
                      {{ statusLabel(group.status) }}
                    </span>
                  </span>
                </button>

                <div class="sb-warehouse-body">
                  <div class="sb-area-table-wrap">
                    <table
                      class="sb-table sb-area-table"
                      :aria-label="`${group.subWarehouseName} 区域列表`"
                    >
                      <colgroup>
                        <col style="width: 10%" />
                        <col style="width: 9.5%" />
                        <col style="width: 12.5%" />
                        <col style="width: 12.5%" />
                        <col style="width: 15.5%" />
                        <col style="width: 15.5%" />
                        <col style="width: 12%" />
                        <col style="width: 12.5%" />
                      </colgroup>
                      <thead>
                        <tr>
                          <th class="sb-center">区域</th>
                          <th class="sb-center">状态</th>
                          <th
                            class="sb-center"
                            :title="`${areaUtilizationHint}；紧张 ≥ 90%，超仓 > 100%`"
                          >
                            利用率
                          </th>
                          <th class="sb-center">剩余率</th>
                          <th class="sb-num">在仓占坑</th>
                          <th class="sb-num">在途占坑</th>
                          <th class="sb-num">剩余</th>
                          <th class="sb-num">容量</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr
                          v-for="area in group.areas"
                          :key="area.areaKey || area.areaCode"
                          class="is-clickable sb-area-row"
                          :class="`sb-area-row--${statusClass(area.status)}`"
                          :style="areaFillStyle(area)"
                          tabindex="0"
                          role="button"
                          :aria-label="`查看区域 ${area.areaCode} 占用明细`"
                          :title="`${area.areaCode} · ${group.subWarehouseName} · 利用率 ${formatPercent(area.utilization)} · 剩余率 ${formatPercent(area.remainingRate)}`"
                          @click="openArea(area.areaCode)"
                          @keydown.enter.prevent="openArea(area.areaCode)"
                          @keydown.space.prevent="openArea(area.areaCode)"
                        >
                          <td class="sb-center">
                            <strong class="sb-area-code">{{ area.areaCode }}</strong>
                          </td>
                          <td class="sb-center">
                            <span
                              class="sb-area-status"
                              :class="`sb-area-status--${statusClass(area.status)}`"
                            >
                              {{ statusLabel(area.status) }}
                            </span>
                          </td>
                          <td class="sb-center">
                            <span class="sb-area-usage">
                              <strong
                                class="sb-area-usage__text"
                                :class="`sb-area-usage__text--${statusClass(area.status)}`"
                              >
                                {{ formatPercent(area.utilization) }}
                              </strong>
                            </span>
                          </td>
                          <td class="sb-center">
                            <strong
                              class="sb-area-remaining-rate"
                              :class="`sb-area-remaining-rate--${statusClass(area.status)}`"
                            >
                              {{ formatPercent(area.remainingRate) }}
                            </strong>
                          </td>
                          <td class="sb-num">{{ formatSlot(area.usedSlots) }}</td>
                          <td class="sb-num">{{ formatSlot(area.needSlots) }}</td>
                          <td
                            class="sb-num sb-area-remaining"
                            :class="{ 'sb-neg': area.remaining < 0 }"
                          >
                            {{ formatSlot(area.remaining) }}
                          </td>
                          <td class="sb-num sb-area-capacity">
                            {{ formatInt(area.capacitySlots) }}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </section>
              </div>
            </div>
          </section>

          <section class="sb-card sb-detail-card" aria-label="备货明细">
            <div class="sb-detail-toolbar">
              <div class="sb-card-head">
                <h2 class="sb-card-title">备货明细</h2>
                <span class="sb-count-group">
                  SPU 分级：{{ scopeGradeLabel }} · {{ formatInt(scopeSpuCount) }} 个 SPU
                </span>
                <span
                  class="sb-help"
                  title="按当前 SPU 分级 / 库存仓 / 流量区间展示全部备货明细（按品名聚合全部颜色）；缺货预警只是可选筛选，不影响上方 KPI 和区域列表。"
                >
                  ?
                </span>
              </div>

              <div class="sb-detail-filters">
                <div class="sb-search-wrap">
                  <input
                    v-model="board.search"
                    type="search"
                    class="sb-input sb-search"
                    placeholder="搜索品名或颜色，如：树脂网 / 黑色"
                    aria-label="搜索品名或颜色"
                    autocomplete="off"
                    @focus="showSuggest = true"
                    @blur="showSuggest = false"
                    @keydown.esc="showSuggest = false"
                  />
                  <div v-if="suggestOpen" class="sb-suggest" role="listbox">
                    <button
                      v-for="hit in suggestHits"
                      :key="hit.product"
                      type="button"
                      class="sb-suggest__item"
                      role="option"
                      @mousedown.prevent="selectSuggest(hit)"
                    >
                      <span class="sb-suggest__main">
                        <span class="sb-suggest__name">
                          {{ hit.product }}
                        </span>
                        <span class="sb-suggest__meta">
                          SPU 分级 {{ hit.gradeLabel || '—' }} · 库位 {{ hit.areaDisplay || '—' }} ·
                          在仓 {{ formatInt(hit.inRolls) }} 条 · 在途 {{ formatInt(hit.trRolls) }} 条
                        </span>
                      </span>
                      <span class="sb-suggest__right">
                        库存变动
                        <b
                          :class="hit.netKg > 0 ? 'sb-pos' : hit.netKg < 0 ? 'sb-neg' : ''"
                        >
                          {{ formatSignedQty(hit.netKg) }}
                        </b>
                      </span>
                    </button>
                    <div v-if="!suggestHits.length" class="sb-suggest__empty">
                      未匹配到品名或颜色
                    </div>
                  </div>
                </div>
                <select
                  v-model="board.area"
                  class="sb-select sb-area-select"
                  aria-label="库位筛选"
                >
                  <option value="">全部库位</option>
                  <option
                    v-for="area in activeAreaPlan"
                    :key="area.areaKey || area.areaCode"
                    :value="area.areaCode"
                  >
                    {{ area.areaCode }} · {{ area.subWarehouseName }}
                  </option>
                </select>
                <select
                  v-model="board.warn"
                  class="sb-select sb-warn-select"
                  aria-label="预警筛选"
                  title="仅缺货预警 = 现有系统预警灯为紧急补货 / 常规补货（urgencyTone = red / yellow）"
                >
                  <option value="">全部预警</option>
                  <option value="warn">仅缺货预警</option>
                </select>
                <button
                  type="button"
                  class="sb-link-btn"
                  :disabled="!hasDetailFilter"
                  @click="resetDetailFilters"
                >
                  重置
                </button>
                <span class="sb-count-group">
                  筛选后 <b>{{ formatInt(detailRows.length) }}</b> 个 SPU
                </span>
                <div class="sb-col-toggle" role="group" aria-label="列显示">
                  <span>列</span>
                  <div class="sb-seg">
                    <button
                      type="button"
                      :class="{ 'is-active': !compactDetail }"
                      :aria-pressed="!compactDetail"
                      @click="compactDetail = false"
                    >
                      完整
                    </button>
                    <button
                      type="button"
                      :class="{ 'is-active': compactDetail }"
                      :aria-pressed="compactDetail"
                      @click="compactDetail = true"
                    >
                      精简
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div class="sb-table-wrap sb-table-wrap--flush sb-detail-table-wrap">
              <table
                class="sb-table sb-detail-table"
                :class="{ 'sb-detail-table--compact': compactDetail }"
              >
                <colgroup v-if="compactDetail">
                  <col style="width: 22.5%" />
                  <col style="width: 5%" />
                  <col style="width: 5%" />
                  <col style="width: 9%" />
                  <col style="width: 8%" />
                  <col style="width: 9%" />
                  <col style="width: 8%" />
                  <col style="width: 8%" />
                  <col style="width: 8.5%" />
                  <col style="width: 8.5%" />
                  <col style="width: 8.5%" />
                </colgroup>
                <colgroup v-else>
                  <col style="width: 16%" />
                  <col style="width: 6%" />
                  <col style="width: 6%" />
                  <col style="width: 8%" />
                  <col style="width: 7%" />
                  <col style="width: 7%" />
                  <col style="width: 8%" />
                  <col style="width: 7%" />
                  <col style="width: 7%" />
                  <col style="width: 8%" />
                  <col style="width: 7%" />
                  <col style="width: 7%" />
                  <col style="width: 6%" />
                </colgroup>
                <thead>
                  <tr v-if="compactDetail">
                    <th v-sticky-product-width class="sb-col-left sb-sticky-col">
                      品名
                    </th>
                    <th class="sb-center">分级</th>
                    <th class="sb-center">库位</th>
                    <th class="sb-num">在仓<small>(公斤)</small></th>
                    <th class="sb-num">在仓条数</th>
                    <th class="sb-num">在途<small>(公斤)</small></th>
                    <th class="sb-num">在途条数</th>
                    <th class="sb-num">区域余量<small>(坑)</small></th>
                    <th class="sb-num">流入<small>(公斤)</small></th>
                    <th class="sb-num">流出<small>(公斤)</small></th>
                    <th class="sb-num">变动<small>(公斤)</small></th>
                  </tr>
                  <tr v-else>
                    <th v-sticky-product-width class="sb-col-left sb-sticky-col">
                      品名
                    </th>
                    <th class="sb-center">分级</th>
                    <th class="sb-center">库位</th>
                    <th class="sb-num">在仓<small>(公斤)</small></th>
                    <th class="sb-num">在仓条数</th>
                    <th class="sb-num">在仓占坑</th>
                    <th class="sb-num">在途<small>(公斤)</small></th>
                    <th class="sb-num">在途条数</th>
                    <th class="sb-num">在途占坑</th>
                    <th class="sb-num">区域余量<small>(坑)</small></th>
                    <th class="sb-num">流入<small>(公斤)</small></th>
                    <th class="sb-num">流出<small>(公斤)</small></th>
                    <th class="sb-num">变动<small>(公斤)</small></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="!detailRows.length">
                    <td :colspan="compactDetail ? 11 : 13" class="sb-table-empty">
                      <div>{{ detailEmptyText }}</div>
                      <div class="sb-table-empty__actions">
                        <button
                          v-if="hasDetailFilter"
                          type="button"
                          class="sb-btn sb-btn--sm"
                          @click="resetDetailFilters"
                        >
                          清空筛选
                        </button>
                        <button
                          v-if="board.grade !== 'ALL'"
                          type="button"
                          class="sb-btn sb-btn--sm"
                          @click="selectGrade('ALL')"
                        >
                          查看总览
                        </button>
                      </div>
                    </td>
                  </tr>

                  <template v-if="compactDetail">
                    <tr
                      v-for="row in pageDetailRows"
                      :key="row.product"
                      class="is-clickable"
                      tabindex="0"
                      role="button"
                      :aria-label="`查看 ${row.product} 品名明细`"
                      :title="rowTooltip(row)"
                      @click="openSpu(row.product)"
                      @keydown.enter.prevent="openSpu(row.product)"
                      @keydown.space.prevent="openSpu(row.product)"
                    >
                      <td class="sb-col-left sb-sticky-col">
                        <strong class="sb-product-name" :title="row.product">
                          {{ row.product }}
                        </strong>
                        <span v-if="row.negativeStock" class="sb-badge sb-badge--warn">
                          负库存
                        </span>
                      </td>
                      <td class="sb-center">
                        <span
                          class="sb-grade"
                          :class="`sb-grade--${gradeToneClass(row.gradeKey)}`"
                        >
                          {{ row.gradeLabel || '—' }}
                        </span>
                      </td>
                      <td class="sb-center">
                        <button
                          v-if="row.areaCodes?.length === 1"
                          type="button"
                          class="sb-area-chip"
                          :title="`查看 ${row.areaCodes[0]} 区域明细`"
                          @click.stop="openArea(row.areaCodes[0])"
                          @keydown.enter.stop
                          @keydown.space.stop
                        >
                          {{ row.areaDisplay }}
                        </button>
                        <span
                          v-else
                          class="sb-area-chip"
                          :title="`涉及区域：${row.areaCodes?.join(' / ') || '—'}`"
                        >
                          {{ row.areaDisplay }}
                        </span>
                      </td>
                      <td class="sb-num">{{ formatQty(row.stockKg) }}</td>
                      <td
                        class="sb-num"
                        :class="{ 'sb-neg': row.stockRollsAnomaly }"
                        :title="
                          row.stockRollsAnomaly
                            ? '库存条数小于 0 或为 0 但仍有库存，占坑按 0 折算'
                            : '来自库存结存表的库存条数'
                        "
                      >
                        {{ formatInt(row.inRolls) }}
                      </td>
                      <td class="sb-num">{{ formatQty(row.transitKg) }}</td>
                      <td class="sb-num">{{ formatInt(row.trRolls) }}</td>
                      <td
                        class="sb-num"
                        :class="{ 'sb-neg': row.areaRemaining < 0 }"
                        :title="`涉及 ${row.areaCodes?.length || 0} 个区域，按涉及区域剩余合计`"
                      >
                        {{ formatSlot(row.areaRemaining) }}
                      </td>
                      <td class="sb-num">{{ formatQty(row.inflowKg) }}</td>
                      <td class="sb-num">{{ formatQty(row.outflowKg) }}</td>
                      <td
                        class="sb-num"
                        :class="row.netKg > 0 ? 'sb-pos' : row.netKg < 0 ? 'sb-neg' : ''"
                      >
                        {{ formatSignedQty(row.netKg) }}
                      </td>
                    </tr>
                  </template>

                  <template v-else>
                    <tr
                      v-for="row in pageDetailRows"
                      :key="row.product"
                      class="is-clickable"
                      tabindex="0"
                      role="button"
                      :aria-label="`查看 ${row.product} 品名明细`"
                      :title="rowTooltip(row)"
                      @click="openSpu(row.product)"
                      @keydown.enter.prevent="openSpu(row.product)"
                      @keydown.space.prevent="openSpu(row.product)"
                    >
                      <td class="sb-col-left sb-sticky-col">
                        <strong class="sb-product-name" :title="row.product">
                          {{ row.product }}
                        </strong>
                        <span v-if="row.negativeStock" class="sb-badge sb-badge--warn">
                          负库存
                        </span>
                      </td>
                      <td class="sb-center">
                        <span
                          class="sb-grade"
                          :class="`sb-grade--${gradeToneClass(row.gradeKey)}`"
                        >
                          {{ row.gradeLabel || '—' }}
                        </span>
                      </td>
                      <td class="sb-center">
                        <button
                          v-if="row.areaCodes?.length === 1"
                          type="button"
                          class="sb-area-chip"
                          :title="`查看 ${row.areaCodes[0]} 区域明细`"
                          @click.stop="openArea(row.areaCodes[0])"
                          @keydown.enter.stop
                          @keydown.space.stop
                        >
                          {{ row.areaDisplay }}
                        </button>
                        <span
                          v-else
                          class="sb-area-chip"
                          :title="`涉及区域：${row.areaCodes?.join(' / ') || '—'}`"
                        >
                          {{ row.areaDisplay }}
                        </span>
                      </td>
                      <td class="sb-num">{{ formatQty(row.stockKg) }}</td>
                      <td
                        class="sb-num"
                        :class="{ 'sb-neg': row.stockRollsAnomaly }"
                        :title="
                          row.stockRollsAnomaly
                            ? '库存条数小于 0 或为 0 但仍有库存，占坑按 0 折算'
                            : '来自库存结存表的库存条数'
                        "
                      >
                        {{ formatInt(row.inRolls) }}
                      </td>
                      <td class="sb-num">{{ formatSlot(row.usedSlots) }}</td>
                      <td class="sb-num">{{ formatQty(row.transitKg) }}</td>
                      <td class="sb-num">{{ formatInt(row.trRolls) }}</td>
                      <td class="sb-num">{{ formatSlot(row.needSlots) }}</td>
                      <td
                        class="sb-num"
                        :class="{ 'sb-neg': row.areaRemaining < 0 }"
                        :title="`涉及 ${row.areaCodes?.length || 0} 个区域，按涉及区域剩余合计`"
                      >
                        {{ formatSlot(row.areaRemaining) }}
                      </td>
                      <td class="sb-num">{{ formatQty(row.inflowKg) }}</td>
                      <td class="sb-num">{{ formatQty(row.outflowKg) }}</td>
                      <td
                        class="sb-num"
                        :class="row.netKg > 0 ? 'sb-pos' : row.netKg < 0 ? 'sb-neg' : ''"
                      >
                        {{ formatSignedQty(row.netKg) }}
                      </td>
                    </tr>
                  </template>
                </tbody>
                <tfoot v-if="detailRows.length">
                  <tr v-if="compactDetail">
                    <td colspan="3" class="sb-col-left">
                      合计（{{ formatInt(detailRows.length) }} 个 SPU）
                    </td>
                    <td class="sb-num">{{ formatQty(detailSummary.stockKg) }}</td>
                    <td class="sb-num">{{ formatInt(detailSummary.inRolls) }}</td>
                    <td class="sb-num">{{ formatQty(detailSummary.transitKg) }}</td>
                    <td class="sb-num">{{ formatInt(detailSummary.trRolls) }}</td>
                    <td
                      class="sb-num"
                      :class="{ 'sb-neg': detailAreaSummary.remaining < 0 }"
                      :title="`涉及 ${detailAreaSummary.count} 个区域，按区域去重汇总`"
                    >
                      {{ formatSlot(detailAreaSummary.remaining) }}
                    </td>
                    <td class="sb-num">{{ formatQty(detailSummary.inflowKg) }}</td>
                    <td class="sb-num">{{ formatQty(detailSummary.outflowKg) }}</td>
                    <td class="sb-num" :class="signedClass(detailSummary.netKg)">
                      {{ formatSignedQty(detailSummary.netKg) }}
                    </td>
                  </tr>
                  <tr v-else>
                    <td colspan="3" class="sb-col-left">
                      合计（{{ formatInt(detailRows.length) }} 个 SPU）
                    </td>
                    <td class="sb-num">{{ formatQty(detailSummary.stockKg) }}</td>
                    <td class="sb-num">{{ formatInt(detailSummary.inRolls) }}</td>
                    <td class="sb-num">{{ formatSlot(detailSummary.usedSlots) }}</td>
                    <td class="sb-num">{{ formatQty(detailSummary.transitKg) }}</td>
                    <td class="sb-num">{{ formatInt(detailSummary.trRolls) }}</td>
                    <td class="sb-num">{{ formatSlot(detailSummary.needSlots) }}</td>
                    <td
                      class="sb-num"
                      :class="{ 'sb-neg': detailAreaSummary.remaining < 0 }"
                      :title="`涉及 ${detailAreaSummary.count} 个区域，按区域去重汇总`"
                    >
                      {{ formatSlot(detailAreaSummary.remaining) }}
                    </td>
                    <td class="sb-num">{{ formatQty(detailSummary.inflowKg) }}</td>
                    <td class="sb-num">{{ formatQty(detailSummary.outflowKg) }}</td>
                    <td class="sb-num" :class="signedClass(detailSummary.netKg)">
                      {{ formatSignedQty(detailSummary.netKg) }}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>

            <div class="sb-table-note sb-detail-footer">
              <span>
                涉及 <b>{{ formatInt(detailAreaSummary.count) }}</b> 个区 · 区域余量合计
                <b :class="{ 'sb-neg': detailAreaSummary.remaining < 0 }">
                  {{ formatSlot(detailAreaSummary.remaining) }}
                </b>
                坑 · 缺货预警
                <b :class="{ 'sb-neg': detailWarningCount > 0 }">
                  {{ formatInt(detailWarningCount) }}
                </b>
                个 SPU
              </span>
              <SlotBoardPager
                v-model:page="detailPage"
                :page-size="PAGE_SIZE"
                :total="detailRows.length"
                class="sb-detail-pager"
              />
            </div>
          </section>
        </template>
      </section>

      <!-- 第二视图：库存结存（独立筛选） -->
      <section
        v-else
        class="sb-balance-view"
        aria-label="库存结存"
      >
        <section class="sb-card sb-balance-card" aria-label="库存结存明细">
          <div class="sb-balance-toolbar">
            <h2 class="sb-card-title">库存结存</h2>
            <span
              class="sb-help"
              title="全仓台账口径，独立筛选，不随库位总览的分级 / 库存仓 / 流量区间变化；区域余量为全仓口径。"
            >
              ?
            </span>

            <label class="sb-filter-field">
              <span>库存仓</span>
              <select
                v-model="balance.warehouse"
                class="sb-select sb-warehouse-select"
                aria-label="结存库存仓筛选"
              >
                <option
                  v-for="item in warehouses"
                  :key="item.id"
                  :value="item.id"
                  :disabled="Boolean(item.disabled)"
                >
                  {{ item.disabled ? `${item.label}（暂无数据）` : item.label }}
                </option>
              </select>
            </label>

            <label class="sb-filter-field">
              <span>品名</span>
              <select
                v-model="balance.name"
                class="sb-select sb-name-select"
                aria-label="结存品名筛选"
              >
                <option value="">全部品名</option>
                <option v-for="name in balanceOptions.names" :key="name" :value="name">
                  {{ name }}
                </option>
              </select>
            </label>

            <label class="sb-filter-field">
              <span>颜色</span>
              <input
                v-model.trim="balance.color"
                type="search"
                class="sb-input sb-color-input"
                placeholder="全部颜色"
                aria-label="结存颜色筛选"
              />
            </label>

            <label class="sb-filter-field">
              <span>显示方式</span>
              <select
                v-model="balance.mode"
                class="sb-select sb-mode-select"
                aria-label="显示方式"
              >
                <option
                  v-for="option in balanceModeOptions"
                  :key="option.value"
                  :value="option.value"
                >
                  {{ option.label }}
                </option>
              </select>
            </label>

            <input
              v-model.trim="balance.search"
              type="search"
              class="sb-input sb-search"
              :placeholder="
                returnRecordsReal
                  ? '搜索品名 / 颜色 / 生产卡号 / 缸号 / 染厂'
                  : '搜索品名 / 颜色 / 库位 / 批号'
              "
              aria-label="搜索库存结存"
            />
            <button
              type="button"
              class="sb-link-btn"
              :disabled="!hasBalanceFilter"
              @click="resetBalanceFilters"
            >
              重置
            </button>
            <span class="sb-balance-count">{{ balanceCountText }}</span>
          </div>

          <!-- 明细模式 -->
          <div
            v-if="balance.mode === 'detail'"
            class="sb-table-wrap sb-table-wrap--flush sb-balance-table-wrap"
          >
            <table class="sb-table sb-balance-table">
              <colgroup>
                <col style="width: 15%" />
                <col style="width: 9%" />
                <col style="width: 5%" />
                <col style="width: 5%" />
                <col style="width: 10%" />
                <col style="width: 8%" />
                <col style="width: 8%" />
                <col style="width: 10%" />
                <col style="width: 8%" />
                <col style="width: 8%" />
                <col style="width: 14%" />
              </colgroup>
              <thead>
                <tr>
                  <th v-sticky-product-width class="sb-sticky-col">品名</th>
                  <th class="sb-sticky-col sb-sticky-col--second">颜色</th>
                  <th class="sb-center">分级</th>
                  <th class="sb-center">库位</th>
                  <th class="sb-num">数量<small>(公斤)</small></th>
                  <th class="sb-num">条数</th>
                  <th
                    class="sb-num"
                    title="折合坑位：条数 ÷ 每坑位条数，保留小数参与汇总"
                  >
                    在仓占坑
                  </th>
                  <th class="sb-num">在途<small>(公斤)</small></th>
                  <th class="sb-num">在途条数</th>
                  <th
                    class="sb-num"
                    title="折合坑位：在途条数 ÷ 每坑位条数"
                  >
                    在途占坑
                  </th>
                  <th class="sb-num">区域余量<small>(坑)</small></th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!balanceRows.length">
                  <td colspan="11" class="sb-table-empty">
                    <div>{{ balanceEmptyText }}</div>
                    <div class="sb-table-empty__actions">
                      <button
                        v-if="hasBalanceFilter"
                        type="button"
                        class="sb-btn sb-btn--sm"
                        @click="resetBalanceFilters"
                      >
                        清空筛选
                      </button>
                      <button
                        v-else-if="!balanceHasWarehouseData"
                        type="button"
                        class="sb-btn sb-btn--sm"
                        @click="balance.warehouse = ''"
                      >
                        查看全部库存仓
                      </button>
                    </div>
                  </td>
                </tr>
                <tr
                  v-for="row in pageBalanceRows"
                  :key="row.skuId"
                  class="is-clickable"
                  tabindex="0"
                  role="button"
                  :aria-label="`查看 ${row.product} 品名明细`"
                  :title="rowTooltip(row)"
                  @click="openSpu(row.product)"
                  @keydown.enter.prevent="openSpu(row.product)"
                  @keydown.space.prevent="openSpu(row.product)"
                >
                  <td class="sb-sticky-col">
                    <strong class="sb-product-name" :title="row.product">
                      {{ row.product }}
                    </strong>
                  </td>
                  <td class="sb-sticky-col sb-sticky-col--second">
                    <div class="sb-color-cell">
                      <span class="sb-product-color" :title="row.color">
                        {{ row.color }}
                      </span>
                    </div>
                  </td>
                  <td class="sb-center">
                    <span class="sb-grade" :class="`sb-grade--${gradeToneClass(row.gradeKey)}`">
                      {{ row.gradeLabel || '—' }}
                    </span>
                  </td>
                  <td class="sb-center">
                    <span class="sb-area-chip sb-area-chip--static" :title="row.subWarehouseName">
                      {{ row.areaCode }}
                    </span>
                  </td>
                  <td class="sb-num">{{ formatQty(row.stockKg) }}</td>
                  <td
                    class="sb-num"
                    :class="{ 'sb-neg': row.stockRollsAnomaly }"
                    :title="
                      row.stockRollsAnomaly
                        ? '库存条数小于 0 或为 0 但仍有库存，占坑按 0 折算'
                        : '来自库存结存表的库存条数'
                    "
                  >
                    {{ formatInt(row.inRolls) }}
                  </td>
                  <td class="sb-num">{{ formatSlot(row.usedSlots) }}</td>
                  <td class="sb-num">{{ formatQty(row.transitKg) }}</td>
                  <td class="sb-num">{{ formatInt(row.trRolls) }}</td>
                  <td class="sb-num">{{ formatSlot(row.needSlots) }}</td>
                  <td class="sb-num" :class="{ 'sb-neg': row.areaRemaining < 0 }">
                    {{ formatSlot(row.areaRemaining) }}
                  </td>
                </tr>
              </tbody>
              <tfoot v-if="balanceRows.length">
                <tr>
                  <td colspan="4" class="sb-col-left">
                    合计（{{ formatInt(balanceRows.length) }} 行）
                  </td>
                  <td class="sb-num">{{ formatQty(balanceView.summary?.stockKg) }}</td>
                  <td class="sb-num">{{ formatInt(balanceView.summary?.inRolls) }}</td>
                  <td class="sb-num">{{ formatSlot(balanceView.summary?.usedSlots) }}</td>
                  <td class="sb-num">{{ formatQty(balanceView.summary?.transitKg) }}</td>
                  <td class="sb-num">{{ formatInt(balanceView.summary?.trRolls) }}</td>
                  <td class="sb-num">{{ formatSlot(balanceView.summary?.needSlots) }}</td>
                  <td
                    class="sb-num"
                    :class="{ 'sb-neg': balanceAreaSummary.remaining < 0 }"
                    :title="`涉及 ${balanceAreaSummary.count} 个区域，按区域去重汇总`"
                  >
                    {{ formatSlot(balanceAreaSummary.remaining) }}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>

          <!-- 按品名汇总模式 -->
          <div
            v-else-if="balance.mode === 'name'"
            class="sb-table-wrap sb-table-wrap--flush sb-balance-table-wrap"
          >
            <table class="sb-table sb-balance-table">
              <colgroup>
                <col style="width: 200px" />
                <col style="width: 104px" />
                <col style="width: 118px" />
                <col style="width: 104px" />
                <col style="width: 140px" />
                <col style="width: 100px" />
                <col style="width: 74px" />
                <col style="width: 84px" />
                <col style="width: 100px" />
                <col style="width: 82px" />
                <col style="width: 84px" />
              </colgroup>
              <thead>
                <tr>
                  <th class="sb-sticky-col">品名</th>
                  <th>颜色 / SKU</th>
                  <th>分级</th>
                  <th>库存仓</th>
                  <th>涉及区域</th>
                  <th class="sb-num">数量<small>(公斤)</small></th>
                  <th class="sb-num">条数</th>
                  <th
                    class="sb-num"
                    title="折合坑位：条数 ÷ 每坑位条数，保留小数参与汇总"
                  >
                    在仓占坑
                  </th>
                  <th class="sb-num">在途<small>(公斤)</small></th>
                  <th class="sb-num">在途条数</th>
                  <th
                    class="sb-num"
                    title="折合坑位：在途条数 ÷ 每坑位条数"
                  >
                    在途占坑
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!balanceRows.length">
                  <td colspan="11" class="sb-table-empty">
                    <div>{{ balanceEmptyText }}</div>
                    <div class="sb-table-empty__actions">
                      <button
                        v-if="hasBalanceFilter"
                        type="button"
                        class="sb-btn sb-btn--sm"
                        @click="resetBalanceFilters"
                      >
                        清空筛选
                      </button>
                    </div>
                  </td>
                </tr>
                <tr v-for="row in pageBalanceRows" :key="row.product">
                  <td class="sb-sticky-col"><strong>{{ row.product }}</strong></td>
                  <td>{{ row.colors.length }} 色 · {{ row.skuCount }} SKU</td>
                  <td>
                    <span class="sb-name-grades">
                      <span
                        v-for="grade in row.gradeList"
                        :key="grade.key"
                        class="sb-grade"
                        :class="`sb-grade--${gradeToneClass(grade.key)}`"
                      >
                        {{ grade.label }}
                      </span>
                    </span>
                  </td>
                  <td>{{ row.warehouses.join('、') || '—' }}</td>
                  <td :title="row.areas.join('、')">{{ compactAreas(row.areas) }}</td>
                  <td class="sb-num">{{ formatQty(row.stockKg) }}</td>
                  <td class="sb-num">{{ formatInt(row.inRolls) }}</td>
                  <td class="sb-num">{{ formatSlot(row.usedSlots) }}</td>
                  <td class="sb-num">{{ formatQty(row.transitKg) }}</td>
                  <td class="sb-num">{{ formatInt(row.trRolls) }}</td>
                  <td class="sb-num">{{ formatSlot(row.needSlots) }}</td>
                </tr>
              </tbody>
              <tfoot v-if="balanceRows.length">
                <tr>
                  <td colspan="5">
                    合计（{{ formatInt(balanceRows.length) }} 个品名 ·
                    {{ formatInt(balanceView.sourceCount) }} 个 SKU）
                  </td>
                  <td class="sb-num">{{ formatQty(balanceView.summary?.stockKg) }}</td>
                  <td class="sb-num">{{ formatInt(balanceView.summary?.inRolls) }}</td>
                  <td class="sb-num">{{ formatSlot(balanceView.summary?.usedSlots) }}</td>
                  <td class="sb-num">{{ formatQty(balanceView.summary?.transitKg) }}</td>
                  <td class="sb-num">{{ formatInt(balanceView.summary?.trRolls) }}</td>
                  <td class="sb-num">{{ formatSlot(balanceView.summary?.needSlots) }}</td>
                </tr>
              </tfoot>
            </table>
          </div>

          <!-- 回货 / 批号明细模式 -->
          <div
            v-else
            class="sb-table-wrap sb-table-wrap--flush sb-balance-table-wrap"
          >
            <table class="sb-table sb-balance-table sb-batch-table">
              <colgroup v-if="returnRecordsReal">
                <col style="width: 150px" />
                <col style="width: 116px" />
                <col style="width: 128px" />
                <col style="width: 150px" />
                <col style="width: 96px" />
                <col style="width: 96px" />
                <col style="width: 64px" />
                <col style="width: 92px" />
                <col style="width: 118px" />
                <col style="width: 90px" />
                <col style="width: 102px" />
                <col style="width: 78px" />
                <col style="width: 220px" />
              </colgroup>
              <colgroup v-else>
                <col style="width: 150px" />
                <col style="width: 116px" />
                <col style="width: 188px" />
                <col style="width: 70px" />
                <col style="width: 64px" />
                <col style="width: 108px" />
                <col style="width: 152px" />
                <col style="width: 94px" />
                <col style="width: 68px" />
                <col style="width: 132px" />
                <col style="width: 106px" />
                <col style="width: 104px" />
                <col style="width: 100px" />
                <col style="width: 90px" />
              </colgroup>
              <thead>
                <tr v-if="returnRecordsReal">
                  <th v-sticky-product-width class="sb-sticky-col">品名</th>
                  <th class="sb-sticky-col sb-sticky-col--second">颜色</th>
                  <th>生产卡号</th>
                  <th>缸号</th>
                  <th>回货日期</th>
                  <th>下单日期</th>
                  <th>时长</th>
                  <th class="sb-num">数量<small>(公斤)</small></th>
                  <th>染厂</th>
                  <th>供应商</th>
                  <th>跟单人</th>
                  <th class="sb-center">货期程度</th>
                  <th>备注</th>
                </tr>
                <tr v-else>
                  <th v-sticky-product-width class="sb-sticky-col">品名</th>
                  <th class="sb-sticky-col sb-sticky-col--second">颜色</th>
                  <th>批号</th>
                  <th class="sb-center">状态</th>
                  <th class="sb-center">分级</th>
                  <th>库存仓</th>
                  <th>库位 / 货架</th>
                  <th class="sb-num">数量<small>(公斤)</small></th>
                  <th class="sb-num">条数</th>
                  <th>首次入库时间</th>
                  <th>盘盈号</th>
                  <th>卷号</th>
                  <th>规格 / 包装</th>
                  <th>行备注</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!balanceRows.length">
                  <td :colspan="returnRecordsReal ? 13 : 14" class="sb-table-empty">
                    <div>{{ balanceEmptyText }}</div>
                    <div class="sb-table-empty__actions">
                      <button
                        v-if="hasBalanceFilter"
                        type="button"
                        class="sb-btn sb-btn--sm"
                        @click="resetBalanceFilters"
                      >
                        清空筛选
                      </button>
                      <button
                        v-else-if="!balanceHasWarehouseData"
                        type="button"
                        class="sb-btn sb-btn--sm"
                        @click="balance.warehouse = ''"
                      >
                        查看全部库存仓
                      </button>
                    </div>
                  </td>
                </tr>
                <template v-if="returnRecordsReal">
                  <tr
                    v-for="row in pageBalanceRows"
                    :key="`${row.recordKey || row.id}-${row.skuId}`"
                    class="is-clickable"
                    tabindex="0"
                    role="button"
                    :aria-label="`查看 ${row.product} 品名明细`"
                    :title="`${row.product} / ${row.color} · ${row.cardNo || row.tankNo || row.returnDate}`"
                    @click="openSpu(row.product)"
                    @keydown.enter.prevent="openSpu(row.product)"
                    @keydown.space.prevent="openSpu(row.product)"
                  >
                    <td class="sb-sticky-col">
                      <strong class="sb-product-name" :title="row.product">
                        {{ row.product }}
                      </strong>
                    </td>
                    <td class="sb-sticky-col sb-sticky-col--second">
                      <div class="sb-color-cell">
                        <span class="sb-product-color" :title="row.color">
                          {{ row.color }}
                        </span>
                      </div>
                    </td>
                    <td>
                      <div class="sb-batch-no">{{ row.cardNo || '—' }}</div>
                    </td>
                    <td>
                      <span class="sb-batch-tank" :title="row.tankNo">
                        {{ row.tankNo || '—' }}
                      </span>
                    </td>
                    <td>{{ row.returnDate || '—' }}</td>
                    <td>{{ row.orderDate || '—' }}</td>
                    <td>{{ durationText(row.durationDays) }}</td>
                    <td class="sb-num">{{ formatQty(row.qtyKg) }}</td>
                    <td>{{ row.factory || '—' }}</td>
                    <td>{{ row.supplier || '—' }}</td>
                    <td>{{ row.follower || '—' }}</td>
                    <td class="sb-center">{{ row.grade || '—' }}</td>
                    <td>
                      <span class="sb-batch-note" :title="row.note">
                        {{ row.note || '—' }}
                      </span>
                    </td>
                  </tr>
                </template>
                <template v-else>
                  <tr
                    v-for="row in pageBalanceRows"
                    :key="`${row.batchNo}-${row.skuId}`"
                    class="is-clickable"
                    tabindex="0"
                    role="button"
                    :aria-label="`查看 ${row.product} 品名明细`"
                    :title="`${row.product} / ${row.color} · ${row.batchNo}`"
                    @click="openSpu(row.product)"
                    @keydown.enter.prevent="openSpu(row.product)"
                    @keydown.space.prevent="openSpu(row.product)"
                  >
                    <td class="sb-sticky-col">
                      <strong class="sb-product-name" :title="row.product">
                        {{ row.product }}
                      </strong>
                    </td>
                    <td class="sb-sticky-col sb-sticky-col--second">
                      <div class="sb-color-cell">
                        <span class="sb-product-color" :title="row.color">
                          {{ row.color }}
                        </span>
                      </div>
                    </td>
                    <td>
                      <div class="sb-batch-no">{{ row.batchNo }}</div>
                    </td>
                    <td class="sb-center">
                      <span class="sb-pill" :class="batchStatusPillClass(row.status)">
                        {{ row.status }}
                      </span>
                    </td>
                    <td class="sb-center">
                      <span class="sb-grade" :class="`sb-grade--${gradeToneClass(row.modeKey)}`">
                        {{ row.modeLabel || '—' }}
                      </span>
                    </td>
                    <td>{{ row.warehouseName || '—' }}</td>
                    <td>
                      <span class="sb-batch-location">{{ row.areaCode }} · {{ row.slot }}</span>
                    </td>
                    <td class="sb-num">{{ formatQty(row.qtyKg) }}</td>
                    <td class="sb-num">{{ formatInt(row.rolls) }}</td>
                    <td>{{ formatFirstIn(row.firstIn) }}</td>
                    <td>{{ row.lotNo || '—' }}</td>
                    <td>{{ row.rollNo || '—' }}</td>
                    <td>{{ row.specPack || '—' }}</td>
                    <td>{{ row.memo || '—' }}</td>
                  </tr>
                </template>
              </tbody>
              <tfoot v-if="balanceRows.length">
                <tr v-if="returnRecordsReal">
                  <td colspan="7">合计（{{ formatInt(balanceRows.length) }} 条回货记录）</td>
                  <td class="sb-num">{{ formatQty(balanceView.summary?.qtyKg) }}</td>
                  <td colspan="5">回货表原始记录，不代表当前在库批次</td>
                </tr>
                <tr v-else>
                  <td colspan="7">合计（{{ formatInt(balanceRows.length) }} 个模拟批次）</td>
                  <td class="sb-num">{{ formatQty(balanceView.summary?.qtyKg) }}</td>
                  <td class="sb-num">{{ formatInt(balanceView.summary?.rolls) }}</td>
                  <td colspan="5">
                    在库 {{ formatInt(batchStatusCounts['在库']) }} · 锁定
                    {{ formatInt(batchStatusCounts['锁定']) }} · 残次
                    {{ formatInt(batchStatusCounts['残次']) }}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>

          <div class="sb-table-note sb-balance-footer">
            <span v-if="balance.mode === 'batch' && returnRecordsReal">
              回货记录来自回货表，不代表当前在库批次，不扣减库存或坑位；点击行查看品名明细。
            </span>
            <span v-else-if="balance.mode === 'batch'">
              批次与状态为模拟数据，不扣减库存或坑位；点击行查看品名明细。
            </span>
            <SlotBoardPager
              v-model:page="balancePage"
              :page-size="PAGE_SIZE"
              :total="balanceRows.length"
              class="sb-balance-pager"
            />
          </div>
        </section>
      </section>
    </div>

    <SlotBoardDrawer
      :open="drawerOpen"
      :title="drawerTitle"
      :subtitle="drawerSubtitle"
      @close="closeDrawer"
    >
      <SlotBoardAreaDrawer
        v-if="drawerType === 'area' || drawerType === 'subwarehouse'"
        :area="drawerType === 'area' ? activeArea : activeSubWarehouse"
        :scope="drawerType === 'subwarehouse' ? 'subwarehouse' : 'area'"
        @open-spu="openSpu"
        @open-area="openArea"
      />
      <SlotBoardCapacityDrawer
        v-else-if="drawerType === 'capacity'"
        :areas="areaStats"
        :scope-text="capacityScopeText"
        @open-area="openArea"
      />
    </SlotBoardDrawer>

    <SlotBoardSpuModal
      :open="spuModal.open"
      :product="spuModal.product"
      :color="spuModal.color"
      :rows="spuModalRows"
      :color-row="spuModalColorRow"
      :batches="spuModalBatches"
      :area-stats="areaStats"
      :total-capacity="totalCapacity"
      :rolls-per-slot="rollsPerSlot"
      :scope-label="scopeGradeLabel"
      :date-from="board.dateFrom"
      :date-to="board.dateTo"
      :data-date="meta?.dataDate || ''"
      :return-records-real="returnRecordsReal"
      :stock-rolls-real="stockRollsReal"
      :inbound-flow-real="inboundFlowReal"
      :outbound-flow-real="outboundFlowReal"
      :batch-detail="Boolean(capabilities.batchDetail)"
      @close="closeSpuModal"
      @select-color="selectSpuColor"
      @back-spu="backToSpu"
    />

    <SlotBoardModal
      :open="specVisible"
      title="口径说明"
      subtitle="数据来源 · 快照与流水 · 仓容公式 · 筛选范围 · 阈值与容量表"
      @close="closeSpec"
    >
      <SlotBoardSpec
        :meta="meta"
        :capabilities="capabilities"
        :area-plan="fullAreaPlan"
        :total-capacity="totalCapacity"
        :rolls-per-slot="rollsPerSlot"
        :roll-kg-rules="rollKgRules"
        :grade-tiers="gradeTiers"
      />
    </SlotBoardModal>
  </main>
</template>

<style scoped>
.slot-board-page {
  display: flex;
  flex-direction: column;
  height: 100vh;
  min-width: 960px;
  padding: 8px 14px 12px;
  overflow: hidden;
  color: var(--sb-text);
  background: var(--sb-page);
}

.sb-page-header {
  flex: 0 0 auto;
  min-width: 0;
}

.sb-page-header :deep(.page-navigation) {
  margin-bottom: 8px;
  border-bottom-color: var(--sb-line);
}

.sb-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 11px;
  min-height: 36px;
  margin-bottom: 9px;
}

.sb-head__left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.sb-title {
  margin: 0;
  color: var(--sb-text);
  font-size: 20px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: 0.2px;
  white-space: nowrap;
}

.sb-head__sep {
  width: 1px;
  height: 18px;
  background: var(--sb-line);
}

.sb-head__context {
  color: var(--sb-text-2);
  font-size: 12.5px;
  white-space: nowrap;
}

.sb-data-day {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 9px;
  border: 1px solid #b9c7cf;
  border-radius: 999px;
  background: #dce6ea;
  color: #41555f;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sb-data-day__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--sb-ok);
}

.sb-head__right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  margin-left: auto;
}

.sb-view-switch {
  display: inline-flex;
  height: 30px;
  padding: 2px;
  border: 1px solid var(--sb-line);
  border-radius: 5px;
  background: #dde5e9;
}

.sb-view-switch button {
  display: inline-flex;
  align-items: center;
  padding: 0 12px;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--sb-text-2);
  font-size: 12px;
  cursor: pointer;
}

.sb-view-switch button:hover {
  color: var(--sb-primary-dark);
}

.sb-view-switch button.is-active {
  background: #fff;
  color: var(--sb-primary-dark);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(38, 58, 68, 0.12);
}

.sb-btn__spinner {
  width: 12px;
  height: 12px;
  border: 2px solid rgba(255, 255, 255, 0.42);
  border-top-color: #fff;
  border-radius: 50%;
  animation: sb-spin 0.8s linear infinite;
}

.sb-content {
  flex: 1 1 auto;
  min-height: 0;
  padding: 0 2px 6px 0;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: #b6c2c9 #eef2f4;
}

.sb-empty--warehouse {
  min-height: 300px;
}

.sb-empty__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 2px;
}

.sb-filter-sticky {
  position: sticky;
  top: 0;
  z-index: 6;
  padding-bottom: 9px;
  background: var(--sb-page);
}

.sb-filter-bar {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-height: 46px;
  padding: 7px 12px;
  margin-bottom: 0;
  border: 1px solid var(--sb-line);
  border-radius: 6px;
  background: var(--sb-card);
}

.sb-filter-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  min-width: 0;
}

.sb-filter-row--grade {
  gap: 8px;
}

.sb-grade-cards {
  display: flex;
  flex: 1 1 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.sb-grade-card {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 29px;
  padding: 0 13px;
  border: 1px solid var(--sb-line-light);
  border-radius: 999px;
  background: var(--sb-card-strong);
  color: var(--sb-text-2);
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
}

.sb-grade-card:hover {
  border-color: var(--sb-primary);
  color: var(--sb-primary-dark);
}

.sb-grade-card:focus-visible {
  outline: 2px solid var(--sb-primary);
  outline-offset: 1px;
}

.sb-grade-card__label {
  color: var(--sb-text);
  font-weight: 600;
}

.sb-grade-card__meta {
  color: var(--sb-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}

.sb-grade-card.is-active {
  border-color: var(--sb-primary);
  background: var(--sb-primary);
  color: #fff;
}

.sb-grade-card.is-active .sb-grade-card__label,
.sb-grade-card.is-active .sb-grade-card__meta {
  color: #fff;
}

.sb-filter-caption {
  color: var(--sb-muted);
  font-size: 11.5px;
  white-space: nowrap;
}

.sb-filter-spacer {
  flex: 1 1 auto;
}

.sb-filter-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--sb-muted);
  font-size: 11.5px;
  white-space: nowrap;
}

.sb-warehouse-select {
  width: 120px;
}

.sb-name-select {
  width: 174px;
}

.sb-color-input {
  width: 146px;
}

.sb-mode-select {
  width: 128px;
}

.sb-area-select {
  width: 122px;
}

.sb-warn-select {
  width: 108px;
}

.sb-search {
  width: 286px;
}

.sb-search-wrap {
  position: relative;
  flex: 0 1 286px;
  min-width: 220px;
}

.sb-search-wrap .sb-search {
  width: 100%;
}

.sb-suggest {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 30;
  width: 400px;
  max-width: min(72vw, 520px);
  overflow: hidden;
  border: 1px solid var(--sb-line);
  border-radius: 6px;
  background: var(--sb-card-strong);
  box-shadow: 0 8px 22px rgba(35, 60, 80, 0.16);
}

.sb-suggest__item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  border-bottom: 1px solid var(--sb-line-soft);
  background: transparent;
  color: var(--sb-text);
  text-align: left;
  cursor: pointer;
}

.sb-suggest__item:last-child {
  border-bottom: 0;
}

.sb-suggest__item:hover {
  background: var(--sb-primary-soft);
}

.sb-suggest__main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.sb-suggest__name {
  overflow: hidden;
  font-size: 12px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-suggest__meta {
  overflow: hidden;
  color: var(--sb-muted);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-suggest__right {
  flex: 0 0 auto;
  color: var(--sb-muted);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sb-suggest__empty {
  padding: 9px 10px;
  color: var(--sb-muted);
  font-size: 11px;
}

.sb-date {
  width: 118px;
  padding: 0 6px;
  font-size: 11.5px;
}

.sb-date-sep {
  color: var(--sb-muted);
}

.sb-tip {
  margin-left: 2px;
  color: #78858d;
  font-size: 11px;
}

.sb-date-reset {
  font-size: 11px;
}

.sb-kpi-row {
  display: grid;
  grid-template-columns: repeat(2, max-content);
  justify-content: start;
  align-items: stretch;
  gap: 12px;
  margin-bottom: 12px;
}

.sb-kpi-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 12px 15px 14px;
}

.sb-kpi-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  min-height: 28px;
  margin-bottom: 8px;
}

.sb-kpi-head .sb-card-title {
  font-size: 16px;
  font-weight: 700;
  line-height: 1;
}

.sb-kpi-status {
  margin-left: auto;
}

.sb-kpi-range {
  margin-left: auto;
  color: var(--sb-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.sb-kpi-capacity {
  display: grid;
  grid-template-columns: 132px minmax(0, 1fr);
  align-items: center;
  gap: 14px;
  padding: 4px 0 9px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--sb-line-soft);
}

.sb-kpi-flow-hint {
  margin-top: auto;
  padding-top: 8px;
  color: var(--sb-muted);
  font-size: 10.5px;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
}

.sb-kpi-flow-hint b {
  font-weight: 600;
}

.sb-util-big strong {
  display: block;
  color: var(--sb-text);
  font-size: 30px;
  font-weight: 700;
  line-height: 1.05;
  letter-spacing: -0.6px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sb-util-big span {
  display: block;
  margin-top: 4px;
  color: var(--sb-muted);
  font-size: 11px;
}

.sb-cap-main {
  min-width: 0;
}

.sb-cap-top {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 3px 10px;
  margin-bottom: 7px;
  color: var(--sb-muted);
  font-size: 11.5px;
}

.sb-cap-top b {
  color: var(--sb-text);
  font-size: 17px;
  letter-spacing: -0.2px;
  font-variant-numeric: tabular-nums;
}

.sb-cap-bar {
  height: 9px;
}

.sb-cap-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 13px;
  margin-top: 7px;
  color: var(--sb-muted);
  font-size: 11px;
}

.sb-cap-legend span {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.sb-cap-legend b {
  color: var(--sb-text-2);
  font-variant-numeric: tabular-nums;
}

.sb-threshold {
  margin-left: auto;
  color: #78858d;
}

.sb-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border: 1px solid #c7d1d7;
  border-radius: 2px;
  background: var(--sb-empty);
}

.sb-dot--used {
  border-color: var(--sb-primary);
  background: var(--sb-primary);
}

.sb-dot--need {
  border-color: var(--sb-expected);
  background: var(--sb-expected);
}

.sb-snapshot-grid,
.sb-flow-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  align-items: center;
  flex: 1;
  padding-top: 3px;
}

.sb-snapshot-item,
.sb-flow-item {
  min-width: 0;
  padding: 0 12px;
  border-left: 1px solid var(--sb-line-soft);
}

.sb-snapshot-item:first-child,
.sb-flow-item:first-child {
  padding-left: 2px;
  border-left: 0;
}

.sb-snapshot-item:last-child,
.sb-flow-item:last-child {
  padding-right: 0;
}

.sb-snapshot-label,
.sb-flow-label {
  color: var(--sb-muted);
  font-size: 11.5px;
  white-space: nowrap;
}

.sb-snapshot-value,
.sb-flow-value {
  margin-top: 5px;
  overflow: hidden;
  color: var(--sb-text);
  font-size: clamp(15px, 1.2vw, 20px);
  font-weight: 700;
  line-height: 1.15;
  letter-spacing: -0.35px;
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-flow-value {
  margin-top: 6px;
  line-height: 1.1;
}

.sb-snapshot-value small,
.sb-flow-value small {
  margin-left: 3px;
  color: var(--sb-muted);
  font-size: 10.5px;
  font-weight: 500;
  letter-spacing: 0;
}

.sb-snapshot-sub {
  margin-top: 4px;
  overflow: hidden;
  color: var(--sb-text-2);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-flow-sub {
  margin-top: 5px;
  overflow: hidden;
  color: var(--sb-muted);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-snapshot-item--total .sb-snapshot-value {
  color: var(--sb-primary-dark);
}

.sb-warehouse-shell {
  margin-bottom: 10px;
  overflow: hidden;
  border: 2px solid #879ba6;
  border-radius: 7px;
  background: var(--sb-card);
  box-shadow: 0 1px 2px rgba(47, 59, 67, 0.05);
}

.sb-warehouse-shell__head {
  border-bottom: 1px solid #a9b8c1;
  background: linear-gradient(180deg, #e3ecf0 0%, #d5e1e8 100%);
}

.sb-warehouse-shell__bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px 9px;
  min-height: 33px;
  padding: 7px 12px 6px;
}

.sb-warehouse-shell__bar .sb-card-title {
  color: #243943;
  font-size: 15px;
  font-weight: 700;
  line-height: 1;
  white-space: nowrap;
}

.sb-warehouse-shell__scope {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border: 1px solid #b4c3cc;
  border-radius: 3px;
  background: rgba(252, 253, 253, 0.62);
  color: var(--sb-text-2);
  font-size: 11px;
  line-height: 1;
  white-space: nowrap;
}

.sb-warehouse-shell__body {
  background: #f1f5f7;
}

.sb-area-actions {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  margin-left: auto;
  white-space: nowrap;
}

.sb-area-actions .sb-link-btn {
  white-space: nowrap;
}

.sb-capacity-strip {
  display: grid;
  grid-template-columns: fit-content(60%) minmax(160px, 1fr);
  align-items: center;
  gap: 8px 20px;
  padding: 8px 12px 10px;
  margin: 0;
  border-top: 1px solid rgba(170, 182, 190, 0.65);
  background: transparent;
}

.sb-capacity-strip__info {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.sb-capacity-strip__rates {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 18px;
}

.sb-capacity-strip__metric {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  white-space: nowrap;
}

.sb-capacity-strip__label {
  color: var(--sb-muted);
  font-size: 12px;
  line-height: 1.2;
  white-space: nowrap;
}

.sb-capacity-strip__value {
  color: var(--sb-text);
  font-size: clamp(24px, 2vw, 30px);
  font-weight: 700;
  line-height: 1;
  letter-spacing: -0.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sb-capacity-strip__value--neg {
  color: var(--sb-over) !important;
}

.sb-capacity-strip__status {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
}

.sb-capacity-strip__status--ok {
  color: var(--sb-ok);
}

.sb-capacity-strip__status--tight {
  color: var(--sb-warn);
}

.sb-capacity-strip__status--over {
  color: var(--sb-over);
}

.sb-capacity-strip__details {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 16px;
  color: var(--sb-muted);
  font-size: 12px;
  line-height: 1.35;
  font-variant-numeric: tabular-nums;
}

.sb-capacity-strip__detail {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}

.sb-capacity-strip__detail b {
  color: var(--sb-text);
  font-weight: 600;
}

.sb-capacity-strip__detail.sb-neg,
.sb-capacity-strip__detail.sb-neg b {
  color: var(--sb-over);
}

.sb-capacity-strip__bar-wrap {
  min-width: 0;
}

.sb-capacity-strip__bar {
  height: 12px;
  overflow: hidden;
  border: 1px solid #c8d2d8;
  border-radius: 6px;
  background: var(--sb-empty);
}

.sb-warehouse-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
  align-items: stretch;
  gap: 10px;
  padding: 10px;
  margin-bottom: 0;
}

.sb-warehouse-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
  border: 2px solid #93a5af;
  border-top: 3px solid var(--sb-wh-accent, var(--sb-primary));
  border-radius: 6px;
  background: var(--sb-card);
  box-shadow: 0 1px 2px rgba(47, 59, 67, 0.06);
}

.sb-warehouse-card--ok {
  --sb-wh-accent: var(--sb-ok);
}

.sb-warehouse-card--tight {
  --sb-wh-accent: var(--sb-warn);
}

.sb-warehouse-card--over {
  --sb-wh-accent: var(--sb-over);
}

.sb-warehouse-head {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 50px;
  padding: 7px 10px 7px 9px;
  border: 0;
  border-bottom: 1px solid #aab6be;
  border-radius: 0;
  background: linear-gradient(180deg, #dde6ea 0%, #d3dfe5 100%);
  color: var(--sb-text);
  text-align: left;
  cursor: pointer;
}

.sb-warehouse-head:hover {
  background: linear-gradient(180deg, #d5e1e7 0%, #c9d7de 100%);
}

.sb-warehouse-head:focus-visible {
  outline: 2px solid var(--sb-primary);
  outline-offset: -2px;
}

.sb-warehouse-icon {
  flex: none;
  width: 17px;
  height: 17px;
  color: var(--sb-primary-dark);
}

.sb-warehouse-heading {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.sb-warehouse-heading strong {
  overflow: hidden;
  color: #243943;
  font-size: 18px;
  font-weight: 700;
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-warehouse-heading small {
  overflow: hidden;
  color: var(--sb-muted);
  font-size: 12px;
  line-height: 1.25;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-warehouse-metrics {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 6px;
  line-height: 1.2;
  white-space: nowrap;
}

.sb-warehouse-metrics__sep {
  color: #9aa8b0;
  font-size: 12px;
}

.sb-warehouse-util {
  color: var(--sb-muted);
  font-size: 12px;
}

.sb-warehouse-util b {
  margin-left: 2px;
  color: var(--sb-text);
  font-size: 17px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.sb-warehouse-status {
  font-size: 12.5px;
  font-weight: 600;
}

.sb-warehouse-status--ok {
  color: var(--sb-ok);
}

.sb-warehouse-status--tight {
  color: var(--sb-warn);
}

.sb-warehouse-status--over {
  color: var(--sb-over);
}

.sb-warehouse-remaining {
  color: var(--sb-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.sb-warehouse-remaining b {
  margin-left: 2px;
  color: var(--sb-text);
  font-size: 17px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.sb-warehouse-remaining--neg,
.sb-warehouse-remaining--neg b {
  color: var(--sb-over);
}

.sb-warehouse-remaining--neg {
  font-weight: 600;
}

.sb-warehouse-body {
  flex: 1 1 auto;
  min-width: 0;
  background: var(--sb-card);
}

.sb-area-table-wrap {
  overflow-x: auto;
  scrollbar-width: thin;
  scrollbar-color: #b6c2c9 #eef2f4;
}

.sb-area-table-wrap::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

.sb-area-table-wrap::-webkit-scrollbar-thumb {
  border: 2px solid #eef2f4;
  border-radius: 999px;
  background: #b6c2c9;
}

.sb-area-table {
  width: 100%;
  min-width: 0;
  table-layout: fixed;
  font-size: 13px;
}

.sb-area-table th {
  position: static;
  height: 32px;
  padding: 0 4px;
  border-bottom: 1px solid #bdcad1;
  background: var(--sb-head-2);
  color: #405460;
  font-size: 12px;
  font-weight: 600;
}

.sb-area-table th + th {
  border-left: 1px solid #b6c2c9;
}

.sb-area-table td {
  height: 32px;
  padding: 0 4px;
  border-bottom: 1px solid #e4e9ec;
  white-space: nowrap;
}

.sb-area-table td + td {
  border-left: 1px solid rgba(47, 59, 67, 0.2);
}

.sb-area-table tbody tr.sb-area-row td {
  background: transparent;
}

.sb-area-table tbody tr.sb-area-row:nth-child(even) td,
.sb-area-table tbody tr.sb-area-row:hover td {
  background: transparent;
}

.sb-area-table tbody tr.sb-area-row {
  --sb-row-tint: rgba(47, 59, 67, 0);
  --sb-fill-used: #c9dfd2;
  --sb-fill-need: #e3efe7;
  background-image:
    linear-gradient(var(--sb-row-tint), var(--sb-row-tint)),
    linear-gradient(
      to right,
      var(--sb-fill-used) 0,
      var(--sb-fill-used) var(--sb-fill-used-end),
      var(--sb-fill-need) var(--sb-fill-used-end),
      var(--sb-fill-need) var(--sb-fill-total-end),
      transparent var(--sb-fill-total-end)
    );
}

.sb-area-table tbody tr.sb-area-row--tight {
  --sb-fill-used: #ecd4b2;
  --sb-fill-need: #f5e7d0;
}

.sb-area-table tbody tr.sb-area-row--over {
  --sb-fill-used: #ecc4c1;
  --sb-fill-need: #f6dedc;
}

.sb-area-table tbody tr.sb-area-row:hover {
  --sb-row-tint: rgba(47, 59, 67, 0.035);
}

.sb-area-table tbody tr:hover .sb-area-code {
  color: #0a2f44;
}

.sb-area-code {
  color: #103a52;
  font-size: 17px;
  font-weight: 900;
  letter-spacing: 0.5px;
  -webkit-text-stroke: 0.4px currentColor;
}

.sb-area-usage {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
}

.sb-area-usage__text {
  color: var(--sb-text);
  font-size: 13px;
  font-weight: 700;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.sb-area-usage__text--tight {
  color: var(--sb-warn);
}

.sb-area-usage__text--over {
  color: var(--sb-over);
}

.sb-area-remaining-rate {
  color: var(--sb-text-2);
  font-size: 13px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.sb-area-remaining-rate--tight {
  color: var(--sb-warn);
}

.sb-area-remaining-rate--over {
  color: var(--sb-over);
}

.sb-area-remaining {
  color: var(--sb-text-2);
  font-weight: 500;
}

.sb-area-remaining.sb-neg {
  font-weight: 600;
}

.sb-area-table .sb-area-capacity {
  color: var(--sb-muted);
  font-weight: 400;
}

.sb-area-status {
  font-size: 13px;
  font-weight: 700;
  line-height: 1.2;
}

.sb-area-status--ok {
  color: var(--sb-ok);
}

.sb-area-status--tight {
  color: var(--sb-warn);
}

.sb-area-status--over {
  color: var(--sb-over);
}

.sb-detail-card,
.sb-balance-card {
  padding: 0;
}

.sb-detail-toolbar,
.sb-balance-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  min-height: 45px;
  padding: 6px 11px;
  border-bottom: 1px solid var(--sb-line);
  background: #f3f6f7;
}

.sb-detail-toolbar .sb-card-title,
.sb-balance-toolbar .sb-card-title {
  font-size: 14px;
}

.sb-count-group {
  color: var(--sb-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sb-count-group b {
  color: var(--sb-text-2);
  font-weight: 600;
}

.sb-detail-filters {
  display: flex;
  flex: 1 1 auto;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  margin-left: auto;
}

.sb-table-wrap--flush {
  border-top: 0;
  border-right: 0;
  border-bottom: 0;
  border-left: 0;
  border-radius: 0;
}

.sb-detail-table-wrap {
  max-height: 430px;
  min-height: 220px;
}

.sb-balance-table-wrap {
  flex: 1 1 auto;
  min-height: 320px;
  max-height: calc(100vh - 310px);
}

.sb-balance-card {
  display: flex;
  flex-direction: column;
  min-height: calc(100vh - 228px);
}

.sb-detail-table,
.sb-balance-table {
  width: 100%;
}

.sb-detail-table {
  min-width: 1160px;
}

.sb-balance-table {
  min-width: 1080px;
}

.sb-batch-table {
  min-width: 1540px;
}

.sb-detail-table thead th,
.sb-balance-table thead th {
  height: 34px;
  padding: 0 8px;
  border-bottom: 1px solid var(--sb-line);
  background: var(--sb-head);
  color: #304754;
  font-size: 11px;
  font-weight: 600;
}

.sb-detail-table thead th + th,
.sb-balance-table thead th + th {
  border-left: 1px solid #b6c2c9;
}

.sb-detail-table thead th small,
.sb-balance-table thead th small {
  display: inline;
  margin-top: 0;
  margin-left: 1px;
  color: #74828a;
  font-size: 9.5px;
  font-weight: 400;
  line-height: 1.05;
}

.sb-detail-table td,
.sb-balance-table td {
  height: 31px;
  padding: 0 7px;
  white-space: nowrap;
}

.sb-col-left {
  text-align: center !important;
}

.sb-color-cell {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-width: 0;
  overflow: hidden;
}

.sb-product-name {
  display: block;
  max-width: 134px;
  margin: 0 auto;
  overflow: hidden;
  color: #2e3f49;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-product-color {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 88px;
  padding: 1px 5px;
  overflow: hidden;
  border-radius: 3px;
  background: #e9eef1;
  color: var(--sb-text-2);
  font-size: 10px;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-color-cell .sb-badge {
  flex: 0 0 auto;
}

.sb-area-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 34px;
  height: 19px;
  padding: 0 5px;
  border: 1px solid #c5d2d9;
  border-radius: 3px;
  background: #edf3f6;
  color: #405e70;
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
}

.sb-area-chip:hover {
  border-color: var(--sb-primary);
  background: var(--sb-primary-soft);
  color: var(--sb-primary-dark);
}

.sb-area-chip--static {
  cursor: default;
}

.sb-area-chip--static:hover {
  border-color: #c5d2d9;
  background: #edf3f6;
  color: #405e70;
}

.sb-table-empty {
  height: 160px;
  color: var(--sb-muted);
  font-size: 12px;
  text-align: center;
  white-space: normal;
}

.sb-table-empty__actions {
  display: flex;
  justify-content: center;
  gap: 6px;
  margin-top: 9px;
}

.sb-card-pager {
  border-top: 1px solid var(--sb-line);
}

.sb-table-note {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 3px 14px;
  min-height: 27px;
  padding: 5px 11px;
  border-top: 1px solid var(--sb-line-soft);
  background: #f3f6f7;
  color: var(--sb-muted);
  font-size: 10.5px;
  line-height: 1.5;
}

.sb-table-note b {
  color: var(--sb-text);
  font-weight: 600;
}

.sb-table-note b.sb-pos {
  color: var(--sb-ok);
}

.sb-table-note b.sb-neg {
  color: var(--sb-over);
}

.sb-name-grades {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 3px;
}

.sb-batch-no {
  color: #2e4654;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10px;
  white-space: nowrap;
}

.sb-batch-location {
  color: #405e70;
  font-size: 10.5px;
  white-space: nowrap;
}

.sb-batch-tank,
.sb-batch-note {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-batch-tank {
  max-width: 150px;
  color: #405e70;
  font-size: 10.5px;
}

.sb-batch-note {
  max-width: 220px;
  color: var(--sb-text-2);
  font-size: 11px;
}

@media (max-width: 1480px) {
  .sb-threshold,
  .sb-tip {
    display: none;
  }

  .sb-search {
    width: 190px;
  }
}

@media (max-width: 1120px) {
  .slot-board-page {
    min-width: 720px;
  }

  .sb-kpi-row {
    grid-template-columns: max-content;
  }

  .sb-kpi-card:first-child {
    grid-column: auto;
  }

  .sb-kpi-card {
    justify-self: start;
  }
}

/* —— 新版样式示意对应样式：表头化 KPI / 分级卡片 / 整行填充 / 列切换 —— */
.sb-date {
  width: 128px;
}

.sb-help {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  flex: none;
  border: 1px solid var(--sb-line);
  border-radius: 50%;
  color: var(--sb-muted);
  font-size: 10px;
  line-height: 1;
  cursor: help;
  user-select: none;
}

.sb-kpi-table {
  width: auto;
  align-self: flex-start;
  border-collapse: collapse;
  table-layout: auto;
}

.sb-kpi-table th,
.sb-kpi-table td {
  text-align: left;
}

.sb-kpi-table thead th {
  padding: 0 16px 7px;
  border-bottom: 1px solid var(--sb-line);
  color: var(--sb-text-2);
  font-size: 16px;
  font-weight: 600;
  line-height: 1.3;
  white-space: nowrap;
}

.sb-kpi-table thead th:first-child {
  padding-left: 0;
}

.sb-kpi-table thead th + th,
.sb-kpi-table tbody td {
  border-left: 1px solid var(--sb-line-light);
}

.sb-kpi-table thead th small {
  margin-left: 4px;
  color: var(--sb-muted);
  font-size: 1em;
  font-weight: 500;
}

.sb-kpi-table th.sb-kpi-table__rowhead {
  padding: 0 18px 7px 0;
  color: var(--sb-muted);
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  white-space: nowrap;
}

.sb-kpi-table tbody th.sb-kpi-table__rowhead {
  padding: 9px 18px 9px 0;
  border-bottom: 1px solid var(--sb-line-soft);
  color: var(--sb-text-2);
}

.sb-kpi-table tbody td {
  padding: 9px 16px;
  border-bottom: 1px solid var(--sb-line-soft);
  color: var(--sb-text);
  font-size: clamp(24px, 2.1vw, 30px);
  font-weight: 700;
  line-height: 1.1;
  letter-spacing: -0.4px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.sb-kpi-table tbody tr:last-child td,
.sb-kpi-table tbody tr:last-child th {
  border-bottom: 0;
}

.sb-kpi-table tr.is-total th,
.sb-kpi-table tr.is-total td {
  padding-top: 11px;
  border-top: 1px solid var(--sb-line);
  border-bottom: 0;
  color: var(--sb-primary-dark);
}

.sb-kpi-table tr.is-total th.sb-kpi-table__rowhead {
  color: #2e4654;
  font-weight: 600;
}

.sb-col-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--sb-muted);
  font-size: 11.5px;
  white-space: nowrap;
}

.sb-seg {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--sb-line);
  border-radius: 3px;
  background: #eef2f4;
}

.sb-seg button {
  height: 22px;
  padding: 0 10px;
  border: 0;
  border-radius: 2px;
  background: none;
  color: var(--sb-muted);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.sb-seg button:hover {
  color: var(--sb-primary);
}

.sb-seg button.is-active {
  background: #fff;
  color: var(--sb-text);
  font-weight: 600;
  box-shadow: 0 1px 0 rgba(47, 59, 67, 0.08);
}

.sb-detail-subline {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  margin-top: 1px;
  min-width: 0;
}

.sb-detail-color {
  overflow: hidden;
  color: var(--sb-muted);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-detail-table--compact .sb-product-name {
  max-width: 200px;
}

.sb-product-color {
  max-width: 120px;
  padding: 0;
  border-radius: 0;
  background: transparent;
  color: var(--sb-muted);
  font-size: 12px;
  font-weight: 400;
}

.sb-detail-pager,
.sb-balance-pager {
  margin-left: auto;
}

.sb-balance-toolbar .sb-balance-count {
  margin-left: auto;
  color: var(--sb-muted);
  font-size: 11.5px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.sb-balance-toolbar .sb-search {
  width: 220px;
}

.sb-balance-toolbar .sb-filter-field {
  gap: 6px;
  color: var(--sb-muted);
  font-size: 11.5px;
}

.sb-balance-card {
  min-height: calc(100vh - 176px);
}

</style>
