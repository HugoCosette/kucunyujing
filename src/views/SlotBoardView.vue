<script setup>
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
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
import SlotBoardSkuDrawer from '@/components/slot-board/SlotBoardSkuDrawer.vue'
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
  summary,
  areaStats,
  areaStatByCode,
  detailRows,
  redWarningRows,
  detailSummary,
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
const balancePage = ref(1)
const specVisible = ref(false)
const showSuggest = ref(false)
const drawerType = ref('')
const drawerKey = ref('')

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
const previewBadgeText = computed(() =>
  stockRollsReal.value || outboundFlowReal.value ? '含模拟数据' : '模拟预览',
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
  parts.push('流入为预览模拟，库位分配、货架和批次仍为模拟')
  return parts.join('；')
})

function signedTone(value) {
  const number = Number(value) || 0
  if (number > 0) return 'pos'
  if (number < 0) return 'neg'
  return ''
}

// 库存总览：与原型一致，3 组 × 4 指标（总览 / 在仓 / 在途）。
const overviewGroups = computed(() => {
  const s = summary.value
  const capacity = Number(totalCapacity.value) || 0
  const remainingTotal = capacity - s.totalSlots
  const remainingStock = capacity - s.usedSlots
  return [
    [
      { label: '总库存', value: formatInt(s.totalStockKg), unit: '公斤', key: true },
      { label: '总条数', value: formatInt(s.totalRolls), unit: '条' },
      { label: '总坑位', value: formatSlot(s.totalSlots), unit: '个' },
      {
        label: '剩余坑位',
        value: formatSlot(remainingTotal),
        unit: '个',
        tone: remainingTotal < 0 ? 'neg' : '',
        sub: '总占后',
        title: `全仓容量 ${formatInt(capacity)} 坑 − 总占 ${formatSlot(s.totalSlots)}`,
      },
    ],
    [
      { label: '在仓库存', value: formatInt(s.stockKg), unit: '公斤' },
      {
        label: '在仓条数',
        value: formatInt(s.inRolls),
        unit: '条',
        sub: stockRollsReal.value ? '实际' : '估算',
        title: stockRollsReal.value ? '来自库存结存表的库存条数' : '按公斤估算',
      },
      { label: '已占坑位', value: formatSlot(s.usedSlots), unit: '个' },
      {
        label: '剩余坑位',
        value: formatSlot(remainingStock),
        unit: '个',
        tone: remainingStock < 0 ? 'neg' : '',
        sub: '在仓已占后',
        title: `全仓容量 ${formatInt(capacity)} 坑 − 已占 ${formatSlot(s.usedSlots)}`,
      },
    ],
    [
      { label: '在途库存', value: formatInt(s.transitKg), unit: '公斤' },
      {
        label: '在途条数',
        value: formatInt(s.trRolls),
        unit: '条',
        sub: '估算',
        title: '在途条数按每条公斤数估算；在途公斤来自现有系统',
      },
      { label: '预计占坑', value: formatSlot(s.needSlots), unit: '个' },
      {
        label: '剩余坑位（预计后）',
        value: formatSlot(remainingTotal),
        unit: '个',
        tone: remainingTotal < 0 ? 'neg' : '',
        sub: '在途入库后',
        title: `全仓容量 ${formatInt(capacity)} 坑 − 已占 − 预计占`,
      },
    ],
  ]
})

// 库存变动：与原型一致，3 组 × 3 指标（变动 / 流入 / 流出）。
const flowGroups = computed(() => {
  const s = summary.value
  return [
    [
      {
        label: '库存变动',
        value: formatSignedQty(s.netKg),
        unit: '公斤',
        key: true,
        tone: signedTone(s.netKg),
        sub: '流入 − 流出',
      },
      {
        label: '条数变动',
        value: formatSignedInt(s.deltaRolls),
        unit: '条',
        tone: signedTone(s.deltaRolls),
      },
      {
        label: '坑位变动',
        value: formatSignedSlot(s.deltaSlots),
        unit: '个',
        tone: signedTone(s.deltaSlots),
      },
    ],
    [
      { label: '流入库存', value: formatInt(s.inflowKg), unit: '公斤', sub: '模拟入库' },
      { label: '流入条数', value: formatInt(s.inflowRolls), unit: '条' },
      { label: '流入坑位', value: formatSlot(s.inflowSlots), unit: '个' },
    ],
    [
      {
        label: '流出库存',
        value: formatInt(s.outflowKg),
        unit: '公斤',
        sub: outboundFlowReal.value ? '实际出库' : '模拟出库',
        title: outboundFlowReal.value
          ? '来自销售明细湖：销售单、销售出库、加工出库'
          : '销售明细湖未覆盖所选截止日，当前退回模拟出库',
      },
      { label: '流出条数', value: formatInt(s.outflowRolls), unit: '条' },
      { label: '流出坑位', value: formatSlot(s.outflowSlots), unit: '个' },
    ],
  ]
})

// 红色预警 SKU 搜索联想：只按品名 / 颜色匹配当前分级范围内的红色预警行。
const suggestHits = computed(() => {
  const query = String(board.value.search ?? '').trim().toLowerCase()
  if (!query) return []
  return redWarningRows.value
    .filter((row) =>
      `${row.product ?? ''} ${row.color ?? ''}`.toLowerCase().includes(query),
    )
    .slice(0, 8)
})
const suggestOpen = computed(
  () => showSuggest.value && Boolean(String(board.value.search ?? '').trim()),
)

const utilizationLabel = computed(() =>
  board.value.grade === 'ALL'
    ? '全仓利用率'
    : `${scopeGradeLabel.value} 占全仓容量`,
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

function areaUtilWidth(area) {
  const capacity = Number(area.capacitySlots) || 0
  if (!(capacity > 0)) return '0%'
  const utilization = Math.min(
    1,
    Math.max(0, (Number(area.totalSlots) || 0) / capacity),
  )
  return `${(utilization * 100).toFixed(2)}%`
}

const areaSummary = computed(() => {
  const total = areaStats.value.length
  const tight = areaStats.value.filter((area) => area.status?.key === 'tight').length
  const over = areaStats.value.filter((area) => area.status?.key === 'over').length
  return { total, tight, over }
})

const areaListRows = computed(() => {
  const groups = []
  for (const area of areaStats.value) {
    const label = area.floorName || area.subWarehouseName || '其他'
    let group = groups[groups.length - 1]
    if (!group || group.label !== label) {
      group = { label, areas: [] }
      groups.push(group)
    }
    group.areas.push(area)
  }
  const rows = []
  for (const group of groups) {
    group.areas.forEach((area, index) => {
      rows.push({
        area,
        groupLabel: index === 0 ? group.label : '',
        groupSpan: index === 0 ? group.areas.length : 0,
      })
    })
  }
  return rows
})

const capacityScopeText = computed(
  () => `分级 ${scopeGradeLabel.value} · ${currentBoardWarehouseLabel.value}`,
)

const pageDetailRows = computed(() => {
  const start = (detailPage.value - 1) * PAGE_SIZE
  return detailRows.value.slice(start, start + PAGE_SIZE)
})

const hasDetailFilter = computed(() =>
  Boolean(board.value.search || board.value.area),
)

const detailEmptyText = computed(() => {
  if (hasDetailFilter.value) return '没有符合当前搜索或库位条件的红色预警 SKU'
  if (!scopeRows.value.length) return `当前分级「${scopeGradeLabel.value}」下没有可见 SKU`
  if (!redWarningRows.value.length) {
    return `当前分级「${scopeGradeLabel.value}」下没有主面板红色预警（紧急补货）SKU`
  }
  return '当前没有可展示的红色预警 SKU'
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
    options.push({ value: 'batch', label: '批号明细（模拟）' })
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
    return `${formatInt(current.sourceCount)} SKU · ${formatInt(current.summary?.count ?? 0)} 批`
  }
  return `共 ${formatInt(current.totalCount)} 条 · 显示 ${formatInt(current.sourceCount)} 行`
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

const activeSkuBase = computed(() =>
  drawerType.value === 'sku'
    ? dataset.value?.rowsBySku?.get(String(drawerKey.value ?? '')) ?? null
    : null,
)

const activeSkuRow = computed(() =>
  drawerType.value === 'sku' ? store.resolveSku(drawerKey.value) : null,
)

const activeSkuAreaStat = computed(() =>
  activeSkuBase.value
    ? areaStatByCode.value.get(activeSkuBase.value.areaCode) ?? null
    : null,
)

const activeSkuBatches = computed(() =>
  drawerType.value === 'sku' ? store.batchesOf(drawerKey.value) : [],
)

const drawerOpen = computed(() => Boolean(drawerType.value))

const drawerTitle = computed(() => {
  if (drawerType.value === 'area') {
    return activeArea.value ? `区域 ${activeArea.value.areaCode}` : '区域占用明细'
  }
  if (drawerType.value === 'capacity') return '区域容量明细'
  if (drawerType.value === 'sku') return activeSkuBase.value?.product || 'SKU 详情'
  return ''
})

const drawerSubtitle = computed(() => {
  if (drawerType.value === 'area' && activeArea.value) {
    return `${activeArea.value.warehouseName || '库存仓'} · ${activeArea.value.floorName || activeArea.value.subWarehouseName || '区域'}`
  }
  if (drawerType.value === 'capacity') {
    return `${currentBoardWarehouseLabel.value} · ${activeAreaPlan.value.length} 个区域 · 总容量 ${formatInt(totalCapacity.value)} 坑位`
  }
  if (drawerType.value === 'sku' && activeSkuBase.value) {
    return activeSkuBase.value.color || activeSkuBase.value.skuId || ''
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
  if (!row?.skuId) return
  showSuggest.value = false
  openSku(row.skuId)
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

function openCapacity() {
  drawerType.value = 'capacity'
  drawerKey.value = ''
}

function toggleAreaCollapsed() {
  areaCollapsed.value = !areaCollapsed.value
}

function openSku(skuId) {
  if (!skuId) return
  drawerType.value = 'sku'
  drawerKey.value = String(skuId)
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
            <span class="sb-filter-caption">分级</span>
            <div class="sb-mode-tabs" role="group" aria-label="SPU 分级筛选">
              <button
                v-for="tab in gradeTabs"
                :key="tab.key"
                type="button"
                class="sb-mode-tab"
                :class="{ 'is-active': board.grade === tab.key }"
                :aria-pressed="board.grade === tab.key"
                @click="selectGrade(tab.key)"
              >
                {{ tab.label }}
                <span class="sb-mode-tab__meta">
                  {{ formatInt(tab.count) }} 行 · {{ formatPercent(tab.share) }}
                </span>
              </button>
            </div>

            <span class="sb-filter-spacer" />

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
              <span class="sb-tip">仅影响流入 / 流出</span>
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
            <div class="sb-card sb-kpi-card sb-kpi-card--overview">
              <div class="sb-kpi-head">
                <h2 class="sb-card-title">
                  {{ board.grade === 'ALL' ? '库存总览' : `${scopeGradeLabel} 库存总览` }}
                </h2>
                <span class="sb-card-sub">
                  总占 = 在仓已占 + 在途预计占 · 按模拟估算 {{ rollsPerSlot }} 条 / 坑折算
                </span>
                <span
                  class="sb-pill sb-kpi-status"
                  :class="`sb-pill--${statusClass(summary.status)}`"
                >
                  {{ board.grade === 'ALL' ? '总体' : '当前范围' }}{{ statusLabel(summary.status) }}
                </span>
              </div>
              <div class="sb-kpi-capacity">
                <div class="sb-util-big">
                  <strong>{{ formatPercent(summary.utilization) }}</strong>
                  <span>{{ utilizationLabel }}</span>
                </div>
                <div class="sb-cap-main">
                  <div class="sb-cap-top">
                    <span>
                      <b>{{ formatSlot(summary.totalSlots) }}</b>
                      <span class="sb-muted"> / {{ formatInt(totalCapacity) }} 坑位</span>
                    </span>
                    <span :class="{ 'sb-neg': summary.remaining < 0 }">
                      {{ summary.remaining >= 0 ? '剩余' : '超出' }}
                      <b>{{ formatSlot(Math.abs(summary.remaining)) }}</b> 坑位
                    </span>
                  </div>
                  <div
                    class="sb-bar sb-cap-bar"
                    :class="`sb-bar--${statusClass(summary.status)}`"
                    role="img"
                    :aria-label="`已占 ${formatSlot(summary.usedSlots)} 坑，预计 ${formatSlot(summary.needSlots)} 坑`"
                  >
                    <span class="sb-bar__used" :style="{ width: summaryBar.used }" />
                    <span class="sb-bar__need" :style="{ width: summaryBar.need }" />
                  </div>
                  <div
                    class="sb-cap-legend"
                    title="折合坑位：条数 ÷ 每坑位条数，保留小数参与汇总"
                  >
                    <span>
                      <i class="sb-dot sb-dot--used" />
                      在仓已占 <b>{{ formatSlot(summary.usedSlots) }}</b>
                    </span>
                    <span>
                      <i class="sb-dot sb-dot--need" />
                      在途预计 <b>{{ formatSlot(summary.needSlots) }}</b>
                    </span>
                    <span class="sb-threshold">{{ thresholdText }}</span>
                  </div>
                </div>
              </div>
              <div class="sb-kpi-tiles">
                <div
                  v-for="(group, groupIndex) in overviewGroups"
                  :key="`overview-${groupIndex}`"
                  class="sb-kpi-group sb-kpi-group--four"
                >
                  <div
                    v-for="tile in group"
                    :key="tile.label"
                    class="sb-kpi-tile"
                    :class="[
                      tile.key ? 'sb-kpi-tile--key' : '',
                      tile.tone ? `sb-kpi-tile--${tile.tone}` : '',
                    ]"
                    :title="tile.title || tile.label"
                  >
                    <div class="sb-kpi-tile__label">{{ tile.label }}</div>
                    <div class="sb-kpi-tile__value">
                      {{ tile.value }}<small>{{ tile.unit }}</small>
                    </div>
                    <div v-if="tile.sub" class="sb-kpi-tile__sub">{{ tile.sub }}</div>
                  </div>
                </div>
              </div>
            </div>

            <div class="sb-card sb-kpi-card sb-kpi-card--flow">
              <div class="sb-kpi-head">
                <h2 class="sb-card-title">库存变动</h2>
                <span class="sb-kpi-range">
                  {{ formatDateRange(board.dateFrom, board.dateTo) }}
                </span>
              </div>
              <div class="sb-kpi-tiles">
                <div
                  v-for="(group, groupIndex) in flowGroups"
                  :key="`flow-${groupIndex}`"
                  class="sb-kpi-group sb-kpi-group--three"
                >
                  <div
                    v-for="tile in group"
                    :key="tile.label"
                    class="sb-kpi-tile"
                    :class="[
                      tile.key ? 'sb-kpi-tile--key' : '',
                      tile.tone ? `sb-kpi-tile--${tile.tone}` : '',
                    ]"
                    :title="tile.title || tile.label"
                  >
                    <div class="sb-kpi-tile__label">{{ tile.label }}</div>
                    <div class="sb-kpi-tile__value">
                      {{ tile.value }}<small>{{ tile.unit }}</small>
                    </div>
                    <div v-if="tile.sub" class="sb-kpi-tile__sub">{{ tile.sub }}</div>
                  </div>
                </div>
              </div>
              <div class="sb-kpi-flow-hint">
                变动 = 流入 − 流出 · 净{{ summary.netKg >= 0 ? '增' : '减' }}
                <b :class="summary.netKg > 0 ? 'sb-pos' : summary.netKg < 0 ? 'sb-neg' : ''">
                  {{ formatSignedQty(summary.netKg) }}
                </b>
                公斤
              </div>
            </div>
          </section>

          <section class="sb-area-section" aria-label="库位区域">
            <div class="sb-area-head">
              <h2 class="sb-card-title">库位区域</h2>
              <span class="sb-area-summary">
                <span v-if="board.grade !== 'ALL'">
                  {{ scopeGradeLabel }} 分级占本区容量
                </span>
                <span>{{ areaSummary.total }} 个区域</span>
                <span v-if="areaSummary.tight" class="sb-area-summary__tight">
                  {{ areaSummary.tight }} 个紧张
                </span>
                <span v-if="areaSummary.over" class="sb-area-summary__over">
                  {{ areaSummary.over }} 个超仓
                </span>
              </span>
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

            <div
              id="slot-area-list"
              v-show="!areaCollapsed"
              class="sb-card sb-area-list-card"
            >
              <div class="sb-area-table-wrap">
                <table class="sb-table sb-area-table" aria-label="库位区域列表">
                  <colgroup>
                    <col style="width: 10%" />
                    <col style="width: 8%" />
                    <col style="width: 18%" />
                    <col style="width: 11%" />
                    <col style="width: 11%" />
                    <col style="width: 10%" />
                    <col style="width: 12%" />
                    <col style="width: 13%" />
                    <col style="width: 7%" />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>分仓 / 楼层</th>
                      <th>区域</th>
                      <th :title="`${areaUtilizationHint}；紧张 ≥ 90%，超仓 > 100%`">利用率</th>
                      <th class="sb-num">在仓已占<small>坑</small></th>
                      <th class="sb-num">在途预计<small>坑</small></th>
                      <th class="sb-num">容量<small>坑</small></th>
                      <th class="sb-num">剩余<small>坑</small></th>
                      <th class="sb-center">状态</th>
                      <th class="sb-center">详情</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr
                      v-for="row in areaListRows"
                      :key="row.area.areaKey || row.area.areaCode"
                      class="is-clickable"
                      tabindex="0"
                      role="button"
                      :aria-label="`查看区域 ${row.area.areaCode} 占用明细`"
                      :title="`${row.area.areaCode} · ${row.area.floorName || row.area.subWarehouseName} · 利用率 ${formatPercent(row.area.utilization)}`"
                      @click="openArea(row.area.areaCode)"
                      @keydown.enter.prevent="openArea(row.area.areaCode)"
                      @keydown.space.prevent="openArea(row.area.areaCode)"
                    >
                      <td
                        v-if="row.groupSpan"
                        :rowspan="row.groupSpan"
                        class="sb-area-group"
                      >
                        {{ row.groupLabel }}
                      </td>
                      <td>
                        <strong class="sb-area-code">{{ row.area.areaCode }}</strong>
                      </td>
                      <td>
                        <div class="sb-area-usage">
                          <div
                            class="sb-bar"
                            :class="`sb-bar--${statusClass(row.area.status)}`"
                          >
                            <span
                              class="sb-bar__used"
                              :style="{ width: areaUtilWidth(row.area) }"
                            />
                          </div>
                          <strong
                            class="sb-area-usage__text"
                            :class="`sb-area-usage__text--${statusClass(row.area.status)}`"
                          >
                            {{ formatPercent(row.area.utilization) }}
                          </strong>
                        </div>
                      </td>
                      <td class="sb-num">{{ formatSlot(row.area.usedSlots) }}</td>
                      <td class="sb-num">{{ formatSlot(row.area.needSlots) }}</td>
                      <td class="sb-num">{{ formatInt(row.area.capacitySlots) }}</td>
                      <td
                        class="sb-num sb-area-remaining"
                        :class="{ 'sb-neg': row.area.remaining < 0 }"
                      >
                        <template v-if="row.area.remaining >= 0">
                          {{ formatSlot(row.area.remaining) }}
                        </template>
                        <template v-else>
                          超出 {{ formatSlot(Math.abs(row.area.remaining)) }}
                        </template>
                      </td>
                      <td class="sb-center">
                        <span
                          class="sb-pill"
                          :class="`sb-pill--${statusClass(row.area.status)}`"
                        >
                          {{ statusLabel(row.area.status) }}
                        </span>
                      </td>
                      <td class="sb-center">
                        <span class="sb-row-link">查看</span>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          <section class="sb-card sb-detail-card" aria-label="红色预警 SKU">
            <div class="sb-detail-toolbar">
              <div class="sb-card-head">
                <h2 class="sb-card-title">红色预警 SKU</h2>
                <span class="sb-count-group">
                  <template v-if="detailRows.length === redWarningRows.length">
                    主面板紧急补货 · 共 <b>{{ formatInt(redWarningRows.length) }}</b> 行
                  </template>
                  <template v-else>
                    筛选后 <b>{{ formatInt(detailRows.length) }}</b> / 共
                    <b>{{ formatInt(redWarningRows.length) }}</b> 行
                  </template>
                </span>
              </div>

              <div class="sb-detail-filters">
                <div class="sb-search-wrap">
                  <input
                    v-model="board.search"
                    type="search"
                    class="sb-input sb-search"
                    placeholder="搜索品名或颜色（只过滤下方红色预警 SKU）"
                    aria-label="搜索品名或颜色"
                    autocomplete="off"
                    @focus="showSuggest = true"
                    @blur="showSuggest = false"
                    @keydown.esc="showSuggest = false"
                  />
                  <div v-if="suggestOpen" class="sb-suggest" role="listbox">
                    <button
                      v-for="hit in suggestHits"
                      :key="hit.skuId"
                      type="button"
                      class="sb-suggest__item"
                      role="option"
                      @mousedown.prevent="selectSuggest(hit)"
                    >
                      <span class="sb-suggest__main">
                        <span class="sb-suggest__name">
                          {{ hit.product }} · {{ hit.color }}
                        </span>
                        <span class="sb-suggest__meta">
                          分级 {{ hit.gradeLabel || '—' }} · 库位 {{ hit.areaCode || '—' }} ·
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
                      未匹配到红色预警的品名或颜色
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
                    {{ area.areaCode }} · {{ area.floorName }}
                  </option>
                </select>
                <button
                  type="button"
                  class="sb-link-btn"
                  :disabled="!hasDetailFilter"
                  @click="resetDetailFilters"
                >
                  重置
                </button>
              </div>
            </div>

            <div class="sb-table-wrap sb-table-wrap--flush sb-detail-table-wrap">
              <table class="sb-table sb-detail-table">
                <colgroup>
                  <col style="width: 150px" />
                  <col style="width: 116px" />
                  <col style="width: 70px" />
                  <col style="width: 76px" />
                  <col style="width: 92px" />
                  <col style="width: 70px" />
                  <col style="width: 76px" />
                  <col style="width: 92px" />
                  <col style="width: 70px" />
                  <col style="width: 76px" />
                  <col style="width: 88px" />
                  <col style="width: 96px" />
                  <col style="width: 96px" />
                  <col style="width: 98px" />
                </colgroup>
                <thead>
                  <tr class="sb-detail-head-row">
                    <th
                      v-sticky-product-width
                      rowspan="2"
                      class="sb-col-left sb-sticky-col"
                    >
                      品名
                    </th>
                    <th
                      rowspan="2"
                      class="sb-col-left sb-sticky-col sb-sticky-col--second"
                    >
                      颜色
                    </th>
                    <th rowspan="2" class="sb-center">分级</th>
                    <th rowspan="2" class="sb-center">库位</th>
                    <th colspan="3" class="sb-center">
                      在仓
                    </th>
                    <th colspan="3" class="sb-center">
                      在途
                    </th>
                    <th rowspan="2" class="sb-num">区域余量<small>坑位</small></th>
                    <th colspan="3" class="sb-center">
                      本期变动 <small>{{ formatDateRange(board.dateFrom, board.dateTo) }}</small>
                    </th>
                  </tr>
                  <tr class="sb-detail-subhead-row">
                    <th class="sb-num">库存<small>公斤</small></th>
                    <th class="sb-num">条数</th>
                    <th
                      class="sb-num"
                      title="折合坑位：同区域共享容量，行级按条数 ÷ 每坑位条数折算"
                    >
                      已占坑
                    </th>
                    <th class="sb-num">库存<small>公斤</small></th>
                    <th class="sb-num">条数</th>
                    <th
                      class="sb-num"
                      title="折合坑位：在途条数 ÷ 每坑位条数"
                    >
                      预计占
                    </th>
                    <th class="sb-num">流入<small>公斤</small></th>
                    <th class="sb-num">流出<small>公斤</small></th>
                    <th class="sb-num">变动<small>公斤</small></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="!detailRows.length">
                    <td colspan="14" class="sb-table-empty">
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
                  <tr
                    v-for="row in pageDetailRows"
                    :key="row.skuId"
                    class="is-clickable"
                    tabindex="0"
                    role="button"
                    :aria-label="`查看 ${row.product} ${row.color} 的 SKU 详情`"
                    :title="rowTooltip(row)"
                    @click="openSku(row.skuId)"
                    @keydown.enter.prevent="openSku(row.skuId)"
                    @keydown.space.prevent="openSku(row.skuId)"
                  >
                    <td class="sb-col-left sb-sticky-col">
                      <strong class="sb-product-name" :title="row.product">
                        {{ row.product }}
                      </strong>
                    </td>
                    <td class="sb-col-left sb-sticky-col sb-sticky-col--second">
                      <div class="sb-color-cell">
                        <span class="sb-product-color" :title="row.color">
                          {{ row.color }}
                        </span>
                        <span v-if="row.negativeStock" class="sb-badge sb-badge--warn">负库存</span>
                      </div>
                    </td>
                    <td class="sb-center">
                      <span class="sb-grade" :class="`sb-grade--${gradeToneClass(row.gradeKey)}`">
                        {{ row.gradeLabel || '—' }}
                      </span>
                    </td>
                    <td class="sb-center">
                      <button
                        type="button"
                        class="sb-area-chip"
                        :title="`查看 ${row.areaCode} 区域明细（${row.floorName}）`"
                        @click.stop="openArea(row.areaCode)"
                        @keydown.enter.stop
                        @keydown.space.stop
                      >
                        {{ row.areaCode }}
                      </button>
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
                      :class="{ 'sb-neg': (areaStatByCode.get(row.areaCode)?.remaining ?? 0) < 0 }"
                      :title="`${row.areaCode} 区域剩余，同一区域多行重复展示`"
                    >
                      {{ formatSlot(areaStatByCode.get(row.areaCode)?.remaining ?? 0) }}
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
                </tbody>
                <tfoot v-if="detailRows.length">
                  <tr>
                    <td colspan="4">合计（{{ formatInt(detailRows.length) }} 行红色预警）</td>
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
                    <td
                      class="sb-num"
                      :class="detailSummary.netKg > 0 ? 'sb-pos' : detailSummary.netKg < 0 ? 'sb-neg' : ''"
                    >
                      {{ formatSignedQty(detailSummary.netKg) }}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>

            <SlotBoardPager
              v-model:page="detailPage"
              :page-size="PAGE_SIZE"
              :total="detailRows.length"
              class="sb-card-pager"
            />

            <div class="sb-table-note sb-detail-footer">
              <span>
                在仓 <b>{{ formatQty(detailSummary.stockKg) }}</b> 公斤 · 在仓
                <b>{{ formatInt(detailSummary.inRolls) }}</b> 条 · 已占
                <b>{{ formatSlot(detailSummary.usedSlots) }}</b> 坑位 · 预计占
                <b>{{ formatSlot(detailSummary.needSlots) }}</b> 坑位 · 全仓剩余
                <b>{{ formatSlot(detailSummary.remaining) }}</b> 坑位
              </span>
              <span>
                涉及 <b>{{ formatInt(detailAreaSummary.count) }}</b> 个区域 · 区域余量合计
                <b :class="{ 'sb-neg': detailAreaSummary.remaining < 0 }">
                  {{ formatSlot(detailAreaSummary.remaining) }}
                </b>
                坑位 · 流入 <b>{{ formatQty(detailSummary.inflowKg) }}</b> · 流出
                <b>{{ formatQty(detailSummary.outflowKg) }}</b> 公斤 · 库存变动
                <b
                  :class="
                    detailSummary.netKg > 0
                      ? 'sb-pos'
                      : detailSummary.netKg < 0
                        ? 'sb-neg'
                        : ''
                  "
                >
                  {{ formatSignedQty(detailSummary.netKg) }}
                </b>
                公斤 · 当前筛选红色预警 <b>{{ formatInt(detailRows.length) }}</b> 行 ·
                仅列主面板红色预警（紧急补货）SKU
              </span>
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
        <div class="sb-filter-sticky">
          <div class="sb-filter-bar">
            <span class="sb-filter-caption">结存查询</span>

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
                placeholder="全部颜色（可输入）"
                aria-label="结存颜色筛选"
              />
            </label>

            <label class="sb-filter-field">
              <span>显示</span>
              <select
                v-model="balance.mode"
                class="sb-select sb-mode-select"
                aria-label="库存结存显示方式"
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

            <span class="sb-filter-spacer" />

            <input
              v-model.trim="balance.search"
              type="search"
              class="sb-input sb-search"
              placeholder="搜索品名 / 颜色 / 库位 / 批号"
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
          </div>
        </div>

        <section class="sb-card sb-balance-card" aria-label="库存结存明细">
          <div class="sb-balance-toolbar">
            <div class="sb-card-head">
              <h2 class="sb-card-title">库存结存</h2>
              <span class="sb-card-sub">全仓口径 · 独立筛选</span>
            </div>
            <span class="sb-filter-spacer" />
            <span class="sb-count-group">{{ balanceCountText }}</span>
          </div>

          <!-- 明细模式 -->
          <div
            v-if="balance.mode === 'detail'"
            class="sb-table-wrap sb-table-wrap--flush sb-balance-table-wrap"
          >
            <table class="sb-table sb-balance-table">
              <colgroup>
                <col style="width: 150px" />
                <col style="width: 116px" />
                <col style="width: 70px" />
                <col style="width: 112px" />
                <col style="width: 78px" />
                <col style="width: 100px" />
                <col style="width: 74px" />
                <col style="width: 80px" />
                <col style="width: 104px" />
                <col style="width: 82px" />
                <col style="width: 82px" />
                <col style="width: 88px" />
              </colgroup>
              <thead>
                <tr>
                  <th v-sticky-product-width class="sb-sticky-col">品名</th>
                  <th class="sb-sticky-col sb-sticky-col--second">颜色</th>
                  <th class="sb-center">分级</th>
                  <th>库存仓</th>
                  <th class="sb-center">库位</th>
                  <th class="sb-num">数量<small>公斤</small></th>
                  <th class="sb-num">条数</th>
                  <th
                    class="sb-num"
                    title="折合坑位：条数 ÷ 每坑位条数，保留小数参与汇总"
                  >
                    已占坑
                  </th>
                  <th class="sb-num">在途库存<small>公斤</small></th>
                  <th class="sb-num">在途条数</th>
                  <th
                    class="sb-num"
                    title="折合坑位：在途条数 ÷ 每坑位条数"
                  >
                    预计占
                  </th>
                  <th class="sb-num">区域剩余<small>坑位</small></th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!balanceRows.length">
                  <td colspan="12" class="sb-table-empty">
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
                  :aria-label="`查看 ${row.product} ${row.color} 详情`"
                  :title="rowTooltip(row)"
                  @click="openSku(row.skuId)"
                  @keydown.enter.prevent="openSku(row.skuId)"
                  @keydown.space.prevent="openSku(row.skuId)"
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
                  <td>{{ row.warehouseName || '—' }}</td>
                  <td class="sb-center">
                    <span class="sb-area-chip sb-area-chip--static" :title="row.floorName">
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
                  <td colspan="5">合计（{{ formatInt(balanceRows.length) }} 行）</td>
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
                <col style="width: 220px" />
                <col style="width: 104px" />
                <col style="width: 118px" />
                <col style="width: 104px" />
                <col style="width: 150px" />
                <col style="width: 100px" />
                <col style="width: 74px" />
                <col style="width: 80px" />
                <col style="width: 104px" />
                <col style="width: 82px" />
                <col style="width: 82px" />
              </colgroup>
              <thead>
                <tr>
                  <th class="sb-sticky-col">品名</th>
                  <th>颜色 / SKU</th>
                  <th>分级</th>
                  <th>库存仓</th>
                  <th>涉及区域</th>
                  <th class="sb-num">数量<small>公斤</small></th>
                  <th class="sb-num">条数</th>
                  <th
                    class="sb-num"
                    title="折合坑位：条数 ÷ 每坑位条数，保留小数参与汇总"
                  >
                    已占坑
                  </th>
                  <th class="sb-num">在途库存<small>公斤</small></th>
                  <th class="sb-num">在途条数</th>
                  <th
                    class="sb-num"
                    title="折合坑位：在途条数 ÷ 每坑位条数"
                  >
                    预计占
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

          <!-- 批号明细模式 -->
          <div
            v-else
            class="sb-table-wrap sb-table-wrap--flush sb-balance-table-wrap"
          >
            <table class="sb-table sb-balance-table sb-batch-table">
              <colgroup>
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
                <tr>
                  <th v-sticky-product-width class="sb-sticky-col">品名</th>
                  <th class="sb-sticky-col sb-sticky-col--second">颜色</th>
                  <th>批号</th>
                  <th class="sb-center">状态</th>
                  <th class="sb-center">分级</th>
                  <th>库存仓</th>
                  <th>库位 / 货架</th>
                  <th class="sb-num">数量<small>公斤</small></th>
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
                  <td colspan="14" class="sb-table-empty">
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
                  :key="`${row.batchNo}-${row.skuId}`"
                  class="is-clickable"
                  tabindex="0"
                  role="button"
                  :aria-label="`查看 ${row.product} ${row.color} 的 SKU 详情`"
                  :title="`${row.product} / ${row.color} · ${row.batchNo}`"
                  @click="openSku(row.skuId)"
                  @keydown.enter.prevent="openSku(row.skuId)"
                  @keydown.space.prevent="openSku(row.skuId)"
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
              </tbody>
              <tfoot v-if="balanceRows.length">
                <tr>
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

          <SlotBoardPager
            v-model:page="balancePage"
            :page-size="PAGE_SIZE"
            :total="balanceRows.length"
            class="sb-card-pager"
          />

          <div class="sb-table-note">
            <span v-if="balance.mode === 'batch'">
              批次与状态为模拟数据，不扣减库存或坑位；点击行查看 SKU 详情。
            </span>
            <span v-else>
              区域余量按全仓口径；点击行查看 SKU 详情。
            </span>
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
        v-if="drawerType === 'area'"
        :area="activeArea"
        @open-sku="openSku"
      />
      <SlotBoardCapacityDrawer
        v-else-if="drawerType === 'capacity'"
        :areas="areaStats"
        :scope-text="capacityScopeText"
        @open-area="openArea"
      />
      <SlotBoardSkuDrawer
        v-else-if="drawerType === 'sku'"
        :row="activeSkuRow"
        :batches="activeSkuBatches"
        :area-stat="activeSkuAreaStat"
        :date-from="board.dateFrom"
        :date-to="board.dateTo"
        :data-date="meta?.dataDate || ''"
        :rolls-per-slot="rollsPerSlot"
        :batch-detail="Boolean(capabilities.batchDetail)"
        :stock-rolls-source="capabilities.stockRolls || 'simulated'"
        :outbound-flow-source="capabilities.outboundFlows || 'simulated'"
        @open-area="openArea"
      />
    </SlotBoardDrawer>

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
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  min-height: 46px;
  padding: 6px 12px;
  margin-bottom: 0;
  border: 1px solid var(--sb-line);
  border-radius: 6px;
  background: var(--sb-card);
}

.sb-filter-caption {
  color: var(--sb-muted);
  font-size: 11.5px;
  white-space: nowrap;
}

.sb-mode-tabs {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px;
  min-height: 32px;
  padding: 2px;
  border: 1px solid #c2ccd2;
  border-radius: 5px;
  background: #e5ebee;
}

.sb-mode-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 26px;
  min-width: 52px;
  padding: 0 10px;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--sb-text-2);
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
}

.sb-mode-tab:hover {
  background: rgba(255, 255, 255, 0.56);
  color: var(--sb-primary-dark);
}

.sb-mode-tab.is-active {
  background: var(--sb-primary);
  color: #fff;
  box-shadow: 0 1px 2px rgba(35, 70, 88, 0.22);
}

.sb-mode-tab.is-active:hover {
  background: var(--sb-primary);
  color: #fff;
}

.sb-mode-tab__meta {
  color: var(--sb-muted);
  font-size: 10px;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sb-mode-tab.is-active .sb-mode-tab__meta {
  color: rgba(255, 255, 255, 0.88);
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
  grid-template-columns: minmax(0, 1.45fr) minmax(0, 1fr);
  align-items: stretch;
  gap: 10px;
  margin-bottom: 10px;
}

.sb-kpi-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 10px 13px 11px;
}

.sb-kpi-head {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  height: 22px;
  margin-bottom: 5px;
}

.sb-kpi-head .sb-card-title {
  font-size: 13px;
  line-height: 1;
}

.sb-kpi-status {
  margin-left: auto;
}

.sb-kpi-range {
  margin-left: auto;
  color: var(--sb-muted);
  font-size: 11.5px;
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

.sb-kpi-tiles {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}

.sb-kpi-group {
  display: grid;
  min-width: 0;
}

.sb-kpi-group--four {
  grid-template-columns: repeat(4, minmax(0, 1fr));
}

.sb-kpi-group--three {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.sb-kpi-group + .sb-kpi-group {
  padding-top: 7px;
  border-top: 1px dashed var(--sb-line-soft);
}

.sb-kpi-tile {
  min-width: 0;
  padding: 0 9px;
  border-left: 1px solid var(--sb-line-soft);
}

.sb-kpi-tile:first-child {
  padding-left: 0;
  border-left: 0;
}

.sb-kpi-tile:last-child {
  padding-right: 0;
}

.sb-kpi-tile__label {
  overflow: hidden;
  color: var(--sb-muted);
  font-size: 10.5px;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-kpi-tile__value {
  margin-top: 2px;
  overflow: hidden;
  color: var(--sb-text);
  font-size: clamp(14px, 1.1vw, 17px);
  font-weight: 700;
  line-height: 1.2;
  letter-spacing: -0.2px;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.sb-kpi-tile__value small {
  margin-left: 2px;
  color: var(--sb-muted);
  font-size: 9.5px;
  font-weight: 500;
  letter-spacing: 0;
}

.sb-kpi-tile__sub {
  margin-top: 1px;
  overflow: hidden;
  color: var(--sb-muted);
  font-size: 9.5px;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-kpi-tile--key .sb-kpi-tile__value {
  color: var(--sb-primary-dark);
  font-size: clamp(16px, 1.25vw, 20px);
}

.sb-kpi-tile--pos .sb-kpi-tile__value {
  color: var(--sb-ok);
}

.sb-kpi-tile--neg .sb-kpi-tile__value {
  color: var(--sb-over);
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

.sb-area-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px 8px;
  min-height: 29px;
  margin: 0 2px 7px;
}

.sb-area-head .sb-card-title {
  font-size: 14px;
  line-height: 1;
}

.sb-area-summary {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 7px;
  color: var(--sb-muted);
  font-size: 11.5px;
}

.sb-area-summary > span + span::before {
  content: '·';
  margin-right: 7px;
  color: #9aa8b0;
}

.sb-area-summary__tight {
  color: var(--sb-warn);
  font-weight: 600;
}

.sb-area-summary__over {
  color: var(--sb-over);
  font-weight: 600;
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

.sb-area-list-card {
  margin-bottom: 10px;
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
  min-width: 900px;
  table-layout: fixed;
  font-size: 12px;
}

.sb-area-table th {
  position: static;
  height: 34px;
  padding: 0 10px;
  border-bottom: 1px solid var(--sb-line);
  background: var(--sb-head);
  color: #304754;
  font-size: 11px;
  font-weight: 600;
}

.sb-area-table th + th {
  border-left: 1px solid #b6c2c9;
}

.sb-area-table th small {
  display: block;
  margin-left: 0;
  margin-top: -2px;
  color: #66757e;
  font-size: 9.5px;
  font-weight: 400;
  line-height: 1.05;
}

.sb-area-table td {
  height: 30px;
  padding: 0 10px;
  border-bottom: 1px solid #e4e9ec;
}

.sb-area-table tbody tr td.sb-area-group {
  padding-top: 6px;
  vertical-align: top;
  border-right: 1px solid var(--sb-line-light);
  background: #eef2f4 !important;
}

.sb-area-group {
  color: #405460;
  font-size: 11px;
  font-weight: 600;
}

.sb-area-table tbody tr:hover .sb-area-code {
  color: var(--sb-primary-dark);
}

.sb-area-code {
  color: #314a58;
  font-size: 12.5px;
  font-weight: 700;
}

.sb-area-usage {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.sb-area-usage .sb-bar {
  flex: 0 1 160px;
  max-width: 160px;
  min-width: 64px;
  height: 6px;
  border: 0;
  border-radius: 4px;
}

.sb-area-usage__text {
  flex: 0 0 50px;
  color: var(--sb-text);
  font-size: 11.5px;
  font-weight: 700;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.sb-area-usage__text--tight {
  color: var(--sb-warn);
}

.sb-area-usage__text--over {
  color: var(--sb-over);
}

.sb-area-remaining {
  color: var(--sb-text-2);
  font-weight: 500;
}

.sb-area-remaining.sb-neg {
  font-weight: 600;
}

.sb-area-table .sb-pill {
  height: 18px;
  padding: 0 6px;
  font-size: 10px;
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
  flex-wrap: wrap;
  align-items: center;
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
  min-width: 1400px;
}

.sb-balance-table {
  min-width: 1220px;
}

.sb-batch-table {
  min-width: 1540px;
}

.sb-detail-table thead th,
.sb-balance-table thead th {
  border-bottom: 1px solid var(--sb-line);
  background: var(--sb-head);
  color: #304754;
}

.sb-detail-table thead tr:first-child th {
  top: 0;
  height: 25px;
  background: var(--sb-head);
  color: #304754;
}

.sb-detail-table thead tr:first-child th + th {
  border-left: 1px solid #b6c2c9;
}

.sb-detail-table thead tr:first-child th[rowspan] {
  height: 52px;
}

.sb-detail-table thead tr:first-child th small {
  display: inline;
  margin-left: 6px;
  color: #66757e;
  font-size: 10px;
  font-weight: 400;
}

.sb-detail-table thead tr.sb-detail-subhead-row th {
  top: 25px;
  height: 27px;
  border-bottom: 1px solid var(--sb-line);
  border-left: 1px solid #d1dae0;
  background: var(--sb-head-2);
  color: #405460;
}

.sb-detail-table thead tr.sb-detail-subhead-row th small {
  display: block;
  margin-top: -3px;
  margin-left: 0;
  color: #74828a;
  font-size: 9.5px;
  font-weight: 400;
  line-height: 1.05;
}

.sb-balance-table thead th {
  height: 34px;
  padding: 0 9px;
  font-size: 11px;
}

.sb-balance-table thead th + th {
  border-left: 1px solid #b6c2c9;
}

.sb-balance-table thead th small {
  display: block;
  margin-top: -2px;
  margin-left: 0;
  color: #74828a;
  font-size: 9.5px;
  font-weight: 400;
  line-height: 1.05;
}

.sb-detail-table td,
.sb-balance-table td {
  height: 34px;
  padding: 0 8px;
  white-space: nowrap;
}

.sb-col-left {
  text-align: left !important;
}

.sb-color-cell {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  overflow: hidden;
}

.sb-product-name {
  display: block;
  max-width: 134px;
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

@media (max-width: 1480px) {
  .sb-threshold,
  .sb-tip {
    display: none;
  }

  .sb-search {
    width: 190px;
  }
}

@media (max-width: 1320px) {
  .sb-kpi-row {
    grid-template-columns: 1fr 1fr;
  }

  .sb-kpi-card:first-child {
    grid-column: 1 / -1;
  }
}

@media (max-width: 1120px) {
  .slot-board-page {
    min-width: 720px;
  }

  .sb-kpi-row {
    grid-template-columns: 1fr;
  }

  .sb-kpi-card:first-child {
    grid-column: auto;
  }
}
</style>
