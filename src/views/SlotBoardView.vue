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
  formatSignedQty,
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
  modeTabs,
  scopeRows,
  summary,
  areaStats,
  areaStatByCode,
  detailRows,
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
const drawerType = ref('')
const drawerKey = ref('')

function warehouseLabel(id) {
  return warehouses.value.find((item) => item.id === (id || ''))?.label || '全部库存仓'
}

const currentBoardWarehouseLabel = computed(() => warehouseLabel(board.value.warehouse))
const currentViewWarehouseLabel = computed(() =>
  view.value === 'balance'
    ? warehouseLabel(balance.value.warehouse)
    : currentBoardWarehouseLabel.value,
)

const scopeModeLabel = computed(
  () => modeTabs.value.find((tab) => tab.key === board.value.mode)?.label ?? '总览',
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
  const dataDate = meta.value?.sourceDataDate
  const businessDate = meta.value?.businessDate
  if (!dataDate) return '当前页面使用预览模拟数据日；库位、条数、流水、批次均为模拟'
  return `现有系统源数据日 ${dataDate}${businessDate ? `，业务日 ${businessDate}` : ''}；本页库位、条数、流水、批次为预览模拟`
})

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
  () => `模式 ${scopeModeLabel.value} · ${currentBoardWarehouseLabel.value}`,
)

const pageDetailRows = computed(() => {
  const start = (detailPage.value - 1) * PAGE_SIZE
  return detailRows.value.slice(start, start + PAGE_SIZE)
})

const hasDetailFilter = computed(() =>
  Boolean(board.value.search || board.value.area || board.value.warn),
)

const detailEmptyText = computed(() => {
  if (hasDetailFilter.value) return '没有符合当前筛选条件的备货明细'
  if (!scopeRows.value.length) return `当前模式「${scopeModeLabel.value}」下没有可见 SKU`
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

function warningBadgeLabel(row) {
  if (row?.urgencyTone === 'red') return '紧急'
  if (row?.urgencyTone === 'yellow') return '常规'
  return ''
}

function warningBadgeClass(row) {
  return row?.urgencyTone === 'red' ? 'sb-badge--warn' : 'sb-badge--amber'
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

function selectMode(key) {
  board.value.mode = key
  detailPage.value = 1
}

function changeBoardWarehouse(value) {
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
  detailPage.value = 1
}

function resetBalanceFilters() {
  store.resetBalanceFilters()
  balancePage.value = 1
}

async function handleRefresh() {
  if (loading.value) return
  const ok = await store.refresh()
  if (ok) {
    ElMessage.success('已重新读取现有业务数据并刷新库位预览（模拟层保持确定性）')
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
  if (specVisible.value) {
    specVisible.value = false
    return
  }
  if (drawerType.value) closeDrawer()
}

watch(
  () => [
    board.value.mode,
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
          <span class="sb-badge sb-badge--sim" :title="sourceDateTitle">预览模拟</span>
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
        <span>正在读取现有产品、库存与销售数据，并生成模拟库位预览…</span>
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
        <div class="sb-filter-bar">
          <span class="sb-filter-caption">模式</span>
          <div class="sb-mode-tabs" role="group" aria-label="SPU 分级筛选">
            <button
              v-for="tab in modeTabs"
              :key="tab.key"
              type="button"
              class="sb-mode-tab"
              :class="{ 'is-active': board.mode === tab.key }"
              :aria-pressed="board.mode === tab.key"
              @click="selectMode(tab.key)"
            >
              {{ tab.label }}
              <span class="sb-mode-tab__count">{{ formatInt(tab.count) }}</span>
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
              <option v-for="item in warehouses" :key="item.id" :value="item.id">
                {{ item.label }}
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

        <div v-if="!warehouseHasPlan" class="sb-card sb-empty sb-empty--warehouse">
          <div class="sb-empty__title">{{ currentBoardWarehouseLabel }}暂无库位规划</div>
          <div>当前预览只为广州仓配置了 11 个区域与 {{ formatInt(totalCapacity) }} 个坑位容量，福建仓和杭州仓保留为空选项。</div>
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
            <div class="sb-card sb-kpi-card">
              <div class="sb-kpi-head">
                <h2 class="sb-card-title">仓容健康度</h2>
                <span class="sb-card-sub">总占 = 在仓已占 + 在途预计占</span>
                <span
                  class="sb-pill sb-kpi-status"
                  :class="`sb-pill--${statusClass(summary.status)}`"
                >
                  {{ board.mode === 'ALL' ? '总体' : '当前范围' }}{{ statusLabel(summary.status) }}
                </span>
              </div>
              <div class="sb-kpi-capacity">
                <div class="sb-util-big">
                  <strong>{{ formatPercent(summary.utilization) }}</strong>
                  <span>{{ board.mode === 'ALL' ? '全仓利用率' : '当前筛选利用率' }}</span>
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
            </div>

            <div class="sb-card sb-kpi-card">
              <div class="sb-kpi-head">
                <h2 class="sb-card-title">库存快照</h2>
                <span class="sb-card-sub">当前数据日 · 不随区间变化</span>
              </div>
              <div class="sb-snapshot-grid">
                <div class="sb-snapshot-item">
                  <div class="sb-snapshot-label">在仓库存</div>
                  <div class="sb-snapshot-value">
                    {{ formatInt(summary.stockKg) }}<small>公斤</small>
                  </div>
                  <div class="sb-snapshot-sub">{{ formatInt(summary.inRolls) }} 条</div>
                </div>
                <div class="sb-snapshot-item">
                  <div class="sb-snapshot-label">在途库存</div>
                  <div class="sb-snapshot-value">
                    {{ formatInt(summary.transitKg) }}<small>公斤</small>
                  </div>
                  <div class="sb-snapshot-sub">{{ formatInt(summary.trRolls) }} 条</div>
                </div>
                <div class="sb-snapshot-item sb-snapshot-item--total">
                  <div class="sb-snapshot-label">总库存</div>
                  <div class="sb-snapshot-value">
                    {{ formatInt(summary.totalStockKg) }}<small>公斤</small>
                  </div>
                  <div class="sb-snapshot-sub">{{ formatInt(summary.totalRolls) }} 条</div>
                </div>
              </div>
            </div>

            <div class="sb-card sb-kpi-card">
              <div class="sb-kpi-head">
                <h2 class="sb-card-title">区间变动</h2>
                <span class="sb-kpi-range">{{ formatDateRange(board.dateFrom, board.dateTo) }}</span>
              </div>
              <div class="sb-flow-grid">
                <div class="sb-flow-item">
                  <div class="sb-flow-label">流入</div>
                  <div class="sb-flow-value">
                    {{ formatInt(summary.inflowKg) }}<small>公斤</small>
                  </div>
                  <div class="sb-flow-sub">模拟入库</div>
                </div>
                <div class="sb-flow-item">
                  <div class="sb-flow-label">流出</div>
                  <div class="sb-flow-value">
                    {{ formatInt(summary.outflowKg) }}<small>公斤</small>
                  </div>
                  <div class="sb-flow-sub">模拟出库</div>
                </div>
                <div class="sb-flow-item">
                  <div class="sb-flow-label">净变动</div>
                  <div
                    class="sb-flow-value"
                    :class="summary.netKg > 0 ? 'sb-pos' : summary.netKg < 0 ? 'sb-neg' : ''"
                  >
                    {{ formatSignedQty(summary.netKg) }}<small>公斤</small>
                  </div>
                  <div class="sb-flow-sub">流入 − 流出</div>
                </div>
              </div>
            </div>
          </section>

          <section class="sb-area-section" aria-label="库位区域">
            <div class="sb-area-head">
              <h2 class="sb-card-title">库位区域</h2>
              <span class="sb-area-summary">
                <span>{{ areaSummary.total }} 个区域</span>
                <span v-if="areaSummary.tight" class="sb-area-summary__tight">
                  {{ areaSummary.tight }} 个紧张
                </span>
                <span v-if="areaSummary.over" class="sb-area-summary__over">
                  {{ areaSummary.over }} 个超仓
                </span>
              </span>
              <button type="button" class="sb-link-btn sb-area-link" @click="openCapacity">
                容量明细 →
              </button>
            </div>

            <div class="sb-card sb-area-list-card">
              <div class="sb-area-table-wrap">
                <table class="sb-table sb-area-table" aria-label="库位区域列表">
                  <colgroup>
                    <col style="width: 11%" />
                    <col style="width: 9%" />
                    <col style="width: 19%" />
                    <col style="width: 12%" />
                    <col style="width: 12%" />
                    <col style="width: 10%" />
                    <col style="width: 13%" />
                    <col style="width: 14%" />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>分仓 / 楼层</th>
                      <th>区域</th>
                      <th title="总占 ÷ 区域容量；紧张 ≥ 90%，超仓 > 100%">利用率</th>
                      <th class="sb-num">在仓已占<small>坑</small></th>
                      <th class="sb-num">在途预计<small>坑</small></th>
                      <th class="sb-num">容量<small>坑</small></th>
                      <th class="sb-num">剩余<small>坑</small></th>
                      <th class="sb-center">状态</th>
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
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          <section class="sb-card sb-detail-card" aria-label="备货明细">
            <div class="sb-detail-toolbar">
              <div class="sb-card-head">
                <h2 class="sb-card-title">备货明细</h2>
                <span class="sb-count-group">
                  <template v-if="detailRows.length === scopeRows.length">
                    共 <b>{{ formatInt(scopeRows.length) }}</b> 行
                  </template>
                  <template v-else>
                    筛选后 <b>{{ formatInt(detailRows.length) }}</b> / 共
                    <b>{{ formatInt(scopeRows.length) }}</b> 行
                  </template>
                </span>
                <span
                  class="sb-count-group"
                  :class="{ 'sb-neg': detailSummary.warningCount > 0 }"
                >
                  需补货 <b>{{ formatInt(detailSummary.warningCount) }}</b> 行
                </span>
              </div>

              <div class="sb-detail-filters">
                <input
                  v-model="board.search"
                  type="search"
                  class="sb-input sb-search"
                  placeholder="搜索品名 / 颜色 / 库位"
                  aria-label="搜索品名或颜色"
                />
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
                <select
                  v-model="board.warn"
                  class="sb-select sb-warn-select"
                  aria-label="预警筛选"
                >
                  <option value="">预警：全部</option>
                  <option value="warn">仅需补货</option>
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
                  <col style="width: 230px" />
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
                    <th rowspan="2" class="sb-col-left">品名 / 颜色</th>
                    <th rowspan="2" class="sb-center">模式</th>
                    <th rowspan="2" class="sb-center">库位</th>
                    <th colspan="3" class="sb-center">
                      在仓 <small>现存量</small>
                    </th>
                    <th colspan="3" class="sb-center">
                      在途 <small>入库后预计增加</small>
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
                    <th class="sb-num">净变动<small>公斤</small></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="!detailRows.length">
                    <td colspan="13" class="sb-table-empty">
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
                          v-if="board.mode !== 'ALL'"
                          type="button"
                          class="sb-btn sb-btn--sm"
                          @click="selectMode('ALL')"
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
                    <td class="sb-col-left">
                      <div class="sb-product-cell">
                        <strong class="sb-product-name">{{ row.product }}</strong>
                        <span class="sb-product-color">{{ row.color }}</span>
                        <span
                          v-if="warningBadgeLabel(row)"
                          class="sb-badge"
                          :class="warningBadgeClass(row)"
                        >
                          {{ warningBadgeLabel(row) }}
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
                    <td class="sb-num">{{ formatInt(row.inRolls) }}</td>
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
                    <td colspan="3">合计（{{ formatInt(detailRows.length) }} 行）</td>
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

            <div class="sb-table-note">
              <span>区域余量按区域去重汇总；点击行查看 SKU 详情。</span>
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
        <div class="sb-filter-bar">
          <span class="sb-filter-caption">结存查询</span>

          <label class="sb-filter-field">
            <span>库存仓</span>
            <select
              v-model="balance.warehouse"
              class="sb-select sb-warehouse-select"
              aria-label="结存库存仓筛选"
            >
              <option v-for="item in warehouses" :key="item.id" :value="item.id">
                {{ item.label }}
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
                <col style="width: 58px" />
                <col style="width: 230px" />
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
                  <th class="sb-center">行号</th>
                  <th>品名 / 颜色</th>
                  <th class="sb-center">模式</th>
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
                  v-for="(row, index) in pageBalanceRows"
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
                  <td class="sb-center sb-muted">{{ (balancePage - 1) * PAGE_SIZE + index + 1 }}</td>
                  <td>
                    <div class="sb-product-cell">
                      <strong class="sb-product-name">{{ row.product }}</strong>
                      <span class="sb-product-color">{{ row.color }}</span>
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
                  <td class="sb-num">{{ formatInt(row.inRolls) }}</td>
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
                <col style="width: 58px" />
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
                  <th class="sb-center">行号</th>
                  <th>品名</th>
                  <th>颜色 / SKU</th>
                  <th>模式</th>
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
                    </div>
                  </td>
                </tr>
                <tr v-for="(row, index) in pageBalanceRows" :key="row.product">
                  <td class="sb-center sb-muted">{{ (balancePage - 1) * PAGE_SIZE + index + 1 }}</td>
                  <td><strong>{{ row.product }}</strong></td>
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
                  <td colspan="6">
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
                <col style="width: 188px" />
                <col style="width: 70px" />
                <col style="width: 210px" />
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
                  <th>批号</th>
                  <th class="sb-center">状态</th>
                  <th>品名 / 颜色</th>
                  <th class="sb-center">模式</th>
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
                  <td colspan="13" class="sb-table-empty">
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
                  <td>
                    <div class="sb-batch-no">{{ row.batchNo }}</div>
                  </td>
                  <td class="sb-center">
                    <span class="sb-pill" :class="batchStatusPillClass(row.status)">
                      {{ row.status }}
                    </span>
                  </td>
                  <td>
                    <div class="sb-product-cell">
                      <strong class="sb-product-name">{{ row.product }}</strong>
                      <span class="sb-product-color">{{ row.color }}</span>
                    </div>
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
                  <td colspan="6">合计（{{ formatInt(balanceRows.length) }} 个模拟批次）</td>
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
              批次为模拟数据；点击行查看 SKU 详情。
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
  background:
    radial-gradient(circle at 8% 0%, rgba(190, 216, 246, 0.35), transparent 32%),
    var(--sb-page);
}

.sb-page-header {
  flex: 0 0 auto;
  min-width: 0;
}

.sb-page-header :deep(.page-navigation) {
  margin-bottom: 7px;
  border-bottom-color: rgba(151, 177, 207, 0.55);
}

.sb-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  min-height: 34px;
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
  font-size: 19px;
  font-weight: 700;
  letter-spacing: 0.01em;
  white-space: nowrap;
}

.sb-head__sep {
  width: 1px;
  height: 16px;
  background: var(--sb-line-strong);
}

.sb-head__context {
  color: var(--sb-muted);
  font-size: 12.5px;
  white-space: nowrap;
}

.sb-data-day {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 9px;
  border: 1px solid var(--sb-line);
  border-radius: 999px;
  background: var(--sb-surface);
  color: var(--sb-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sb-data-day__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #3d9a73;
  box-shadow: 0 0 0 2px rgba(61, 154, 115, 0.14);
}

.sb-head__right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}

.sb-view-switch {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--sb-line-strong);
  border-radius: 7px;
  background: #e8f0fa;
}

.sb-view-switch button {
  height: 25px;
  padding: 0 11px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--sb-muted);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.sb-view-switch button:hover {
  color: var(--sb-primary);
}

.sb-view-switch button.is-active {
  background: #fff;
  color: var(--sb-primary-dark);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(24, 58, 104, 0.14);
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
}

.sb-loading {
  min-height: 300px;
}

.sb-empty--warehouse {
  min-height: 320px;
}

.sb-empty__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 2px;
}

.sb-filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
  padding: 8px 11px;
  margin-bottom: 10px;
  border: 1px solid var(--sb-line);
  border-radius: 10px;
  background: var(--sb-surface);
  box-shadow: 0 2px 10px rgba(24, 58, 104, 0.04);
}

.sb-filter-caption {
  color: var(--sb-muted);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}

.sb-mode-tabs {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 3px;
  padding: 2px;
  border-radius: 7px;
  background: #eaf2fb;
}

.sb-mode-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: #506c89;
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.sb-mode-tab:hover {
  color: var(--sb-primary-dark);
}

.sb-mode-tab.is-active {
  background: #2f66ad;
  color: #fff;
  box-shadow: 0 1px 3px rgba(22, 63, 118, 0.22);
}

.sb-mode-tab__count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 17px;
  padding: 0 4px;
  border-radius: 999px;
  background: rgba(87, 119, 156, 0.12);
  color: inherit;
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}

.sb-mode-tab.is-active .sb-mode-tab__count {
  background: rgba(255, 255, 255, 0.22);
}

.sb-filter-spacer {
  flex: 1 1 auto;
}

.sb-filter-field {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--sb-muted);
  font-size: 11.5px;
  white-space: nowrap;
}

.sb-warehouse-select {
  width: 116px;
}

.sb-name-select {
  width: 176px;
}

.sb-color-input {
  width: 150px;
}

.sb-mode-select {
  width: 130px;
}

.sb-area-select {
  width: 120px;
}

.sb-warn-select {
  width: 112px;
}

.sb-search {
  width: 190px;
}

.sb-date {
  width: 126px;
  padding: 0 6px;
  font-variant-numeric: tabular-nums;
}

.sb-date-sep {
  color: #97a9bb;
}

.sb-tip {
  margin-left: 2px;
  color: var(--sb-muted);
  font-size: 10.5px;
}

.sb-date-reset {
  font-size: 11.5px;
}

.sb-kpi-row {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr) minmax(0, 1.08fr);
  gap: 10px;
  margin-bottom: 10px;
}

.sb-kpi-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 144px;
  padding: 11px 13px;
}

.sb-kpi-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  margin-bottom: 10px;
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
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: 16px;
  flex: 1;
}

.sb-util-big strong {
  display: block;
  color: var(--sb-text);
  font-size: 29px;
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sb-util-big span {
  display: block;
  margin-top: 5px;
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
  color: #47617d;
  font-size: 11.5px;
}

.sb-cap-top b {
  color: var(--sb-text);
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}

.sb-cap-bar {
  height: 8px;
  margin-top: 7px;
}

.sb-cap-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 11px;
  margin-top: 7px;
  color: var(--sb-muted);
  font-size: 10.5px;
}

.sb-cap-legend span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.sb-cap-legend b {
  color: var(--sb-text);
  font-variant-numeric: tabular-nums;
}

.sb-threshold {
  margin-left: auto;
  color: #8296aa;
}

.sb-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #d5e2f1;
}

.sb-dot--used {
  background: #356fc9;
}

.sb-dot--need {
  background: #86b6e9;
}

.sb-snapshot-grid,
.sb-flow-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0;
  flex: 1;
  align-items: center;
}

.sb-snapshot-item,
.sb-flow-item {
  min-width: 0;
  padding: 2px 8px;
  border-left: 1px solid var(--sb-line);
}

.sb-snapshot-item:first-child,
.sb-flow-item:first-child {
  padding-left: 0;
  border-left: 0;
}

.sb-snapshot-label,
.sb-flow-label {
  color: var(--sb-muted);
  font-size: 11px;
}

.sb-snapshot-value,
.sb-flow-value {
  margin-top: 5px;
  color: var(--sb-text);
  font-size: 16.5px;
  font-weight: 700;
  line-height: 1.15;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sb-snapshot-value small,
.sb-flow-value small {
  margin-left: 3px;
  color: var(--sb-muted);
  font-size: 10.5px;
  font-weight: 400;
}

.sb-snapshot-sub,
.sb-flow-sub {
  margin-top: 4px;
  color: var(--sb-muted);
  font-size: 10.5px;
}

.sb-snapshot-item--total .sb-snapshot-value {
  color: #245d9c;
}

.sb-area-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px 10px;
  margin: 0 2px 7px;
}

.sb-area-summary {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  color: var(--sb-muted);
  font-size: 12px;
}

.sb-area-summary > span + span::before {
  content: '·';
  margin-right: 8px;
  color: #b4c3d4;
}

.sb-area-summary__tight {
  color: var(--sb-warn);
  font-weight: 600;
}

.sb-area-summary__over {
  color: var(--sb-over);
  font-weight: 600;
}

.sb-area-link {
  margin-left: auto;
  font-size: 11.5px;
  white-space: nowrap;
}

.sb-area-list-card {
  overflow: hidden;
  margin-bottom: 10px;
}

.sb-area-table-wrap {
  overflow-x: auto;
}

.sb-area-table {
  width: 100%;
  min-width: 900px;
  table-layout: fixed;
  font-size: 12px;
}

.sb-area-table th {
  position: static;
  padding: 6px 10px;
  background: #f1f6fc;
  font-size: 11px;
}

.sb-area-table td {
  height: 30px;
  padding: 5px 10px;
}

.sb-area-table tbody tr:hover td {
  background: #f5f9ff;
}

.sb-area-table tbody tr:focus-visible {
  outline: 2px solid rgba(47, 111, 237, 0.38);
  outline-offset: -2px;
}

.sb-area-group {
  color: #4e6782;
  font-size: 11px;
  font-weight: 600;
  vertical-align: top;
  background: #f8fbfe;
  border-right: 1px solid var(--sb-line);
}

.sb-area-code {
  color: var(--sb-text);
  font-size: 12.5px;
  font-weight: 700;
}

.sb-area-table tbody tr:hover .sb-area-code {
  color: var(--sb-primary);
}

.sb-area-usage {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.sb-area-usage .sb-bar {
  flex: 0 1 160px;
  max-width: 160px;
  min-width: 64px;
  height: 7px;
}

.sb-area-usage__text {
  flex: 0 0 52px;
  color: var(--sb-text);
  font-size: 12px;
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
  color: #405b77;
  font-variant-numeric: tabular-nums;
}

.sb-area-table .sb-pill {
  height: 19px;
  padding: 0 7px;
  font-size: 10.5px;
}

.sb-detail-card,
.sb-balance-card {
  overflow: hidden;
  padding: 0;
}

.sb-detail-toolbar,
.sb-balance-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  padding: 9px 12px;
}

.sb-balance-toolbar {
  border-bottom: 1px solid var(--sb-line);
}

.sb-count-group {
  color: var(--sb-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sb-count-group b {
  color: var(--sb-text);
  font-weight: 600;
}

.sb-count-group.sb-neg b {
  color: var(--sb-over);
}

.sb-detail-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}

.sb-link-btn:disabled {
  opacity: 0.4;
  cursor: default;
  text-decoration: none;
}

.sb-table-wrap--flush {
  border-right: 0;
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
  min-width: 1330px;
}

.sb-balance-table {
  min-width: 1140px;
}

.sb-batch-table {
  min-width: 1480px;
}

.sb-col-left {
  text-align: left !important;
}

.sb-detail-table thead th {
  vertical-align: middle;
}

.sb-detail-table thead tr:first-child th {
  top: 0;
  height: 32px;
  background: #e7effa;
}

.sb-detail-table thead tr:first-child th[rowspan] {
  height: 64px;
}

.sb-detail-table thead tr.sb-detail-subhead-row th {
  top: 32px;
  height: 32px;
  background: #eff5fc;
}

.sb-product-cell {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.sb-product-name {
  max-width: 148px;
  overflow: hidden;
  color: var(--sb-text);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-product-color {
  max-width: 92px;
  overflow: hidden;
  color: var(--sb-muted);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-area-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 34px;
  height: 22px;
  padding: 0 6px;
  border: 1px solid #c3d5eb;
  border-radius: 5px;
  background: #f7fbff;
  color: #2c5483;
  font: inherit;
  font-size: 11.5px;
  font-weight: 700;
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
  border-color: #c3d5eb;
  background: #f7fbff;
  color: #2c5483;
}

.sb-table-empty {
  height: 160px;
  color: var(--sb-muted);
  font-size: 12.5px;
  text-align: center;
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
  justify-content: space-between;
  gap: 3px 14px;
  padding: 7px 12px;
  color: #7d92a8;
  font-size: 10.5px;
  line-height: 1.55;
}

.sb-name-grades {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 3px;
}

.sb-batch-no {
  color: var(--sb-text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.5px;
  white-space: nowrap;
}

.sb-batch-location {
  color: #43607d;
  font-size: 11px;
  white-space: nowrap;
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
