<script setup>
import { computed, ref, watch } from 'vue'
import { ElMessage, ElOption, ElSelect } from 'element-plus'
import { usePurchaseStore } from '@/stores/purchase'
import {
  buildOrderHistory,
  filterHistory,
  formatHistoryKg,
  formatHistoryMoment,
} from '@/purchase/history'
import { exportOrderWorkbook } from '@/purchase/historyExport'
import { businessMonthKey, businessTodayKey } from '@/utils/businessClock'
import { confirmDanger } from '@/utils/dangerConfirm'
import { fetchOrdersWindow } from '@/data/adminApi'
import { isServerMode } from '@/data/repo'

// 下单历史：标准订单列表的形制——单一表头 + 批次分组带 + 分订单行。
// 分组带是一整条横带（不重复表头），点它整组收放；子行只有一套列，不再套第二张表。
// 所有数字由订单流水派生；物理删除会同步移除该单的到货 / 改单记录。
// 它是「采购下单」页的子面板（`/purchase/history`），外壳与标签页由 PurchaseOrderView 提供。
const COLUMN_COUNT = 9

const purchaseStore = usePurchaseStore()

const keyword = ref('')
const dateScope = ref('all')
const monthFilter = ref('all')
const dayFilter = ref('')
const rangeStart = ref('')
const rangeEnd = ref('')
const expandedKeys = ref(new Set())
// 勾选按分订单 id 记录；批次是否全选由它包含的分订单推导，展开/收起不会丢选择。
const selectedIds = ref(new Set())

// 服务端模式按日期窗口向服务端要数据：不把几年的流水都塞进浏览器。
// 请求窗口两头各放宽一天，交给下面的 filterHistory 做严格裁剪（避免时区边界掉行）。
const remoteOrders = ref(null)
const remoteLoading = ref(false)
const sourceOrders = computed(() => remoteOrders.value ?? purchaseStore.orders?.orders ?? [])
const history = computed(() => buildOrderHistory(sourceOrders.value))

function todayKey() {
  return businessTodayKey()
}

// 日期筛选只认本地日：界面上的「确认时间」也是本地时间，两边必须是同一个口径。
function monthBounds(month) {
  const value = String(month ?? '').trim()
  if (!/^\d{4}-\d{2}$/.test(value)) return { from: '', to: '' }
  const [year, monthIndex] = value.split('-').map(Number)
  const lastDay = new Date(year, monthIndex, 0).getDate()
  return { from: `${value}-01`, to: `${value}-${String(lastDay).padStart(2, '0')}` }
}

const dateWindow = computed(() => {
  if (dateScope.value === 'month') return monthBounds(monthFilter.value)
  if (dateScope.value === 'day') {
    const day = String(dayFilter.value ?? '').trim()
    return { from: day, to: day }
  }
  if (dateScope.value === 'range') {
    return {
      from: String(rangeStart.value ?? '').trim(),
      to: String(rangeEnd.value ?? '').trim(),
    }
  }
  return { from: '', to: '' }
})

const dateLabel = computed(() => {
  const { from, to } = dateWindow.value
  if (!from && !to) return '全部日期'
  if (from && to && from === to) return from
  return `${from || '最早'}~${to || '最新'}`
})

function shiftDay(day, amount) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day ?? ''))) return ''
  const [year, month, dateIndex] = String(day).split('-').map(Number)
  const shifted = new Date(year, month - 1, dateIndex + amount)
  const pad = (value) => String(value).padStart(2, '0')
  return `${shifted.getFullYear()}-${pad(shifted.getMonth() + 1)}-${pad(shifted.getDate())}`
}

async function loadWindow() {
  if (!isServerMode) return
  const { from, to } = dateWindow.value
  if (!from && !to) {
    remoteOrders.value = null
    return
  }
  remoteLoading.value = true
  try {
    const result = await fetchOrdersWindow({
      from: from ? shiftDay(from, -1) : '',
      to: to ? shiftDay(to, 1) : '',
      status: 'all',
    })
    remoteOrders.value = Array.isArray(result.orders) ? result.orders : []
  } catch (error) {
    remoteOrders.value = null
    ElMessage.error(`读取下单历史失败：${error?.message || error}`)
  } finally {
    remoteLoading.value = false
  }
}

watch(dateWindow, () => void loadWindow(), { immediate: true, deep: true })
// 别人下单 / 删除后 store 会整份换掉，窗口数据要跟着重取
watch(
  () => purchaseStore.orders,
  () => void loadWindow(),
)

watch(dateScope, (scope) => {
  if (scope === 'month' && monthFilter.value === 'all') {
    monthFilter.value = history.value.months[0] ?? 'all'
  }
  if (scope === 'day' && !dayFilter.value) dayFilter.value = todayKey()
  if (scope === 'range' && !rangeStart.value) {
    rangeStart.value = `${businessMonthKey()}-01`
    rangeEnd.value = todayKey()
  }
})

const filtered = computed(() =>
  filterHistory(history.value, {
    keyword: keyword.value,
    from: dateWindow.value.from,
    to: dateWindow.value.to,
    status: 'active',
  }),
)
const batches = computed(() => filtered.value.batches)
const totals = computed(() => filtered.value.totals)

// 筛选条件变化后清空选择，避免删到当前看不见的单。
watch(
  [keyword, dateScope, monthFilter, dayFilter, rangeStart, rangeEnd],
  () => {
    if (selectedIds.value.size) selectedIds.value = new Set()
  },
)

// 订单被其他端删除或窗口重取后，顺手剔掉已不存在的勾选项。
watch(
  () => sourceOrders.value,
  (list) => {
    if (!selectedIds.value.size) return
    const alive = new Set((list ?? []).map((order) => String(order?.id ?? '').trim()))
    const next = new Set([...selectedIds.value].filter((id) => alive.has(id)))
    if (next.size !== selectedIds.value.size) selectedIds.value = next
  },
)

const visibleRows = computed(() => batches.value.flatMap((batch) => batch.orders ?? []))
const selectedVisibleCount = computed(() => {
  if (!selectedIds.value.size) return 0
  let count = 0
  for (const row of visibleRows.value) if (selectedIds.value.has(row.id)) count += 1
  return count
})
const allSelectionState = computed(() => {
  const total = visibleRows.value.length
  if (!total || !selectedVisibleCount.value) return 'none'
  return selectedVisibleCount.value === total ? 'all' : 'some'
})
const selectedBatchCount = computed(() => {
  if (!selectedIds.value.size) return 0
  let count = 0
  for (const batch of batches.value) {
    if ((batch.orders ?? []).some((row) => selectedIds.value.has(row.id))) count += 1
  }
  return count
})

function isSelected(id) {
  return selectedIds.value.has(id)
}

function toggleOrderSelection(id, checked) {
  const next = new Set(selectedIds.value)
  if (checked) next.add(id)
  else next.delete(id)
  selectedIds.value = next
}

function batchSelectionState(batch) {
  const rows = batch.orders ?? []
  if (!rows.length) return 'none'
  const hits = rows.filter((row) => selectedIds.value.has(row.id)).length
  if (!hits) return 'none'
  return hits === rows.length ? 'all' : 'some'
}

function toggleBatchSelection(batch) {
  const rows = batch.orders ?? []
  const next = new Set(selectedIds.value)
  if (batchSelectionState(batch) === 'all') {
    for (const row of rows) next.delete(row.id)
  } else {
    for (const row of rows) next.add(row.id)
  }
  selectedIds.value = next
}

function toggleAllSelection(checked) {
  const next = new Set(selectedIds.value)
  if (checked) for (const row of visibleRows.value) next.add(row.id)
  else for (const row of visibleRows.value) next.delete(row.id)
  selectedIds.value = next
}

function clearSelection() {
  selectedIds.value = new Set()
}
const allExpanded = computed(
  () => batches.value.length > 0 && batches.value.every((batch) => expandedKeys.value.has(batch.key)),
)

// 默认只展开最近一个批次：历史页要"一眼看到全貌"，但不要一屏几十行。
let seeded = false
watch(
  batches,
  (list) => {
    if (seeded) return
    seeded = true
    expandedKeys.value = new Set(list.length ? [list[0].key] : [])
  },
  { immediate: true },
)

function orderModeText(row) {
  if (row.quantityMode === 'kg') return '按公斤'
  if (row.quantityMode === 'vat') return '按缸'
  if (row.vatCount && row.kgPerVat) return '按缸'
  return '—'
}

function orderVatText(row) {
  if (row.quantityMode === 'kg') return '—'
  if (!row.vatCount || !row.kgPerVat) return '—'
  return `${row.vatCount} 缸 × ${row.kgPerVat} 公斤/缸`
}

function isExpanded(key) {
  return expandedKeys.value.has(key)
}

function toggleBatch(key) {
  const next = new Set(expandedKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expandedKeys.value = next
}

function toggleAll() {
  expandedKeys.value = allExpanded.value ? new Set() : new Set(batches.value.map((b) => b.key))
}

function ordersForBatch(batchId) {
  const key = String(batchId ?? '').trim()
  return sourceOrders.value.filter(
    (order) => (String(order.batchId ?? '').trim() || String(order.id ?? '').trim()) === key,
  )
}

function deletionImpact(orders) {
  const activeOrders = orders.filter((order) => order.status !== 'cancelled')
  const received = activeOrders.reduce((sum, order) => sum + (Number(order.receivedQty) || 0), 0)
  const receiptCount = orders.reduce(
    (sum, order) => sum + (Array.isArray(order.receipts) ? order.receipts.length : 0),
    0,
  )
  const revisionCount = orders.reduce(
    (sum, order) => sum + (Array.isArray(order.revisions) ? order.revisions.length : 0),
    0,
  )
  const relatedRecords =
    receiptCount || revisionCount
      ? `关联的 ${receiptCount} 条到货记录和 ${revisionCount} 条改单记录也会一并永久删除。`
      : ''
  const stockEffect = activeOrders.length
    ? '删除后会从下单统计中移除。'
    : '这些订单已作废，删除历史记录不会再次回补需安排。'
  const receivedEffect =
    received > 0
      ? `其中已登记到货 ${formatHistoryKg(received)} 公斤；删除后订单到货统计会减少，导入的在仓库存数据不会改动。`
      : ''
  return [stockEffect, receivedEffect, relatedRecords].filter(Boolean).join('\n')
}

// 导出 / 删除都只作用于勾选的分订单。
function selectedExportBatches() {
  const list = []
  for (const batch of batches.value) {
    const rows = (batch.orders ?? []).filter((row) => selectedIds.value.has(row.id))
    if (!rows.length) continue
    list.push(rows.length === (batch.orders ?? []).length ? batch : subsetBatch(batch, rows))
  }
  return list
}

// 只勾了批次里的部分分订单时，批次汇总也按勾选范围重算，导出文件跟屏幕上的选择一致。
function subsetBatch(batch, rows) {
  const activeRows = rows.filter((row) => !row.cancelled)
  const sum = (field) => activeRows.reduce((total, row) => total + (Number(row[field]) || 0), 0)
  const quantity = sum('quantity')
  const received = sum('received')
  const pending = sum('pending')
  const cancelledCount = rows.length - activeRows.length
  const receiveState = pending <= 1e-9 ? 'done' : received > 0 ? 'partial' : 'idle'
  const baseLabel = { done: '已收齐', partial: '部分到货', idle: '未到货' }[receiveState]
  return {
    ...batch,
    orders: rows,
    orderCount: rows.length,
    skuCount: new Set(rows.map((row) => row.skuId).filter(Boolean)).size,
    cancelledCount,
    quantity,
    received,
    pending,
    progress: quantity > 0 ? Math.min(1, received / quantity) : 0,
    receiptCount: activeRows.reduce((total, row) => total + row.receiptCount, 0),
    voidedReceiptCount: activeRows.reduce((total, row) => total + row.voidedReceiptCount, 0),
    revisionCount: activeRows.reduce((total, row) => total + row.revisionCount, 0),
    receiveState,
    stateLabel:
      rows.length > 0 && cancelledCount === rows.length
        ? '已作废'
        : cancelledCount > 0
          ? `部分作废 · ${baseLabel}`
          : baseLabel,
  }
}

async function handleDeleteSelected() {
  const ids = new Set(selectedIds.value)
  if (!ids.size) {
    ElMessage.warning('请先勾选要删除的分订单')
    return
  }
  const selectedOrders = sourceOrders.value.filter((order) => ids.has(String(order?.id ?? '').trim()))
  if (!selectedOrders.length) {
    ElMessage.warning('所选记录已不存在')
    clearSelection()
    return
  }

  // 整批都被勾选走批次删除接口；只勾了部分分订单才逐张删除，不动未勾选的单。
  const byBatch = new Map()
  for (const order of selectedOrders) {
    const key = String(order.batchId ?? '').trim() || String(order.id ?? '').trim()
    const list = byBatch.get(key) ?? []
    list.push(order)
    byBatch.set(key, list)
  }
  const fullBatchKeys = []
  for (const [key, list] of byBatch) {
    // 历史页只展示有效单，按有效单数量判断整批，避免批内有作废单时退化成逐张删除。
    const activeAll = ordersForBatch(key).filter((order) => order.status !== 'cancelled')
    if (activeAll.length && list.length >= activeAll.length) fullBatchKeys.push(key)
  }
  const fullSet = new Set(fullBatchKeys)
  const singleOrders = selectedOrders.filter((order) => {
    const key = String(order.batchId ?? '').trim() || String(order.id ?? '').trim()
    return !fullSet.has(key)
  })
  const deletionOrders = [
    ...fullBatchKeys.flatMap((key) => ordersForBatch(key)),
    ...singleOrders,
  ]
  const batchCodes = batches.value
    .filter((batch) => fullSet.has(batch.batchId))
    .map((batch) => batch.code)
    .filter(Boolean)

  let password = ''
  try {
    password = await confirmDanger({
      title: '删除所选记录',
      confirmButtonText: '永久删除',
      message: [
        `确定永久删除所选的 ${selectedOrders.length} 张分订单` +
          (fullBatchKeys.length
            ? `（含整批删除 ${fullBatchKeys.length} 个批次${batchCodes.length ? `：${batchCodes.join('、')}` : ''}）`
            : '') +
          '？',
        deletionImpact(deletionOrders),
        fullBatchKeys.length ? '同日剩余批次号会按现有流水重新顺排。' : '',
      ]
        .filter(Boolean)
        .join('\n'),
    })
  } catch {
    return
  }

  let removedCount = 0
  let failedCount = 0
  for (const batchKey of fullBatchKeys) {
    const removed = await purchaseStore.removeBatchOrders(batchKey, password)
    if (removed.length) removedCount += removed.length
    else failedCount += byBatch.get(batchKey)?.length ?? 0
  }
  for (const order of singleOrders) {
    const removed = await purchaseStore.removeOrder(order.id, password)
    if (removed) removedCount += 1
    else failedCount += 1
  }
  clearSelection()
  void purchaseStore.flushOrders()
  void loadWindow()
  if (removedCount && failedCount) {
    ElMessage.warning(`已删除 ${removedCount} 张分订单，${failedCount} 张未能删除（可能已不存在）`)
  } else if (removedCount) {
    ElMessage.success(`已删除 ${removedCount} 张分订单及关联数据`)
  } else {
    ElMessage.warning('所选记录已不存在')
  }
}

function handleExportSelected() {
  const list = selectedExportBatches()
  if (!list.length) {
    ElMessage.warning('请先勾选要导出的分订单')
    return
  }

  try {
    const { batchCount, orderCount } = exportOrderWorkbook(list, {
      baseName: '下单历史',
      scopeLabel: dateLabel.value === '全部日期' ? '所选' : `所选_${dateLabel.value.replace('~', '_')}`,
    })
    ElMessage.success(`已导出 ${batchCount} 个批次 / ${orderCount} 张分订单`)
  } catch (error) {
    console.error('Failed to export order history', error)
    ElMessage.error(`导出失败：${error instanceof Error ? error.message : '未知错误'}`)
  }
}</script>

<template>
  <section class="history-panel">
    <div class="page-toolbar history-toolbar">
      <label class="field">
        <input
          v-model="keyword"
          class="input input--search history-search"
          type="search"
          placeholder="搜索批次号 / 品名 / 颜色 / 染厂"
        />
      </label>
      <ElSelect v-model="dateScope" size="small" class="history-select history-select--scope">
        <ElOption label="全部日期" value="all" />
        <ElOption label="按月" value="month" />
        <ElOption label="按日" value="day" />
        <ElOption label="自定义范围" value="range" />
      </ElSelect>
      <ElSelect v-if="dateScope === 'month'" v-model="monthFilter" size="small" class="history-select">
        <ElOption label="全部月份" value="all" />
        <ElOption v-for="month in history.months" :key="month" :label="month" :value="month" />
      </ElSelect>
      <input
        v-else-if="dateScope === 'day'"
        v-model="dayFilter"
        class="input history-date"
        type="date"
        aria-label="按日筛选"
      />
      <span v-else-if="dateScope === 'range'" class="history-range">
        <input v-model="rangeStart" class="input history-date" type="date" aria-label="开始日期" />
        <span class="history-range__dash">至</span>
        <input v-model="rangeEnd" class="input history-date" type="date" aria-label="结束日期" />
      </span>
      <span v-if="remoteLoading" class="history-loading">正在读取所选日期…</span>
      <span class="toolbar__end history-actions">
        <div class="history-bulkbar" :class="{ 'is-empty': !selectedVisibleCount }">
          <span class="history-bulkbar__count">
            <template v-if="selectedVisibleCount">
              已选 {{ selectedBatchCount }} 个批次 · {{ selectedVisibleCount }} 张分订单
            </template>
            <template v-else>未选择</template>
          </span>
          <button
            v-if="selectedVisibleCount"
            type="button"
            class="history-bulkbar__clear"
            @click="clearSelection"
          >
            清空
          </button>
          <button
            type="button"
            class="btn btn--sm btn--primary"
            :title="
              selectedVisibleCount
                ? `导出所选的 ${selectedVisibleCount} 张分订单（批次汇总 + 分订单明细）`
                : '请先勾选要导出的分订单'
            "
            @click="handleExportSelected"
          >
            导出所选
          </button>
          <button
            type="button"
            class="btn btn--sm btn--danger"
            :title="selectedVisibleCount ? `永久删除所选的 ${selectedVisibleCount} 张分订单` : '请先勾选要删除的分订单'"
            @click="handleDeleteSelected"
          >
            删除所选
          </button>
        </div>
        <button type="button" class="btn btn--text btn--sm" :disabled="!batches.length" @click="toggleAll">
          {{ allExpanded ? '收起全部' : '展开全部' }}
        </button>
      </span>
    </div>

    <div class="history-scroll">
      <table class="score-table history-table">
        <colgroup>
          <col style="width: 44px" />
          <col style="width: 190px" />
          <col style="width: 140px" />
          <col style="width: 140px" />
          <col style="width: 84px" />
          <col style="width: 84px" />
          <col style="width: 150px" />
          <col style="width: 100px" />
          <col />
        </colgroup>
        <thead>
          <tr>
            <th class="history-check-cell">
              <input
                type="checkbox"
                class="history-check"
                aria-label="全选当前列表"
                :checked="allSelectionState === 'all'"
                :indeterminate.prop="allSelectionState === 'some'"
                :disabled="!visibleRows.length"
                @change="toggleAllSelection($event.target.checked)"
              />
            </th>
            <th>品名</th>
            <th>颜色</th>
            <th>染厂</th>
            <th>分单人员</th>
            <th>下单方式</th>
            <th>缸型</th>
            <th class="is-num">下单（kg）</th>
            <th>备注</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="batch in batches" :key="batch.key">
            <tr
              class="group-row"
              :class="{
                'is-open': isExpanded(batch.key),
                'is-selected': batchSelectionState(batch) === 'all',
                'is-partial': batchSelectionState(batch) === 'some',
              }"
              @click="toggleBatch(batch.key)"
            >
              <td class="history-check-cell">
                <input
                  type="checkbox"
                  class="history-check"
                  :aria-label="`勾选批次 ${batch.code}`"
                  :checked="batchSelectionState(batch) === 'all'"
                  :indeterminate.prop="batchSelectionState(batch) === 'some'"
                  @click.stop
                  @change="toggleBatchSelection(batch)"
                />
              </td>
              <td colspan="6">
                <div class="group-id">
                  <span class="group-caret" :class="{ 'is-open': isExpanded(batch.key) }" aria-hidden="true">
                    <svg viewBox="0 0 12 12" width="10" height="10" fill="none">
                      <path d="M4 2.5 8 6l-4 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  </span>
                  <b class="group-code">{{ batch.code }}</b>
                  <span class="group-meta">
                    {{ formatHistoryMoment(batch.submittedAt) }} · {{ batch.skuCount }} SKU ·
                    {{ batch.orderCount }} 单
                  </span>
                  <span v-if="batch.cancelledCount" class="group-void">作废 {{ batch.cancelledCount }}</span>
                </div>
              </td>
              <td class="is-num">
                <span class="qty">{{ formatHistoryKg(batch.quantity) }}</span>
              </td>
              <td />
            </tr>

            <template v-if="isExpanded(batch.key)">
              <tr
                v-for="row in batch.orders"
                :key="row.id"
                class="order-row"
                :class="{ 'is-cancelled': row.cancelled, 'is-selected': isSelected(row.id) }"
              >
                <td class="history-check-cell">
                  <input
                    type="checkbox"
                    class="history-check"
                    :aria-label="`勾选 ${row.product || row.skuId} 的分订单`"
                    :checked="isSelected(row.id)"
                    @change="toggleOrderSelection(row.id, $event.target.checked)"
                  />
                </td>
                <td class="cell-text cell-product" :title="row.product || row.skuId">
                  {{ row.product || row.skuId || '—' }}
                </td>
                <td class="cell-text" :title="row.color">{{ row.color || '—' }}</td>
                <td class="cell-text" :title="row.factoryName">{{ row.factoryName }}</td>
                <td class="cell-text">{{ row.assignee || '—' }}</td>
                <td class="cell-text">
                  <span class="mode-tag" :class="{ 'mode-tag--vat': orderModeText(row) === '按缸' }">
                    {{ orderModeText(row) }}
                  </span>
                </td>
                <td class="cell-text cell-dim" :title="orderVatText(row)">{{ orderVatText(row) }}</td>
                <td class="is-num">
                  <span class="qty">{{ formatHistoryKg(row.quantity) }}</span>
                </td>
                <td class="cell-note" :title="row.note">{{ row.note || '—' }}</td>
              </tr>
            </template>
          </template>

          <tr v-if="!batches.length">
            <td :colspan="COLUMN_COUNT" class="history-empty">
              <b>没有符合条件的下单记录</b>
              <span>换个关键词或日期范围试试</span>
            </td>
          </tr>
        </tbody>
        <tfoot v-if="batches.length">
          <tr>
            <td />
            <td :colspan="6">合计 · {{ totals.batchCount }} 个批次 / {{ totals.orderCount }} 张分订单</td>
            <td class="is-num">
              <span class="qty">{{ formatHistoryKg(totals.quantity) }}</span>
            </td>
            <td />
          </tr>
        </tfoot>
      </table>
    </div>
  </section>
</template>

<style scoped>
/* 子面板：撑满「采购下单」页剩下的高度，自己滚动 */
.history-panel {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  color: var(--industrial-text);
}

.history-search {
  width: 280px;
  max-width: 100%;
}

.history-select {
  width: 112px;
}

.history-select--scope {
  width: 118px;
}

/* 日期用原生 input[type=date]：与这一页其它 input 同一套 .input 样式，不多引组件样式 */
.history-date {
  width: 142px;
}

.history-range {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.history-range__dash {
  color: var(--industrial-muted);
  font-size: 11.5px;
}

.history-toolbar {
  flex-wrap: wrap;
  row-gap: 10px;
}

.history-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.history-bulkbar {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px 4px 12px;
  border: 1px solid #d5e4ed;
  border-radius: 6px;
  background: #edf4f8;
}

.history-bulkbar.is-empty {
  border-color: #e1e8ec;
  background: #f5f7f8;
}

.history-bulkbar.is-empty .history-bulkbar__count {
  color: #8a99a2;
  font-weight: 400;
}

.history-bulkbar__count {
  color: #2f5f76;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}

.history-bulkbar__clear {
  padding: 0 2px;
  border: none;
  background: transparent;
  color: var(--industrial-muted);
  font-size: 12px;
  cursor: pointer;
}

.history-bulkbar__clear:hover {
  color: var(--industrial-text);
  text-decoration: underline;
}

.history-loading {
  color: var(--industrial-muted);
  font-size: 12.5px;
}

.history-check-cell {
  padding-right: 0;
  padding-left: 0;
  text-align: center;
}

.history-check {
  width: 15px;
  height: 15px;
  margin: 0;
  vertical-align: middle;
  accent-color: var(--industrial-accent, #2f6f8f);
  cursor: pointer;
}

.history-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  border: 1px solid #e1e8ec;
  border-radius: 6px;
  background: #fff;
  box-shadow: 0 1px 2px rgba(15, 40, 55, 0.04);
}

.history-table {
  width: 100%;
  min-width: 1010px;
  border-collapse: separate;
  border-spacing: 0;
  table-layout: fixed;
  font-size: 12.5px;
}

.history-table thead th {
  position: sticky;
  top: 0;
  z-index: 3;
  height: 36px;
  padding: 0 10px;
  border: none;
  border-bottom: 1px solid #e3eaee;
  background: #f7f9fa;
  color: #7b8a93;
  font-size: 11.5px;
  font-weight: 500;
  letter-spacing: 0.02em;
  text-align: left;
  white-space: nowrap;
}

.history-table tbody td,
.history-table tfoot td {
  padding: 0 10px;
  border: none;
  vertical-align: middle;
}

.history-table tbody td {
  height: 40px;
}

.history-table th.is-num,
.history-table td.is-num {
  padding-right: 16px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.history-table th.history-check-cell,
.history-table td.history-check-cell {
  padding-right: 0;
  padding-left: 0;
  text-align: center;
}

/* ---------- batch group band ---------- */
.group-row {
  cursor: pointer;
}

.group-row td {
  height: 40px;
  border-top: 1px solid #e3eaee;
  border-bottom: 1px solid #e9eff2;
  background: #f4f7f9;
  transition: background 0.12s ease;
}

.group-row.is-open td {
  background: #edf3f7;
}

.group-row:hover td {
  background: #e8f0f5;
}

.group-row.is-selected td,
.group-row.is-partial td {
  background: #e3eef5;
}

.group-row.is-selected:hover td,
.group-row.is-partial:hover td {
  background: #dae8f1;
}

.group-row td.is-num {
  color: #1b3644;
  font-weight: 600;
}

.group-id {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.group-caret {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.75);
  box-shadow: inset 0 0 0 1px #dde7ed;
  color: #6b7f8b;
  transition: transform 0.15s ease, background 0.12s ease;
}

.group-caret.is-open {
  transform: rotate(90deg);
}

.group-code {
  flex-shrink: 0;
  color: #1b3644;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.01em;
  font-variant-numeric: tabular-nums;
}

.group-meta {
  overflow: hidden;
  color: #84939c;
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.group-void {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  background: #f6ead7;
  color: #9a6a1f;
  font-size: 10.5px;
  white-space: nowrap;
}

/* ---------- order rows ---------- */
.order-row {
  cursor: default;
}

.order-row td {
  background: #fff;
  transition: background 0.12s ease;
}

.order-row + .order-row td {
  border-top: 1px solid #f1f4f6;
}

.order-row:hover td {
  background: #f8fbfd;
}

.order-row.is-selected td {
  background: #f0f6fb;
}

.order-row.is-selected td:first-child {
  box-shadow: inset 3px 0 0 #3a7fa3;
}

.order-row.is-selected:hover td {
  background: #e9f3fa;
}

.cell-text {
  overflow: hidden;
  color: #3c525e;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cell-product {
  color: #253a45;
  font-weight: 600;
}

.cell-dim {
  color: #8a99a2;
}

.mode-tag {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 4px;
  background: #f2f6f8;
  color: #5a707c;
  font-size: 11.5px;
  line-height: 16px;
}

.mode-tag--vat {
  background: #edf4f8;
  color: #2f5f76;
}

.qty {
  color: #1b3644;
  font-size: 13px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.cell-note {
  overflow: hidden;
  color: #84939c;
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.order-row.is-cancelled td {
  background: #fbfcfc;
}

.order-row.is-cancelled .cell-product,
.order-row.is-cancelled .cell-text,
.order-row.is-cancelled .cell-dim,
.order-row.is-cancelled .qty {
  color: #a9b4bb;
  font-weight: 500;
}

.order-row.is-cancelled .mode-tag {
  background: #f7f8f9;
  color: #b3bdc3;
}

.history-table tfoot td {
  position: sticky;
  bottom: 0;
  z-index: 2;
  height: 38px;
  border-top: 1px solid #e3eaee;
  background: #f7f9fa;
  color: #5e727d;
  font-size: 12px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.history-table tfoot td.is-num {
  color: #1b3644;
}

.history-table tfoot .qty {
  font-size: 13px;
  font-weight: 700;
}

.history-empty {
  height: 150px;
  background: #fff;
  color: #8a99a2;
  text-align: center;
}

.history-empty b {
  display: block;
  margin-bottom: 4px;
  color: var(--industrial-text);
  font-size: 13px;
}

@media (max-width: 720px) {
  .history-search {
    width: 100%;
  }
}
</style>