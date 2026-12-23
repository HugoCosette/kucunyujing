import { computed, reactive, ref, shallowRef } from 'vue'
import { defineStore } from 'pinia'
import { useInventoryStore } from './inventory'
import { usePurchaseStore } from './purchase'
import { useStockingConfigStore } from './stocking'
import { buildSlotBoardData } from '@/data/slotBoard'
import { loadSlotBoardSources } from '@/data/slotBoardSources'
import {
  PREVIEW_END_DATE,
  PREVIEW_ROLLS_PER_SLOT,
  PREVIEW_START_DATE,
  PREVIEW_TOTAL_CAPACITY,
} from '@/slotBoard/config'
import { simulateBatches } from '@/slotBoard/simulation'
import {
  aggregateSubWarehouseStats,
  applyPeriodFlows,
  buildBalanceView,
  collectBalanceOptions,
  computeAreaStats,
  computeGradeTabs,
  filterSpuRows,
  groupSpuRows,
  selectScopeRows,
  summarizeRows,
} from '@/slotBoard/engine'
import { businessDate as businessDateRef } from '@/utils/businessClock'

export const useSlotBoardStore = defineStore('slot-board', () => {
  const inventoryStore = useInventoryStore()
  const stockingStore = useStockingConfigStore()
  const purchaseStore = usePurchaseStore()

  const dataset = shallowRef(null)
  const loading = ref(false)
  const loaded = ref(false)
  const error = ref('')
  const view = ref('board')
  const areaCollapsed = ref(false)
  let latestSources = null

  const board = reactive({
    grade: 'ALL',
    warehouse: '',
    dateFrom: PREVIEW_START_DATE,
    dateTo: PREVIEW_END_DATE,
    search: '',
    area: '',
    warn: '',
  })

  // 库存结存视图独立筛选，不受库位总览的分级 / 仓库 / 流量区间影响。
  const balance = reactive({
    warehouse: '',
    name: '',
    color: '',
    mode: 'detail',
    search: '',
  })

  function rebuild() {
    const previousRangeEnd = dataset.value?.meta?.rangeEnd || ''
    const followedFullRange =
      !board.dateTo || !previousRangeEnd || board.dateTo === previousRangeEnd
    const next = buildSlotBoardData({
      items: inventoryStore.inventoryItems,
      salesSheet: inventoryStore.salesSheet,
      orderIndex: purchaseStore.orderIndex,
      inTransitIndex: inventoryStore.inTransitIndex,
      config: stockingStore.config,
      manualOverrides: stockingStore.manualOverrides,
      hiddenProductKeys: stockingStore.hiddenProductKeys,
      hiddenSkuKeys: stockingStore.hiddenSkuKeys,
      sourceDataDate: inventoryStore.dataDate,
      businessDate: businessDateRef.value,
      sources: latestSources,
    })
    dataset.value = next

    if (
      board.warehouse &&
      !next.warehouses.some((item) => item.id === board.warehouse && !item.disabled)
    ) {
      board.warehouse = ''
    }
    if (
      balance.warehouse &&
      !next.warehouses.some((item) => item.id === balance.warehouse && !item.disabled)
    ) {
      balance.warehouse = ''
    }
    if (
      board.grade !== 'ALL' &&
      board.grade !== 'ungraded' &&
      !next.gradeTiers.some((tier) => tier.key === board.grade)
    ) {
      board.grade = 'ALL'
    }
    if (!board.dateFrom || board.dateFrom < next.meta.rangeStart) {
      board.dateFrom = next.meta.rangeStart
    }
    if (!board.dateTo || board.dateTo > next.meta.rangeEnd || followedFullRange) {
      board.dateTo = next.meta.rangeEnd
    }
    if (board.dateFrom > board.dateTo) {
      board.dateFrom = next.meta.rangeStart
      board.dateTo = next.meta.rangeEnd
    }
    if (balance.name && !next.rows.some((row) => row.product === balance.name)) {
      balance.name = ''
    }
    const colorQuery = String(balance.color ?? '').trim().toLowerCase()
    if (
      colorQuery &&
      !next.rows.some((row) =>
        String(row.color ?? '').toLowerCase().includes(colorQuery),
      )
    ) {
      balance.color = ''
    }
    if (balance.mode === 'batch' && !next.capabilities.batchDetail) {
      balance.mode = 'detail'
    }
  }

  async function load() {
    if (loading.value) return false
    loading.value = true
    error.value = ''
    try {
      // 给页面一个渲染 loading 的机会，再同步构建 2 万级 SKU 的预览行。
      await new Promise((resolve) => setTimeout(resolve, 0))
      latestSources = await loadSlotBoardSources({
        sourceDataDate: inventoryStore.dataDate,
        dateFrom: PREVIEW_START_DATE,
        dateTo: inventoryStore.dataDate || PREVIEW_END_DATE,
      })
      rebuild()
      loaded.value = true
      return true
    } catch (cause) {
      error.value = cause?.message || String(cause)
      console.error('构建库位看板预览数据失败', cause)
      return false
    } finally {
      loading.value = false
    }
  }

  async function refresh() {
    if (loading.value) return false
    loading.value = true
    error.value = ''
    try {
      await new Promise((resolve) => setTimeout(resolve, 240))
      latestSources = await loadSlotBoardSources({
        sourceDataDate: inventoryStore.dataDate,
        dateFrom: PREVIEW_START_DATE,
        dateTo: inventoryStore.dataDate || PREVIEW_END_DATE,
      })
      rebuild()
      loaded.value = true
      return true
    } catch (cause) {
      error.value = cause?.message || String(cause)
      console.error('刷新库位看板预览数据失败', cause)
      return false
    } finally {
      loading.value = false
    }
  }

  function setView(nextView) {
    view.value = nextView === 'balance' ? 'balance' : 'board'
  }

  function setBoardWarehouse(warehouseId) {
    board.warehouse = String(warehouseId || '')
  }

  function setBoardDateRange(dateFrom, dateTo) {
    const start = String(dateFrom || '')
    const end = String(dateTo || '')
    if (!start || !end) return false
    const low = start <= end ? start : end
    const high = start <= end ? end : start
    const rangeStart = meta.value?.rangeStart || PREVIEW_START_DATE
    const rangeEnd = meta.value?.rangeEnd || PREVIEW_END_DATE
    board.dateFrom = low < rangeStart ? rangeStart : low
    board.dateTo = high > rangeEnd ? rangeEnd : high
    if (board.dateFrom > board.dateTo) {
      board.dateFrom = rangeStart
      board.dateTo = rangeEnd
    }
    return low !== start
  }

  function resetDetailFilters() {
    board.search = ''
    board.area = ''
    board.warn = ''
  }

  function resetBalanceFilters() {
    balance.warehouse = ''
    balance.name = ''
    balance.color = ''
    balance.mode = 'detail'
    balance.search = ''
  }

  const meta = computed(() => dataset.value?.meta ?? null)
  const capabilities = computed(
    () =>
      dataset.value?.capabilities ?? {
        areaPlan: '',
        stockLocations: '',
        stockRolls: '',
        inboundFlows: '',
        outboundFlows: '',
        returnRecords: '',
        batchDetail: false,
      },
  )
  const warehouses = computed(() => dataset.value?.warehouses ?? [])
  const gradeTiers = computed(() => dataset.value?.gradeTiers ?? [])
  const allRows = computed(() => dataset.value?.rows ?? [])
  const flowsBySku = computed(() => dataset.value?.flowsBySku ?? new Map())
  const totalCapacity = computed(
    () => Number(dataset.value?.totalCapacity) || PREVIEW_TOTAL_CAPACITY,
  )
  const rollsPerSlot = computed(
    () => Number(dataset.value?.rollsPerSlot) || PREVIEW_ROLLS_PER_SLOT,
  )
  const rollKgRules = computed(() => dataset.value?.rollKgRules ?? [])
  const fullAreaPlan = computed(() => dataset.value?.areaPlan ?? [])

  // 所选仓库没有模拟规划（福建 / 杭州）时，区域卡和明细都展示空态。
  const warehouseHasPlan = computed(
    () =>
      !board.warehouse ||
      fullAreaPlan.value.some((area) => area.warehouseId === board.warehouse),
  )
  const activeAreaPlan = computed(() =>
    warehouseHasPlan.value ? fullAreaPlan.value : [],
  )

  const gradeTabs = computed(() =>
    computeGradeTabs(allRows.value, gradeTiers.value, board.warehouse),
  )

  const periodRows = computed(() =>
    applyPeriodFlows(
      allRows.value,
      flowsBySku.value,
      board.dateFrom,
      board.dateTo,
      { rollsPerSlot: rollsPerSlot.value },
    ),
  )

  const scopeRows = computed(() =>
    selectScopeRows(periodRows.value, {
      grade: board.grade,
      warehouse: board.warehouse,
    }),
  )

  const scopeSpuCount = computed(
    () => new Set(scopeRows.value.map((row) => row.product)).size,
  )

  const summary = computed(() =>
    summarizeRows(scopeRows.value, totalCapacity.value),
  )

  const areaStats = computed(() =>
    computeAreaStats(scopeRows.value, activeAreaPlan.value, totalCapacity.value),
  )

  const areaStatByCode = computed(
    () => new Map(areaStats.value.map((stat) => [stat.areaCode, stat])),
  )

  // 分仓汇总：区域列表里点「分仓」单元格打开同一套区域抽屉，数字按分仓整体聚合。
  const subWarehouseStats = computed(() => aggregateSubWarehouseStats(areaStats.value))
  const subWarehouseStatByKey = computed(
    () => new Map(subWarehouseStats.value.map((stat) => [stat.subWarehouseKey, stat])),
  )

  const detailColorRows = computed(() =>
    board.area
      ? scopeRows.value.filter((row) => row.areaCode === board.area)
      : scopeRows.value,
  )

  const detailRows = computed(() =>
    filterSpuRows(
      groupSpuRows(detailColorRows.value, {
        totalCapacity: totalCapacity.value,
        areaRemainingByCode: new Map(
          areaStats.value.map((area) => [area.areaCode, area.remaining]),
        ),
      }),
      { search: board.search, warn: board.warn },
    ),
  )

  const detailSummary = computed(() =>
    summarizeRows(detailRows.value, totalCapacity.value),
  )

  const detailWarningCount = computed(
    () => detailRows.value.filter((row) => (row.warningCount || 0) > 0).length,
  )

  const detailAreaSummary = computed(() => {
    const codes = new Set()
    let remaining = 0
    for (const row of detailRows.value) {
      for (const code of row.areaCodes ?? []) {
        if (codes.has(code)) continue
        codes.add(code)
        remaining += areaStatByCode.value.get(code)?.remaining ?? 0
      }
    }
    return { count: codes.size, remaining }
  })

  const balanceOptions = computed(() => collectBalanceOptions(allRows.value))

  // 结存表的区域剩余沿用未筛选的全仓区域口径，不受结存视图自己的筛选影响。
  const fullAreaStats = computed(() =>
    computeAreaStats(allRows.value, fullAreaPlan.value, totalCapacity.value),
  )
  const fullAreaRemainingByCode = computed(
    () => new Map(fullAreaStats.value.map((stat) => [stat.areaCode, stat.remaining])),
  )

  const balanceView = computed(() =>
    buildBalanceView(allRows.value, balance, {
      areaRemainingByCode: fullAreaRemainingByCode.value,
      totalCapacity: totalCapacity.value,
      dataDate: meta.value?.rangeEnd || PREVIEW_END_DATE,
      batchDetail: capabilities.value.batchDetail,
      returnsBySku: dataset.value?.returnsBySku ?? new Map(),
      returnRecordsAvailable: capabilities.value.returnRecords === 'return-ledger',
    }),
  )

  // 颜色明细里的批次 / 回货记录：
  // 有回货表时显示真实历史回货记录；没有时才退回确定性模拟批次。
  function batchesOf(skuId) {
    const id = String(skuId ?? '')
    const base = dataset.value?.rowsBySku?.get(id)
    if (!base) return []
    if (dataset.value?.capabilities?.returnRecords === 'return-ledger') {
      return dataset.value?.returnsBySku?.get(id) ?? []
    }
    return simulateBatches(base, {
      dataDate: meta.value?.dataDate || PREVIEW_END_DATE,
    })
  }

  return {
    dataset,
    loading,
    loaded,
    error,
    view,
    areaCollapsed,
    board,
    balance,
    load,
    refresh,
    setView,
    setBoardWarehouse,
    setBoardDateRange,
    resetDetailFilters,
    resetBalanceFilters,
    batchesOf,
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
    periodRows,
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
    fullAreaStats,
    fullAreaRemainingByCode,
    balanceView,
  }
})
