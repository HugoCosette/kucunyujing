<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import {
  ElDialog,
  ElDropdown,
  ElDropdownItem,
  ElDropdownMenu,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElSelect,
  ElTooltip,
} from 'element-plus'
import PanelNavigation from '@/components/PanelNavigation.vue'
import OrderHistoryPanel from '@/components/OrderHistoryPanel.vue'
import SkuOrderEditor from '@/components/SkuOrderEditor.vue'
import { useInventoryStore } from '@/stores/inventory'
import { usePurchaseStore } from '@/stores/purchase'
import { schedulePlanPersist } from '@/data/persistence'
import { businessMonthKey, businessTodayKey } from '@/utils/businessClock'
import { MAIN_PANEL } from '@/data/panels'
import { buildOrderHistory, filterHistory } from '@/purchase/history'
import { exportOrderListWorkbook } from '@/purchase/historyExport'
import {
  categoryForSku,
  FILL_LOW_RATIO,
  fillTone,
  planOrderQuantity,
  quantityModeOf,
  resolveVatRule,
  vatRoundLabel,
} from '@/purchase'

// 采购下单页 = 两个子面板：下单面板（拆单 + 确认）与下单历史（查询 / 删除流水）。
// 列表直接由主面板的「需安排 > 0」派生：需安排就是"哪些 SKU 要下、下多少"的唯一来源。
// 分订单以唯一标识为键，重新导入后自动保留。
const inventoryStore = useInventoryStore()
const purchaseStore = usePurchaseStore()
const route = useRoute()

const activePanel = computed(() =>
  route.name === MAIN_PANEL.purchaseHistoryRouteName ? 'history' : 'order',
)

const keyword = ref('')
const onlyUnordered = ref(false)
const PURCHASE_ALL_CATEGORY_KEY = 'all'
const PURCHASE_UNCATEGORIZED_CATEGORY_KEY = 'uncategorized'
const selectedCategoryKey = ref(PURCHASE_ALL_CATEGORY_KEY)
const expandedSpuKeys = ref(new Set())
// 「未填单」筛选下正在编辑的那一行：带出建议单 / 点「添加分订单」后它就有了草稿，
// 不钉住会被筛选立刻刷掉（看起来像点一下就消失），选到别的行后才按已下单退出筛选。
const pinnedKey = ref(null)
const selectedKey = ref(null)

function purchaseCategoryKey(category) {
  const name = String(category ?? '').trim()
  return name ? `category:${name}` : PURCHASE_UNCATEGORIZED_CATEGORY_KEY
}

function spuGroupKey(categoryKey, product) {
  return JSON.stringify([categoryKey, String(product ?? '').trim()])
}

function revokeActionKey(scope, key) {
  return `revoke:${scope}:${String(key ?? '')}`
}

// 已确认订单导出：数据一律取自订单流水，不依赖左侧待下单列表——
// 单张确认后该 SKU 就从列表移走，从列表取数必然漏单。
// lastBatch 只记「这一次点确认」生成的批次，用于导出本次确认批次。
const lastBatch = ref(null)
const rangeExportVisible = ref(false)
const rangeExportStart = ref('')
const rangeExportEnd = ref('')
const rangeExportStatus = ref('active')

function todayKey() {
  return businessTodayKey()
}

// 公斤数统一带千分位：一屏里出现多个五位数时更容易对齐着读。
const kgFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
function fmtKg(value) {
  return kgFormat.format(Math.round((Number(value) || 0) * 100) / 100)
}

// 左列表「下单数量」= 这一刻已填分订单的实际公斤数，颜色与右侧进度条同一套口径
// （`src/purchase/fillTone.js`）：未下单灰、< 80% 黄、80% ~ 100% 绿、超一缸内绿、超过一缸红。
function statusOf(filledKg, plannedKg, perVatKg) {
  return { tone: fillTone(filledKg, plannedKg, perVatKg), label: fmtKg(filledKg) }
}

// SPU 月均条数合计：同一品名下全部 SKU 的月均条数之和，供 bandKey = spuMonthlyAvg 的缸规则使用。
const spuMonthlyTotals = computed(() => {
  const totals = new Map()
  for (const item of inventoryStore.inventoryItems) {
    const product = String(item.product ?? '').trim()
    const monthlyAvg = item.monthlyAvgCount
    if (!product || !Number.isFinite(monthlyAvg)) continue
    totals.set(product, (totals.get(product) ?? 0) + monthlyAvg)
  }
  return totals
})

// 下单列表 = 主面板「需安排 > 0」的 SKU：不再有单独的采购清单状态，
// 采纳 / 批量补货写下的需安排直接就是这张列表，确认下单或撤销清零后行自然消失。
const rows = computed(() =>
  inventoryStore.inventoryItems
    .filter((item) => Number(item.planned) > 0)
    .map((item) => {
      const skuId = String(item.skuId ?? '').trim()
      const planned = Number(item.planned) || 0
      const category = categoryForSku(purchaseStore.settings, skuId, item.treeCategory)
      const spuMonthlyAvg = spuMonthlyTotals.value.get(String(item.product ?? '').trim()) ?? null
      const rule = resolveVatRule(purchaseStore.settings, {
        product: item.product,
        category,
      })
      const entries = purchaseStore.orderEntries(skuId)
      const filled = entries.reduce((sum, one) => sum + (Number(one?.quantity) || 0), 0)
      // 建议下单量已按生效缸规则（SPU / 树形分类）换算（缸数 × 每缸公斤；取整档是四舍五入后的公斤数）。
      const suggestion = planOrderQuantity(planned, rule, {
        planned,
        monthlyAvgCount: item?.monthlyAvgCount,
        spuMonthlyAvg,
      })
      // 「一缸以内」按实际下单用的缸型判断：分订单里有快照就取最大的那档，没有就退回规则建议的缸型；
      // 取整档没有缸型，容差取取整步长（按十 10 公斤 / 按百 100 公斤）。
      const perVat = Math.max(
        Number(suggestion?.kgPerVat) || 0,
        entries.reduce((max, one) => Math.max(max, Number(one?.kgPerVat) || 0), 0),
      )
      return {
        id: item.id,
        key: item.id,
        skuId,
        product: item.product,
        color: item.color,
        treeCategory: category,
        planned,
        rule,
        entries,
        filled,
        perVat,
        status: statusOf(filled, planned, perVat),
        monthlyAvgCount: item.monthlyAvgCount,
        spuMonthlyAvg,
        suggestion,
      }
    }),
)

// 主面板「采纳 / 确认补货」跳过来时带 ?sku=唯一标识，直接落到这个 SKU 的明细。
const initialSkuId = String(route.query.sku ?? '').trim()
if (initialSkuId) {
  const target = rows.value.find((row) => row.skuId === initialSkuId)
  if (target) selectedKey.value = target.key
}

const searchFilteredRows = computed(() => {
  const text = keyword.value.trim().toLowerCase()
  return rows.value.filter((row) => {
    if (onlyUnordered.value && row.entries.length > 0 && row.key !== pinnedKey.value) return false
    if (!text) return true
    return (
      String(row.product ?? '').toLowerCase().includes(text) ||
      String(row.color ?? '').toLowerCase().includes(text) ||
      String(row.treeCategory ?? '').toLowerCase().includes(text)
    )
  })
})

const categoryCards = computed(() => {
  const namesByKey = new Map()
  for (const row of rows.value) {
    const name = String(row.treeCategory ?? '').trim()
    const key = purchaseCategoryKey(name)
    if (!namesByKey.has(key)) namesByKey.set(key, name)
  }

  const counts = new Map()
  for (const row of searchFilteredRows.value) {
    const key = purchaseCategoryKey(row.treeCategory)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  const categories = []
  const seen = new Set()
  for (const entry of purchaseStore.settings.treeCategories ?? []) {
    const name = String(entry?.name ?? '').trim()
    const key = purchaseCategoryKey(name)
    if (!name || !namesByKey.has(key) || seen.has(key)) continue
    seen.add(key)
    categories.push({ key, label: name, count: counts.get(key) ?? 0 })
  }

  for (const [key, name] of namesByKey) {
    if (!name || seen.has(key)) continue
    seen.add(key)
    categories.push({ key, label: name, count: counts.get(key) ?? 0 })
  }
  if (namesByKey.has(PURCHASE_UNCATEGORIZED_CATEGORY_KEY)) {
    categories.push({
      key: PURCHASE_UNCATEGORIZED_CATEGORY_KEY,
      label: '未分类',
      count: counts.get(PURCHASE_UNCATEGORIZED_CATEGORY_KEY) ?? 0,
    })
  }

  return [
    {
      key: PURCHASE_ALL_CATEGORY_KEY,
      label: '全部',
      count: searchFilteredRows.value.length,
    },
    ...categories,
  ]
})

watch(
  categoryCards,
  (cards) => {
    if (!cards.some((category) => category.key === selectedCategoryKey.value)) {
      selectedCategoryKey.value = PURCHASE_ALL_CATEGORY_KEY
    }
  },
  { immediate: true },
)

const filteredRows = computed(() =>
  searchFilteredRows.value.filter(
    (row) =>
      selectedCategoryKey.value === PURCHASE_ALL_CATEGORY_KEY ||
      purchaseCategoryKey(row.treeCategory) === selectedCategoryKey.value,
  ),
)

const selectedRow = computed(
  () => rows.value.find((row) => row.key === selectedKey.value) ?? null,
)

const groupedRows = computed(() => {
  const rowsByCategory = new Map()
  for (const row of filteredRows.value) {
    const categoryKey = purchaseCategoryKey(row.treeCategory)
    const categoryRows = rowsByCategory.get(categoryKey) ?? []
    categoryRows.push(row)
    rowsByCategory.set(categoryKey, categoryRows)
  }

  return categoryCards.value.slice(1).flatMap((category) => {
    const categoryRows = rowsByCategory.get(category.key) ?? []
    if (categoryRows.length === 0) return []

    const spusByProduct = new Map()
    for (const row of categoryRows) {
      const product = String(row.product ?? '').trim()
      let spu = spusByProduct.get(product)
      if (!spu) {
        spu = {
          key: spuGroupKey(category.key, product),
          product,
          rows: [],
        }
        spusByProduct.set(product, spu)
      }
      spu.rows.push(row)
    }

    const spus = [...spusByProduct.values()].map((spu) => ({
      ...spu,
      label: spu.product || '未命名品名',
      skuCount: spu.rows.length,
      revokeKey: revokeActionKey('spu', spu.key),
    }))

    return [
      {
        key: category.key,
        label: category.label,
        spuCount: spus.length,
        skuCount: categoryRows.length,
        rows: categoryRows,
        revokeKey: revokeActionKey('category', category.key),
        spus,
      },
    ]
  })
})

function isSpuExpanded(key) {
  return expandedSpuKeys.value.has(key)
}

function toggleSpu(key) {
  const next = new Set(expandedSpuKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expandedSpuKeys.value = next
  nextTick(syncPoLink)
}

watch(
  selectedKey,
  (key) => {
    if (key === null || key === undefined) return
    const row = filteredRows.value.find((item) => item.key === key)
    if (!row) return
    const groupKey = spuGroupKey(purchaseCategoryKey(row.treeCategory), row.product)
    if (expandedSpuKeys.value.has(groupKey)) return
    const next = new Set(expandedSpuKeys.value)
    next.add(groupKey)
    expandedSpuKeys.value = next
  },
  { immediate: true },
)

// 选择被筛选掉或清单被清空时，自动落到第一行，避免右侧显示上一张单。
// 只是被筛选挡住（SKU 还在清单里）时标记 autoSelected：这种情况不预填建议单，
// 否则一开「未填单」筛选就会把回落到的每一行都预填一遍、把它们逐条筛掉，连锁填满整张清单。
const autoSelected = ref(false)
watch(
  filteredRows,
  (list) => {
    if (list.some((row) => row.key === selectedKey.value)) return
    const previous = selectedKey.value
    const blockedByFilter = previous !== null && rows.value.some((row) => row.key === previous)
    autoSelected.value = blockedByFilter
    pinnedKey.value = null
    selectedKey.value = list[0]?.key ?? null
  },
  { immediate: true },
)

// 切「未填单」筛选时先取消钉住：当前行已填的话要落回第一条未填单的行（不预填建议单）；
// 不落回就不会触发上面的回落逻辑，筛选里会混着一条已下单的行。
function toggleUnordered() {
  onlyUnordered.value = !onlyUnordered.value
  pinnedKey.value = null
}

const entries = computed({
  get: () => (selectedRow.value ? purchaseStore.orderEntries(selectedRow.value.skuId) : []),
  set: (value) => {
    if (!selectedRow.value) return
    if (onlyUnordered.value) pinnedKey.value = selectedRow.value.key
    purchaseStore.setOrderEntries(selectedRow.value.skuId, value)
  },
})

// 顶部全局进度：按「已下单订单数 / 总订单数」算（一个 SKU 算一单），
// 填满 8 成 SKU 就是绿、不足就是黄（阈值与左列表「下单数量」的颜色线共用 `FILL_LOW_RATIO`）。
// 公斤合计只放 hover，条本身不再按公斤算 —— 单数进度才是"还剩几单没下"的那个数。
const progress = computed(() => {
  const total = rows.value.length
  const filled = rows.value.filter((row) => row.entries.length > 0).length
  const plannedKg = rows.value.reduce((sum, row) => sum + row.planned, 0)
  const filledKg = rows.value.reduce((sum, row) => sum + row.filled, 0)
  const ratio = total > 0 ? filled / total : 0
  return {
    total,
    filled,
    pending: total - filled,
    plannedKg,
    filledKg,
    tone: total === 0 ? 'idle' : ratio >= FILL_LOW_RATIO - 1e-6 ? 'ok' : 'low',
    pct: ratio * 100,
  }
})

// 右侧单 SKU 进度：一条读得懂的线，替代原来并排的五个短语（差额不再写字，颜色已经说明问题）。
const detail = computed(() => {
  const row = selectedRow.value
  if (!row) return null
  return {
    planned: row.planned,
    filled: row.filled,
    pct: row.planned > 0 ? Math.min(100, (row.filled / row.planned) * 100) : 0,
    tone: row.status.tone,
  }
})

const figureTooltip = computed(() => {
  const row = selectedRow.value
  if (!row) return null
  const suggestion = row.suggestion ?? {}
  const rounded = Number(suggestion.rounded) || 0
  const isRound = suggestion.action === 'round' && rounded > 0
  const hasVatSuggestion = !isRound && Number(suggestion.vatCount) > 0 && rounded > 0
  let vatSuggestion = ''
  if (isRound) {
    vatSuggestion = `${vatRoundLabel(suggestion.kgPerVat)} → ${fmtKg(rounded)} 公斤`
  } else if (hasVatSuggestion) {
    vatSuggestion = `${fmtKg(suggestion.vatCount)} 缸 × ${fmtKg(suggestion.kgPerVat)} 公斤 = ${fmtKg(rounded)} 公斤`
  }
  return {
    ratio: row.planned > 0 ? (row.filled / row.planned) * 100 : 0,
    ruleName: row.rule?.name || '未绑定',
    bandText: suggestion.bandText || '',
    vatSuggestion,
    warnings: suggestion.warnings ?? [],
  }
})

async function clearCurrentOrders() {
  if (!selectedRow.value) return
  try {
    await ElMessageBox.confirm(
      `确定清空「${selectedRow.value.product} ${selectedRow.value.color}」的全部分订单？`,
      '清空分订单',
      { type: 'warning', confirmButtonText: '清空', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  purchaseStore.clearOrderEntries(selectedRow.value.skuId)
  ElMessage.success('已清空该 SKU 的分订单')
}

// 撤销下单（确认前）：清空草稿，并把主面板该行的需安排清零、解除锁定。
// 列表按「需安排 > 0」派生，清零后这一行自然从下单面板消失。
function clearPlannedFor(skuId) {
  const item = inventoryStore.inventoryItems.find(
    (entry) => String(entry.skuId ?? '').trim() === skuId,
  )
  if (!item) return
  item.planned = 0
  delete inventoryStore.plannedUndoHistory[item.id]
}

async function revokeRowWithConfirm(row) {
  const label = `${row.product} ${row.color}`
  const hasOrdered = purchaseStore.orderEntries(row.skuId).length > 0
  try {
    await ElMessageBox.confirm(
      hasOrdered
        ? `确定撤销「${label}」？会清空它的全部分订单，并把需安排清零（回到主面板重新填写）。`
        : `确定撤销「${label}」？会把需安排清零（回到主面板重新填写）。`,
      '撤销下单',
      { type: 'warning', confirmButtonText: '撤销', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  revokeRowNow(row)
}

// 列表里的「撤销」不弹窗：第一次点变成「确认撤销」，再点一次才真撤销，
// 点别的地方（或切到别的行）自动取消，等于把二次确认做在按钮自己身上。
const revokingKey = ref(null)
const revokingGroup = ref(null)

function cancelRevokeConfirmation() {
  revokingKey.value = null
  revokingGroup.value = null
}

function requestRevoke(row, event) {
  event?.stopPropagation()
  if (revokingKey.value === row.key) {
    cancelRevokeConfirmation()
    revokeRowNow(row)
    return
  }
  revokingGroup.value = null
  revokingKey.value = row.key
}

function requestRevokeGroup(group, event) {
  event?.stopPropagation()
  if (revokingKey.value === group.revokeKey) {
    const pending = revokingGroup.value
    cancelRevokeConfirmation()
    revokeGroupNow(pending?.rows ?? group.rows, pending?.label ?? group.label)
    return
  }

  revokingKey.value = group.revokeKey
  revokingGroup.value = {
    label: group.label,
    rows: group.rows.map((row) => ({
      skuId: row.skuId,
      product: row.product,
      color: row.color,
    })),
  }
}

function revokeRowNow(row) {
  const label = `${row.product} ${row.color}`
  if (purchaseStore.orderEntries(row.skuId).length > 0) {
    purchaseStore.clearOrderEntries(row.skuId)
  }
  clearPlannedFor(row.skuId)
  schedulePlanPersist(inventoryStore)
  ElMessage.success(`已撤销「${label}」：需安排已清零`)
}

function revokeGroupNow(rows, label) {
  const targetsBySku = new Map()
  for (const row of rows ?? []) {
    const skuId = String(row.skuId ?? '').trim()
    if (skuId && !targetsBySku.has(skuId)) targetsBySku.set(skuId, row)
  }
  const targets = [...targetsBySku.entries()]
  if (targets.length === 0) return

  for (const [skuId] of targets) {
    if (purchaseStore.orderEntries(skuId).length > 0) {
      purchaseStore.clearOrderEntries(skuId)
    }
    clearPlannedFor(skuId)
  }
  schedulePlanPersist(inventoryStore)
  ElMessage.success(`已撤销「${label}」下当前显示的 ${targets.length} 个 SKU：需安排已清零`)
}

// 提交订单：草稿变成订单，主面板需安排清零并解锁；已下单由订单流水接管预计库存。
async function submitRows(targets) {
  const prepared = targets
    .map((row) => ({
      skuId: row.skuId,
      product: row.product,
      color: row.color,
      entries: purchaseStore.orderEntries(row.skuId),
    }))
    .filter((target) => target.entries.length > 0)
  if (prepared.length === 0) return null

  const result = await purchaseStore.submitOrders(prepared)
  if (!result.items.length) return result

  const submitted = new Set(result.items.map((item) => item.skuId))
  for (const skuId of submitted) clearPlannedFor(skuId)
  schedulePlanPersist(inventoryStore)
  void purchaseStore.flushOrders()
  lastBatch.value = {
    batchId: result.batchId,
    at: result.at,
    count: result.items.length,
  }
  return result
}

// 刚点「添加分订单」留下的空行不算已填，不能拦住整批提交。
function isEntryBlank(entry) {
  return (
    !String(entry?.factoryId ?? '').trim() &&
    !String(entry?.factoryName ?? '').trim() &&
    !String(entry?.assignee ?? '').trim() &&
    !(Number(entry?.quantity) > 0) &&
    !(Number(entry?.vatCount) > 0) &&
    !(Number(entry?.kgPerVat) > 0) &&
    !String(entry?.note ?? '').trim()
  )
}

// 单张分订单能不能成为订单：与 submitOrders 的跳过条件保持一致。
function isEntrySubmittable(entry) {
  const quantity = Number(entry?.quantity)
  const mode = quantityModeOf(entry)
  const orderQuantity = mode === 'kg' ? Math.round(quantity) : quantity
  const vatCount = Number(entry?.vatCount)
  const kgPerVat = Number(entry?.kgPerVat)
  return Boolean(
    orderQuantity > 0 &&
      (String(entry?.factoryId ?? '').trim() || String(entry?.factoryName ?? '').trim()) &&
      (mode !== 'vat' || (vatCount >= 1 && kgPerVat > 0)),
  )
}

// 下单已填：把所有已填分订单一次性提交，并立刻导出这一批的 Excel。
// 先在页面上整体校验，缺染厂 / 按缸缺缸数或缸型就整批停下，避免"填了却没进 Excel"。
async function submitFilledOrders() {
  const targets = rows.value
    .map((row) => ({ row, entries: row.entries.filter((entry) => !isEntryBlank(entry)) }))
    .filter(({ entries }) => entries.length > 0)
  if (targets.length === 0) {
    ElMessage.warning('还没有可提交的下单草稿')
    return
  }

  const incomplete = targets.filter(({ entries }) =>
    entries.some((entry) => !isEntrySubmittable(entry)),
  )
  if (incomplete.length) {
    const labels = incomplete.map(({ row }) => `${row.product} ${row.color}`).join('、')
    ElMessage.warning(`这些 SKU 还没填完：${labels}（需补染厂；按缸还需缸数和缸型）`)
    return
  }

  const result = await submitRows(targets.map(({ row }) => row))
  if (!result?.items.length) {
    ElMessage.warning('没有可提交的分订单，请检查染厂、下单量与缸数缸型')
    return
  }

  try {
    exportOrderListWorkbook(result.items, { scopeLabel: todayKey() })
  } catch (error) {
    console.error('Failed to export submitted orders', error)
    ElMessage.error(
      `已下单，但导出失败：${error instanceof Error ? error.message : '未知错误'}`,
    )
    return
  }
  ElMessage.success(`已下单 ${result.items.length} 张分订单，并已导出 Excel`)
}

// 已确认订单导出（三档：本次确认批次 / 今日 / 自定义日期范围）。
// 取数与筛选和下单历史页同一份（history），但导出只有一张「下单明细」表，
// 列就是采购实际要看的 9 项，不再附带批次汇总。
function exportConfirmedOrders({ from = '', to = '', status = 'active', batchId = '', scopeLabel = '' } = {}) {
  const history = buildOrderHistory(purchaseStore.orders?.orders ?? [])
  const { batches } = filterHistory(history, { from, to, status, batchId })
  const orders = batches.flatMap((batch) => batch.orders ?? [])
  if (!orders.length) {
    ElMessage.warning('这个范围里没有可导出的已确认订单')
    return null
  }
  try {
    const result = exportOrderListWorkbook(orders, { baseName: '已确认订单', scopeLabel })
    ElMessage.success(`已导出 ${result.orderCount} 张分订单`)
    return result
  } catch (error) {
    console.error('Failed to export confirmed orders', error)
    ElMessage.error(`导出失败：${error instanceof Error ? error.message : '未知错误'}`)
    return null
  }
}

// 「本次」= 最后一次点「下单已填」生成的那个批次，不含此前或之后确认的单。
function exportLastBatch() {
  if (!lastBatch.value) {
    ElMessage.warning('本次会话还没有确认过订单')
    return
  }
  exportConfirmedOrders({
    batchId: lastBatch.value.batchId,
    status: 'all',
    scopeLabel: '本次确认',
  })
}

function exportTodayOrders() {
  const day = todayKey()
  exportConfirmedOrders({ from: day, to: day, scopeLabel: day })
}

function openRangeExport() {
  if (!rangeExportStart.value) {
    // 默认「本业务月 1 号 ~ 业务日」：按下单时间戳（业务日）筛，不看系统日期
    rangeExportStart.value = `${businessMonthKey()}-01`
  }
  if (!rangeExportEnd.value) rangeExportEnd.value = todayKey()
  rangeExportVisible.value = true
}

function confirmRangeExport() {
  const from = String(rangeExportStart.value ?? '').trim()
  const to = String(rangeExportEnd.value ?? '').trim()
  if (from && to && from > to) {
    ElMessage.warning('开始日期不能晚于结束日期')
    return
  }
  const label = from && to && from === to ? from : `${from || '最早'}_${to || '最新'}`
  const result = exportConfirmedOrders({ from, to, status: rangeExportStatus.value, scopeLabel: label })
  if (result) rangeExportVisible.value = false
}

function handleExportCommand(command) {
  if (command === 'last') exportLastBatch()
  else if (command === 'today') exportTodayOrders()
  else if (command === 'range') openRangeExport()
}

function selectRow(row) {
  autoSelected.value = false
  if (onlyUnordered.value) pinnedKey.value = row.key
  if (selectedKey.value === row.key) return

  selectionAnimationId.value += 1
  selectionAnimating.value = true
  if (selectionAnimationTimer) window.clearTimeout(selectionAnimationTimer)
  selectionAnimationTimer = window.setTimeout(() => {
    selectionAnimating.value = false
    selectionAnimationTimer = null
  }, 720)
  activeRowEl.value = null
  linkStyle.value = null
  selectionBarStyle.value = null
  selectedKey.value = row.key
}

// 左侧选中行 → 右侧明细之间的连接件：高度取面板高度的 1/4，窄口始终对准选中行，
// 两边都夹在框内（贴边时改开口偏移，而不是把扇形顶出去）。量不到就隐藏，绝不硬画。
const layoutEl = ref(null)
const activeRowEl = ref(null)
const linkStyle = ref(null)
const selectionBarStyle = ref(null)
const selectionAnimating = ref(false)
const selectionAnimationId = ref(0)
let selectionAnimationTimer = null

function setRowRef(key, el) {
  if (el && key === selectedKey.value) activeRowEl.value = el
}

function syncPoLink() {
  const layout = layoutEl.value
  const row = activeRowEl.value
  if (!layout || !row || !row.isConnected) {
    linkStyle.value = null
    selectionBarStyle.value = null
    return
  }

  const layoutRect = layout.getBoundingClientRect()
  if (layoutRect.height < 60) {
    linkStyle.value = null
    selectionBarStyle.value = null
    return
  }

  const listPanel = layout.querySelector('.po-panel--list')
  const detailPanel = layout.querySelector('.po-panel--detail')
  if (!listPanel || !detailPanel) {
    linkStyle.value = null
    selectionBarStyle.value = null
    return
  }

  const listRect = listPanel.getBoundingClientRect()
  const detailRect = detailPanel.getBoundingClientRect()
  const rowRect = row.getBoundingClientRect()
  const rowHeight = Math.round(rowRect.height) || 32
  selectionBarStyle.value = {
    left: `${Math.round(listRect.left - layoutRect.left)}px`,
    width: `${Math.round(listRect.width)}px`,
    top: `${Math.round(rowRect.top - layoutRect.top)}px`,
    height: `${rowHeight}px`,
  }
  const height = Math.round(layoutRect.height / 4)
  const center = rowRect.top - layoutRect.top + rowHeight / 2

  let top = Math.round(center - height / 2)
  top = Math.max(0, Math.min(top, Math.round(layoutRect.height - height)))
  const openCenter = Math.max(0, Math.min(Math.round(center - top), height))
  const half = rowHeight / 2

  linkStyle.value = {
    left: `${Math.round(listRect.right - layoutRect.left)}px`,
    width: `${Math.max(8, Math.round(detailRect.left - listRect.right) + 1)}px`,
    top: `${top}px`,
    height: `${height}px`,
    clipPath: `polygon(0 ${Math.max(0, openCenter - half)}px, 100% 0, 100% 100%, 0 ${Math.min(
      height,
      openCenter + half,
    )}px)`,
  }
}

watch([selectedKey, activePanel, filteredRows], () =>
  nextTick(() => {
    activeRowEl.value?.scrollIntoView({ block: 'nearest' })
    syncPoLink()
  }),
)

// 点了撤销按钮以外的地方就取消「确认撤销」待确认状态。
function handleDocumentClick(event) {
  if (!revokingKey.value) return
  if (event.target?.closest?.('.po-mini__revoke')) return
  cancelRevokeConfirmation()
}

onMounted(() => {
  window.addEventListener('resize', syncPoLink)
  document.addEventListener('click', handleDocumentClick)
  nextTick(() => {
    syncPoLink()
    // 从主面板跳过来时选中的行可能不在可视区（列表按库存行顺序，行数多时排在后面），
    // 滚到看得见的位置；本来就可见时 nearest 不会动，直接打开面板也不会跳一下。
    activeRowEl.value?.scrollIntoView({ block: 'nearest' })
  })
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', syncPoLink)
  document.removeEventListener('click', handleDocumentClick)
  if (selectionAnimationTimer) window.clearTimeout(selectionAnimationTimer)
})

// 标题栏只留 ⋯ 菜单：「添加分订单」在表格底部那一行已经有了，
// 而且进面板会自动带一张建议单，上面再放一次是重复入口；提交统一走左下角「下单已填」。
function handleDetailMenu(command) {
  if (command === 'clear') void clearCurrentOrders()
  if (command === 'revoke' && selectedRow.value) void revokeRowWithConfirm(selectedRow.value)
}

// 颜色规则不画图例，悬停在数字 / 进度条上直接读（口径实现在 src/purchase/fillTone.js）。
const toneRuleTitle =
  '颜色规则：未下单灰 · 不足 80% 黄 · 80% ~ 100% 绿 · 超出但在一缸以内绿 · 超过一缸红（一缸 = 该 SKU 的缸型）'

// 顶部那条按单数：8 成 SKU 填了单就绿，公斤合计放这里看。
const progressTitle = computed(() => {
  const one = progress.value
  return `填满 8 成 SKU 即为绿（当前 ${one.filled}/${one.total}）· 公斤合计 ${fmtKg(one.filledKg)} / ${fmtKg(one.plannedKg)}`
})
</script>

<template>
  <main class="purchase-page">
    <PanelNavigation />

    <!-- 页面标题「采购下单」不再单独占一行（顶部导航已经有入口），子面板 tab 直接接在导航下 -->
    <!-- 子面板切换：下单面板（拆单 + 确认）/ 下单历史（查询 / 删除流水） -->
    <div class="purchase-head">
      <nav class="purchase-tabs" aria-label="采购下单子面板">
        <RouterLink
          class="purchase-tabs__item"
          :class="{ 'is-active': activePanel === 'order' }"
          :to="{ name: MAIN_PANEL.purchaseRouteName }"
        >
          {{ MAIN_PANEL.purchaseOrderTabLabel }}
        </RouterLink>
        <RouterLink
          class="purchase-tabs__item"
          :class="{ 'is-active': activePanel === 'history' }"
          :to="{ name: MAIN_PANEL.purchaseHistoryRouteName }"
        >
          {{ MAIN_PANEL.purchaseHistoryTabLabel }}
        </RouterLink>
      </nav>
      <!-- 已确认订单的导出入口放在页头：确认完的单会从左列表消失，列表空了也要能导出 -->
      <div v-if="activePanel === 'order'" class="purchase-head__actions">
        <ElDropdown trigger="click" placement="bottom-end" @command="handleExportCommand">
          <button
            type="button"
            class="btn btn--sm"
            title="导出已确认订单（本次确认批次 / 今日 / 自定义日期范围）"
          >
            导出订单
          </button>
          <template #dropdown>
            <ElDropdownMenu>
              <ElDropdownItem command="last" :disabled="!lastBatch">
                {{
                  lastBatch
                    ? `本次确认批次（${lastBatch.count} 张）`
                    : '本次确认批次（本次会话还没有）'
                }}
              </ElDropdownItem>
              <ElDropdownItem command="today">今日已确认订单</ElDropdownItem>
              <ElDropdownItem command="range">选择日期范围…</ElDropdownItem>
            </ElDropdownMenu>
          </template>
        </ElDropdown>
      </div>
    </div>

    <template v-if="activePanel === 'order'">
      <div v-if="rows.length === 0" class="purchase-empty">
        <p>还没有待下单的 SKU。</p>
        <p>回到需求表勾选 SKU 点「采纳」或者多选SKU后点「确认补货」</p>
        <RouterLink class="purchase-empty__link" to="/">返回需求表</RouterLink>
      </div>

      <div v-else ref="layoutEl" class="po-layout">
        <div
          v-if="selectionAnimating && selectionBarStyle"
          :key="`bar-${selectionAnimationId}`"
          class="po-selection-bar"
          :style="selectionBarStyle"
          aria-hidden="true"
        ></div>
        <div
          v-if="linkStyle"
          :key="`link-${selectionAnimationId}`"
          class="po-link"
          :class="{ 'is-animating': selectionAnimating }"
          :style="linkStyle"
          aria-hidden="true"
        ></div>

        <!-- 左：下单列表 -->
        <section class="po-panel po-panel--list">
          <!-- 总进度（单数）就在标题行：9/9 紧跟「下单列表」，进度条撑满整行剩余宽度 -->
          <div class="po-panel__head">
            <span class="po-panel__title">下单列表</span>
            <span class="po-head-progress" :title="progressTitle">
              <b :class="`is-${progress.tone}`">{{ progress.filled }} / {{ progress.total }}</b> 单
              <span class="po-head-progress__track" :class="`is-${progress.tone}`">
                <i :style="{ width: `${progress.pct.toFixed(1)}%` }"></i>
              </span>
            </span>
          </div>
          <div class="po-tools">
            <label class="po-search">
              <svg
                viewBox="0 0 14 14"
                width="12"
                height="12"
                fill="none"
                stroke="currentColor"
                stroke-width="1.3"
                aria-hidden="true"
              >
                <circle cx="6.2" cy="6.2" r="4.2" />
                <path d="M9.4 9.4 12.2 12.2" stroke-linecap="round" />
              </svg>
              <input v-model="keyword" placeholder="搜索品名 / 颜色" aria-label="搜索品名或颜色" />
            </label>
            <!-- 「未填单」既是筛选也是计数，比一个光秃秃的复选框信息量大 -->
            <button
              type="button"
              class="po-filter"
              :aria-pressed="onlyUnordered"
              @click="toggleUnordered"
            >
              未填单
              <b>{{ progress.pending }}</b>
            </button>
          </div>
          <div class="po-category-filter" role="group" aria-label="按树形分类筛选">
            <button
              v-for="category in categoryCards"
              :key="category.key"
              type="button"
              class="po-category-card"
              :class="{ 'is-active': selectedCategoryKey === category.key }"
              :aria-pressed="selectedCategoryKey === category.key"
              :title="`${category.label} · ${category.count} 个待下单 SKU`"
              @click="selectedCategoryKey = category.key"
            >
              <span>{{ category.label }}</span>
              <b>{{ category.count }}</b>
            </button>
          </div>
          <div class="po-list__scroll" @scroll="syncPoLink">
            <table class="po-mini">
              <colgroup>
                <col />
                <col style="width: 86px" />
                <col style="width: 92px" />
                <col style="width: 70px" />
              </colgroup>
              <thead>
                <tr>
                  <th>SKU / 颜色</th>
                  <th class="is-num">需安排 (kg)</th>
                  <th class="is-num">下单量 (kg)</th>
                  <th class="is-op">操作</th>
                </tr>
              </thead>
              <tbody>
                <template v-for="category in groupedRows" :key="category.key">
                  <tr class="po-mini__category">
                    <td class="po-mini__category-name">
                      <strong :title="category.label">{{ category.label }}</strong>
                    </td>
                    <td class="is-num po-mini__category-count">{{ category.spuCount }}·SPU</td>
                    <td></td>
                    <td class="is-op">
                      <button
                        type="button"
                        class="po-mini__revoke"
                        :class="{ 'is-confirming': revokingKey === category.revokeKey }"
                        :title="
                          revokingKey === category.revokeKey
                            ? '再点一次撤销此分类下当前显示的 SKU'
                            : '撤销此分类下当前显示的 SKU（需再点一次确认）'
                        "
                        :aria-label="
                          revokingKey === category.revokeKey
                            ? `确认撤销分类 ${category.label}`
                            : `撤销分类 ${category.label}`
                        "
                        @click.stop="requestRevokeGroup(category, $event)"
                      >
                        {{ revokingKey === category.revokeKey ? '确认撤销' : '撤销' }}
                      </button>
                    </td>
                  </tr>
                  <template v-for="spu in category.spus" :key="spu.key">
                    <tr class="po-mini__spu">
                      <td class="po-mini__spu-name">
                        <button
                          type="button"
                          class="po-mini__spu-toggle"
                          :aria-expanded="isSpuExpanded(spu.key)"
                          :title="spu.label"
                          @click="toggleSpu(spu.key)"
                        >
                          <svg
                            class="po-mini__spu-chevron"
                            viewBox="0 0 12 12"
                            width="12"
                            height="12"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1.5"
                            aria-hidden="true"
                          >
                            <path d="m4 2.5 3.5 3.5L4 9.5" stroke-linecap="round" stroke-linejoin="round" />
                          </svg>
                          <strong>{{ spu.label }}</strong>
                        </button>
                      </td>
                      <td class="is-num po-mini__spu-count">{{ spu.skuCount }}·SKU</td>
                      <td></td>
                      <td class="is-op">
                        <button
                          type="button"
                          class="po-mini__revoke"
                          :class="{ 'is-confirming': revokingKey === spu.revokeKey }"
                          :title="
                            revokingKey === spu.revokeKey
                              ? '再点一次撤销此SPU下当前显示的 SKU'
                              : '撤销此SPU下当前显示的 SKU（需再点一次确认）'
                          "
                          :aria-label="
                            revokingKey === spu.revokeKey
                              ? `确认撤销SPU ${spu.label}`
                              : `撤销SPU ${spu.label}`
                          "
                          @click.stop="requestRevokeGroup(spu, $event)"
                        >
                          {{ revokingKey === spu.revokeKey ? '确认撤销' : '撤销' }}
                        </button>
                      </td>
                    </tr>
                    <template v-if="isSpuExpanded(spu.key)">
                      <tr
                        v-for="row in spu.rows"
                        :key="row.key"
                        :ref="(el) => setRowRef(row.key, el)"
                        :class="{ 'is-active': row.key === selectedKey }"
                        @click="selectRow(row)"
                      >
                        <td
                          class="po-mini__sku"
                          :title="`${row.product || '未命名品名'} · ${row.color || '未命名颜色'}`"
                        >
                          {{ row.color || '未命名颜色' }}
                        </td>
                        <td class="is-num">{{ fmtKg(row.planned) }}</td>
                        <!-- 「下单量」显示这一刻已填分订单的实际公斤数，颜色标出下够了没 -->
                        <td class="is-num" :title="toneRuleTitle">
                          <span class="po-mini__qty" :class="`is-${row.status.tone}`">
                            {{ row.status.label }}
                          </span>
                        </td>
                        <!-- 撤销常驻在行上：右边 ⋯ 菜单里也有同一个动作，但藏起来就没人找得到 -->
                        <td class="is-op">
                          <button
                            type="button"
                            class="po-mini__revoke"
                            :class="{ 'is-confirming': revokingKey === row.key }"
                            :title="
                              revokingKey === row.key
                                ? '再点一次就把需安排清零、加入的 SKU 从下单面板移出'
                                : '撤销这个 SKU（需再点一次确认）'
                            "
                            @click.stop="requestRevoke(row, $event)"
                          >
                            {{ revokingKey === row.key ? '确认撤销' : '撤销' }}
                          </button>
                        </td>
                      </tr>
                    </template>
                  </template>
                </template>
              </tbody>
            </table>
            <p v-if="filteredRows.length === 0" class="po-empty">没有匹配的 SKU</p>
          </div>
          <!-- 只有填了分订单才出现：没东西可确认时不占版面（单数进度已经在标题行） -->
          <div v-if="progress.filled > 0" class="po-list__foot">
            <button
              type="button"
              class="btn btn--primary btn--sm"
              title="把所有已填的分订单一次性提交，并导出 Excel"
              @click="submitFilledOrders"
            >
              下单已填
            </button>
          </div>
        </section>

        <!-- 右：该 SKU 的分订单 -->
        <section class="po-panel po-panel--detail">
          <template v-if="selectedRow">
            <div class="po-panel__head">
              <h2 class="po-detail__title" :title="`${selectedRow.product} · ${selectedRow.color}`">
                {{ selectedRow.product }} · {{ selectedRow.color }}
              </h2>
              <span class="tag tag--muted">{{ selectedRow.treeCategory || '树形分类未维护' }}</span>
              <span class="po-panel__spacer"></span>
              <ElDropdown trigger="click" placement="bottom-end" @command="handleDetailMenu">
                <button type="button" class="po-more" aria-label="更多操作">
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
                    <circle cx="3.2" cy="8" r="1.2" />
                    <circle cx="8" cy="8" r="1.2" />
                    <circle cx="12.8" cy="8" r="1.2" />
                  </svg>
                </button>
                <template #dropdown>
                  <ElDropdownMenu>
                    <ElDropdownItem command="clear" :disabled="selectedRow.entries.length === 0">
                      清空分订单
                    </ElDropdownItem>
                    <ElDropdownItem command="revoke" divided>
                      撤销这个 SKU（需安排清零）
                    </ElDropdownItem>
                  </ElDropdownMenu>
                </template>
              </ElDropdown>
            </div>

            <!-- 单 SKU 进度：缸规则与颜色说明集中在进度条悬浮提示中 -->
            <div class="po-figure">
              <span class="po-figure__lead">
                已下单 <b :class="`is-${detail.tone}`">{{ fmtKg(detail.filled) }}</b> /
                {{ fmtKg(detail.planned) }} 公斤
              </span>
              <ElTooltip
                placement="top"
                effect="light"
                :show-after="120"
                popper-class="po-progress-tooltip"
              >
                <template #content>
                  <div v-if="figureTooltip" class="po-progress-tip">
                    <section class="po-progress-tip__section">
                      <h3>下单进度</h3>
                      <div class="po-progress-tip__row">
                        <span>完成比例</span>
                        <strong>{{ figureTooltip.ratio.toFixed(1) }}%</strong>
                      </div>
                    </section>
                    <section class="po-progress-tip__section">
                      <h3>缸规则</h3>
                      <div class="po-progress-tip__row">
                        <span>适用规则</span>
                        <span>{{ figureTooltip.ruleName }}</span>
                      </div>
                      <div v-if="figureTooltip.bandText" class="po-progress-tip__row">
                        <span>命中区间</span>
                        <span>{{ figureTooltip.bandText }}</span>
                      </div>
                      <div v-if="figureTooltip.vatSuggestion" class="po-progress-tip__row">
                        <span>建议下单</span>
                        <span>{{ figureTooltip.vatSuggestion }}</span>
                      </div>
                      <p
                        v-for="warning in figureTooltip.warnings"
                        :key="warning"
                        class="po-progress-tip__warning"
                      >
                        {{ warning }}
                      </p>
                    </section>
                    <section class="po-progress-tip__section">
                      <h3>颜色说明</h3>
                      <div class="po-progress-tip__row">
                        <span>未下单</span><span>灰色</span>
                      </div>
                      <div class="po-progress-tip__row">
                        <span>不足 80%</span><span>黄色</span>
                      </div>
                      <div class="po-progress-tip__row">
                        <span>80% ~ 100%</span><span>绿色</span>
                      </div>
                      <div class="po-progress-tip__row">
                        <span>超出需安排</span><span>一缸以内绿色，超过一缸红色</span>
                      </div>
                    </section>
                  </div>
                </template>
                <span class="po-figure__track" :class="`is-${detail.tone}`">
                  <i :style="{ width: `${detail.pct.toFixed(1)}%` }"></i>
                </span>
              </ElTooltip>
            </div>

            <div class="po-order__scroll">
              <SkuOrderEditor
                v-model="entries"
                :item="selectedRow"
                :auto-seed="!autoSelected"
                variant="panel"
              />
            </div>
          </template>
          <p v-else class="po-empty">左侧选择一个 SKU 开始下单</p>
        </section>
      </div>

      <!-- 已确认订单按日期范围导出：筛选与下单历史同一套，表格统一为单张「下单明细」 -->
      <ElDialog
        v-model="rangeExportVisible"
        title="导出已确认订单"
        width="min(420px, calc(100vw - 32px))"
        append-to-body
        align-center
      >
        <div class="po-export-dialog">
          <label class="po-export-dialog__row">
            <span>开始日期</span>
            <input v-model="rangeExportStart" class="input" type="date" />
          </label>
          <label class="po-export-dialog__row">
            <span>结束日期</span>
            <input v-model="rangeExportEnd" class="input" type="date" />
          </label>
          <label class="po-export-dialog__row">
            <span>订单状态</span>
            <ElSelect v-model="rangeExportStatus" size="small" class="po-export-dialog__select">
              <ElOption label="有效单" value="active" />
              <ElOption label="已作废" value="cancelled" />
              <ElOption label="全部状态" value="all" />
            </ElSelect>
          </label>
          <p class="po-export-dialog__hint">
            按确认时间（本地日期，含起止两天）导出；确认后已从左侧列表移走的订单也会包含在内。
          </p>
        </div>
        <template #footer>
          <button type="button" class="btn btn--sm" @click="rangeExportVisible = false">取消</button>
          <button type="button" class="btn btn--sm btn--primary" @click="confirmRangeExport">
            导出
          </button>
        </template>
      </ElDialog>
    </template>

    <OrderHistoryPanel v-else />
  </main>
</template>

<style scoped>
.purchase-page {
  display: flex;
  flex-direction: column;
  height: 100vh;
  min-width: 900px;
  padding: 8px 14px 12px;
  color: var(--industrial-text);
}

/* ---------- 左面板标题行：标题 + 单数进度（条撑满整行） ---------- */
.po-head-progress {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: 7px;
  min-width: 0;
  color: var(--industrial-muted);
  font-size: 11.5px;
  white-space: nowrap;
}

.po-head-progress b {
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--industrial-muted);
}

.po-head-progress b.is-low {
  color: var(--industrial-replenish);
}

.po-head-progress b.is-ok {
  color: var(--industrial-normal);
}

.po-head-progress b.is-idle {
  color: #a9b4bb;
}

.po-head-progress__track {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  height: 6px;
  overflow: hidden;
  border-radius: 999px;
  background: #dde5e9;
}

.po-head-progress__track i {
  position: absolute;
  inset: 0 auto 0 0;
  display: block;
  border-radius: 999px;
  background: #c3ced4;
  transition: width 0.2s ease;
}

.po-head-progress__track.is-low i {
  background: var(--industrial-replenish);
}

.po-head-progress__track.is-ok i {
  background: var(--industrial-normal);
}

/* 子面板标签：比顶部导航轻一级，只在本页内切换 */
.purchase-head {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--industrial-grid);
}

.purchase-head .purchase-tabs {
  margin-bottom: -1px;
  border-bottom: 0;
}

.purchase-head__actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
  margin-right: 2px;
  margin-bottom: 4px;
  margin-left: auto;
}

.purchase-tabs {
  display: flex;
  gap: 2px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--industrial-grid);
}

.purchase-tabs__item {
  display: inline-flex;
  align-items: center;
  height: 28px;
  padding: 0 14px;
  border-bottom: 2px solid transparent;
  color: var(--industrial-muted);
  font-size: 13px;
  text-decoration: none;
}

.purchase-tabs__item:hover {
  color: var(--industrial-primary);
}

.purchase-tabs__item.is-active {
  border-bottom-color: var(--industrial-primary);
  color: var(--industrial-primary);
  font-weight: 600;
}

/* ---------- 两栏骨架 ---------- */
.po-layout {
  position: relative;
  display: grid;
  overflow: hidden;
  grid-template-columns: 460px minmax(0, 1fr);
  gap: 24px;
  flex: 1 1 auto;
  min-height: 0;
}

.po-selection-bar {
  position: absolute;
  z-index: 2;
  background: rgb(63 113 141 / 11%);
  pointer-events: none;
  transform: scaleX(0);
  transform-origin: left center;
  animation: po-selection-sweep 280ms ease-out both;
}

/* 连接件：从左侧选中行「开口」流向右侧明细，位置与开口由 syncPoLink() 实测后覆盖，
   配色从标签端（深）到面板端（浅）渐隐，末端与面板自然融合 */
.po-link {
  position: absolute;
  z-index: 3;
  background: linear-gradient(
    90deg,
    rgba(63, 113, 141, 0.72) 0%,
    rgba(63, 113, 141, 0.64) 12%,
    rgba(63, 113, 141, 0.5) 25%,
    rgba(63, 113, 141, 0.34) 40%,
    rgba(63, 113, 141, 0.21) 55%,
    rgba(63, 113, 141, 0.11) 72%,
    rgba(63, 113, 141, 0.04) 88%,
    rgba(63, 113, 141, 0) 100%
  );
  pointer-events: none;
}

.po-link.is-animating {
  transform: scaleX(0);
  transform-origin: left center;
  animation: po-link-expand 360ms cubic-bezier(0.2, 0.7, 0.25, 1) 280ms both;
}

@keyframes po-selection-sweep {
  0% {
    opacity: 0;
    transform: scaleX(0);
  }
  12% {
    opacity: 1;
  }
  82% {
    opacity: 0.72;
  }
  100% {
    opacity: 0;
    transform: scaleX(1);
  }
}

@keyframes po-link-expand {
  from {
    opacity: 0.25;
    transform: scaleX(0);
  }
  to {
    opacity: 1;
    transform: scaleX(1);
  }
}

/* 扇形撞到右侧面板的左框线时，把这一段框线擦掉，接缝才不留色差 */
.po-link::after {
  content: '';
  position: absolute;
  top: 0;
  right: 0;
  width: 1px;
  height: 100%;
  background: linear-gradient(
    to bottom,
    rgba(245, 247, 248, 0) 0%,
    var(--industrial-surface) 22%,
    var(--industrial-surface) 78%,
    rgba(245, 247, 248, 0) 100%
  );
  pointer-events: none;
}

@media (prefers-reduced-motion: reduce) {
  .po-selection-bar {
    display: none;
  }

  .po-link.is-animating {
    animation: none;
    opacity: 1;
    transform: none;
  }
}

.po-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  border: 1px solid var(--industrial-grid);
  border-radius: 3px;
  background: var(--industrial-surface);
}

.po-panel__head {
  display: flex;
  flex: none;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 10px;
  border-bottom: 1px solid var(--industrial-grid);
  background: var(--industrial-header);
}

.po-panel__title {
  flex: none;
  font-size: 13px;
  font-weight: 600;
}

.po-panel__spacer {
  margin-left: auto;
}

/* ---------- 左：搜索 + 分类与未填单筛选 ---------- */
.po-tools {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--industrial-grid-light);
}

.po-search {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: 5px;
  min-width: 0;
  height: 26px;
  padding: 0 7px;
  border: 1px solid var(--industrial-grid);
  border-radius: 3px;
  background: #fff;
  color: var(--industrial-muted);
  cursor: text;
}

.po-search:focus-within {
  border-color: var(--industrial-primary);
}

.po-search input {
  flex: 1 1 auto;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: 0;
  background: none;
  color: var(--industrial-text);
  font: inherit;
  font-size: 12px;
  outline: none;
}

.po-search input::placeholder {
  color: #a9b4bb;
}

.po-filter {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--industrial-grid);
  border-radius: 3px;
  background: var(--industrial-surface);
  color: var(--industrial-muted);
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}

.po-filter b {
  color: var(--industrial-replenish);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.po-filter:hover {
  border-color: var(--industrial-replenish);
  color: var(--industrial-text);
}

.po-filter[aria-pressed='true'] {
  border-color: var(--industrial-replenish);
  background: #fbf3e4;
  color: #8a6a2f;
}

.po-category-filter {
  display: flex;
  flex: none;
  gap: 6px;
  max-width: 100%;
  padding: 6px 8px;
  overflow-x: auto;
  border-bottom: 1px solid var(--industrial-grid-light);
  scrollbar-width: thin;
}

.po-category-card {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 6px;
  max-width: 190px;
  height: 26px;
  padding: 0 8px;
  overflow: hidden;
  border: 1px solid var(--industrial-grid);
  border-radius: 3px;
  background: #fff;
  color: var(--industrial-muted);
  font: inherit;
  font-size: 11.5px;
  white-space: nowrap;
  cursor: pointer;
}

.po-category-card > span {
  overflow: hidden;
  text-overflow: ellipsis;
}

.po-category-card b {
  flex: none;
  color: var(--industrial-muted);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.po-category-card:hover {
  border-color: var(--industrial-primary);
  color: var(--industrial-text);
}

.po-category-card.is-active {
  border-color: var(--industrial-primary);
  background: #e8f0f4;
  color: var(--industrial-primary);
  font-weight: 600;
}

.po-category-card.is-active b {
  color: var(--industrial-primary);
}

/* ---------- 「导出已确认订单」日期范围弹窗 ---------- */
.po-export-dialog {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.po-export-dialog__row {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--industrial-muted);
  font-size: 12px;
}

.po-export-dialog__row > span {
  flex: none;
  width: 56px;
}

.po-export-dialog__row .input {
  width: 150px;
}

.po-export-dialog__select {
  width: 132px;
}

.po-export-dialog__hint {
  margin: 2px 0 0;
  color: var(--industrial-muted);
  font-size: 11px;
  line-height: 1.5;
}

.po-list__scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}

/* 左面板底部：只有填了分订单才出现，避免空按钮常驻 */
.po-list__foot {
  display: flex;
  flex: none;
  align-items: center;
  gap: 8px;
  height: 38px;
  padding: 0 8px;
  border-top: 1px solid var(--industrial-grid);
  background: #eef2f4;
}

.po-list__foot .btn {
  margin-left: auto;
}

/* ---------- 左：SKU 清单 ---------- */
.po-mini {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
  font-size: 12px;
}

.po-mini th {
  position: sticky;
  top: 0;
  z-index: 1;
  height: 27px;
  padding: 0 8px;
  border-bottom: 1px solid var(--industrial-grid-light);
  background: #eef2f4;
  color: var(--industrial-muted);
  font-size: 11.5px;
  font-weight: 600;
  text-align: left;
}

.po-mini td {
  height: 31px;
  padding: 0 8px;
  overflow: hidden;
  border-bottom: 1px solid var(--line-soft);
  background: #fff;
  font-size: 12px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.po-mini tbody tr {
  cursor: pointer;
}

.po-mini tbody tr:hover td {
  background: #f8fbfd;
}

.po-mini tbody tr.is-active td {
  background: #f6fbfe;
}

.po-mini tbody tr.is-active:hover td {
  background: #f6fbfe;
}

.po-mini tbody tr.is-active td:first-child {
  box-shadow: inset 3px 0 0 var(--industrial-primary);
  color: var(--industrial-primary);
  font-weight: 600;
}

.po-mini tbody tr.po-mini__category {
  cursor: default;
}

.po-mini tbody tr.po-mini__spu {
  cursor: default;
}

.po-mini__category td {
  height: 34px;
  padding: 0 8px;
  border-bottom: 1px solid var(--industrial-grid);
  background: #bfd4df;
  color: var(--industrial-text);
  font-size: 12px;
}

.po-mini__category td:first-child {
  box-shadow: inset 4px 0 0 #345f74;
}

.po-mini tbody tr.po-mini__category:not(:first-child) td {
  border-top: 1px solid var(--industrial-grid);
}

.po-mini tbody tr.po-mini__category:hover td {
  background: #bfd4df;
}

.po-mini td.po-mini__category-name {
  padding-left: 12px;
  color: var(--industrial-text);
  font-size: 13px;
  font-weight: 600;
}

.po-mini td.po-mini__category-count {
  color: #405d6c;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.po-mini__spu td {
  height: 32px;
  padding: 0;
  background: #e2edf2;
}

.po-mini__spu td.is-num {
  padding: 0 8px;
}

.po-mini__spu td:first-child {
  box-shadow: inset 3px 0 0 #87a5b5;
}

.po-mini tbody tr.po-mini__spu:hover td {
  background: #d7e6ee;
}

.po-mini__spu-toggle {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 32px;
  padding: 0 8px 0 24px;
  border: 0;
  background: transparent;
  color: var(--industrial-text);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.po-mini__spu-toggle:focus-visible {
  outline: 2px solid var(--industrial-primary);
  outline-offset: -2px;
}

.po-mini__spu-chevron {
  flex: none;
  color: #7d8d96;
  transition: transform 120ms ease;
}

.po-mini__spu-toggle[aria-expanded='true'] .po-mini__spu-chevron {
  transform: rotate(90deg);
}

.po-mini__spu-toggle strong {
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.po-mini td.po-mini__spu-count {
  color: #4f6875;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.po-mini td.po-mini__sku {
  padding-left: 56px;
  color: var(--industrial-text);
  font-size: 12px;
  font-weight: 500;
}

/* 下单数量：未下单灰、不到八成黄、八成到超一缸内绿、超过一缸红 —— 与右侧进度条同一套口径 */
.po-mini__qty {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.po-mini__qty.is-idle {
  color: #a9b4bb;
}

.po-mini__qty.is-low {
  color: var(--industrial-replenish);
}

.po-mini__qty.is-ok {
  color: var(--industrial-normal);
  font-weight: 600;
}

.po-mini__qty.is-err {
  color: var(--industrial-danger);
  font-weight: 600;
}

/* 撤销列：平时两个字，再点一次确认时变成四个字（列宽要留够，不然确认态会被截断） */
.po-mini th.is-op,
.po-mini td.is-op {
  padding: 0 6px 0 2px;
  text-align: right;
}

.po-mini__revoke {
  min-width: 56px;
  height: 22px;
  padding: 0 4px;
  border: 1px solid transparent;
  border-radius: 2px;
  background: none;
  color: #9aa9b1;
  font-family: inherit;
  font-size: 11px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
}

.po-mini__revoke:hover {
  border-color: transparent;
  background: #f7e9e7;
  color: var(--industrial-danger);
}

.po-mini__revoke.is-confirming {
  border-color: var(--industrial-danger);
  background: #f7e9e7;
  color: var(--industrial-danger);
  font-weight: 600;
}

/* ---------- 右：标题与动作 ---------- */
.po-detail__title {
  margin: 0;
  overflow: hidden;
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.po-more {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 3px;
  background: none;
  color: #5b6b74;
  cursor: pointer;
}

.po-more:hover {
  border-color: var(--industrial-grid);
  background: var(--industrial-surface);
  color: var(--industrial-text);
}

/* ---------- 右：单 SKU 进度条 ---------- */
.po-figure {
  display: flex;
  flex: none;
  align-items: center;
  gap: 12px;
  height: 42px;
  padding: 0 12px;
  border-bottom: 1px solid var(--industrial-grid-light);
  background: #fff;
  color: var(--industrial-muted);
  font-size: 12px;
  white-space: nowrap;
}

.po-figure__lead b {
  margin: 0 1px;
  color: var(--industrial-text);
  font-size: 15px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.po-figure__lead b.is-low {
  color: var(--industrial-replenish);
}

.po-figure__lead b.is-ok {
  color: var(--industrial-normal);
}

.po-figure__lead b.is-err {
  color: var(--industrial-danger);
}

.po-figure__lead b.is-idle {
  color: var(--industrial-muted);
}

.po-figure__track {
  position: relative;
  flex: 1 1 120px;
  min-width: 70px;
  height: 8px;
  overflow: hidden;
  border-radius: 999px;
  background: #e2eaee;
}

.po-figure__track i {
  position: absolute;
  inset: 0 auto 0 0;
  display: block;
  border-radius: 999px;
  background: #c3ced4;
  transition: width 0.18s ease;
}

.po-figure__track.is-low i {
  background: var(--industrial-replenish);
}

.po-figure__track.is-ok i {
  background: var(--industrial-normal);
}

.po-figure__track.is-err i {
  background: var(--industrial-danger);
}

.po-progress-tip {
  min-width: 250px;
  max-width: 320px;
  color: var(--industrial-text);
  font-size: 12px;
  line-height: 1.5;
}

.po-progress-tip__section + .po-progress-tip__section {
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px solid var(--industrial-grid-light);
}

.po-progress-tip__section h3 {
  margin: 0 0 4px;
  color: var(--industrial-muted);
  font-size: 11px;
  font-weight: 600;
}

.po-progress-tip__row {
  display: grid;
  grid-template-columns: 58px minmax(0, 1fr);
  gap: 8px;
}

.po-progress-tip__row > span:first-child {
  color: var(--industrial-muted);
}

.po-progress-tip__row > span:last-child,
.po-progress-tip__row > strong {
  text-align: right;
  overflow-wrap: anywhere;
}

.po-progress-tip__warning {
  margin: 3px 0 0 66px;
  color: var(--industrial-replenish);
}

/* 左列表的数字列（表头 + 单元格）居中，跟表头对齐（原来右对齐看着像挤在撤销按钮旁边） */
.po-mini th.is-num,
.po-mini td.is-num {
  text-align: center;
  font-variant-numeric: tabular-nums;
}

/* ---------- 右：分订单表 ---------- */
.po-order__scroll {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}

/* 表格自己的外框交给面板：指标条与合计条由本页提供，编辑器只出表格 */
.po-order__scroll :deep(.so-editor) {
  gap: 0;
}

.po-order__scroll :deep(.so-table-wrap) {
  overflow: visible;
  border: 0;
  border-radius: 0;
}

.po-order__scroll :deep(.so-table) {
  min-width: 0;
}

.po-order__scroll :deep(.so-table th) {
  position: sticky;
  top: 0;
  z-index: 1;
}

.po-order__scroll :deep(.so-table th:first-child),
.po-order__scroll :deep(.so-table td:first-child) {
  padding-left: 8px;
}

.po-order__scroll :deep(.so-empty) {
  padding: 28px 12px;
  color: var(--industrial-muted);
  font-size: 12px;
  text-align: center;
}

.po-empty {
  margin: auto;
  padding: 40px 0;
  color: var(--industrial-muted);
  font-size: 12px;
  text-align: center;
}

.purchase-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  flex: 1 1 auto;
  color: var(--industrial-muted);
  font-size: 13px;
}

.purchase-empty p {
  margin: 0;
}

.purchase-empty__link {
  margin-top: 8px;
  color: var(--industrial-primary);
  text-decoration: none;
}

@media (max-width: 900px) {
  .po-layout {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(200px, 34%) minmax(0, 1fr);
  }
}
</style>
