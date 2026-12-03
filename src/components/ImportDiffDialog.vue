<script setup>
import { computed, ref, watch } from 'vue'
import { ElButton, ElDialog, ElInput } from 'element-plus'
import { saveWorkbook } from '@/utils/xlsxWrite'

// 「SKU 数据变动」：每次导入后跟上一份比出来的「生产中」迁移，回答「这批货从哪挪到了哪」。
// 全表只看生产排期快照：生产中 ↓ = 进仓，生产中 ↑ = 生产（今日已下单 / 外部）；在仓不参与核对。
const props = defineProps({
  modelValue: { type: Boolean, default: false },
  entries: { type: Array, default: () => [] },
})
const emit = defineEmits(['update:modelValue'])

// 明细先渲染这么多行，再多就靠筛选 / 导出 —— 20 万行 SKU 直接铺进弹窗会把主线程卡住。
const ROW_LIMIT = 200

const FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'toProducing', label: '→生产中' },
  { key: 'toStock', label: '→进仓' },
  { key: 'voided', label: '→作废' },
  { key: 'io', label: '新增 / 消失' },
]

// 状态键 → 文案；改文案不用迁移已存的 diff。
const STATE_LABELS = {
  producing: '生产中',
  pendingOrder: '昨日已下单',
  external: '外部',
  stock: '进仓',
  voided: '未进排期，整单作废',
  new: '—',
  gone: '—',
}

const KIND_LABELS = {
  added: '新增',
  removed: '消失',
  toProducing: '→生产中',
  toStock: '→进仓',
  voided: '→作废',
}

// 「外部」只有一个来源：本系统昨天没登记这张单，今天排期里却出现了这个 SKU 的量。
const EXTERNAL_HINT = '该单未在本系统昨日下单登记，今天新增进排期表，来源未知'

const visible = computed({
  get: () => props.modelValue,
  set: (value) => emit('update:modelValue', value),
})

const index = ref(0)
const filter = ref('all')
const keyword = ref('')

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    index.value = 0
    filter.value = 'all'
    keyword.value = ''
  },
)

const current = computed(() => props.entries[index.value] ?? null)
const summary = computed(() => current.value?.summary ?? null)
const rows = computed(() => current.value?.rows ?? [])

// 对比对象 = 列表里的下一份（更新的在前）；最老的一份被滚动丢弃时就没有对比数据日。
const compareEntry = computed(() => props.entries[index.value + 1] ?? null)

// 页头只留两段：业务日 20261026 · 数据日 1024-1025（数据日 = 上一份 → 本次）。
const headMeta = computed(() => {
  const entry = current.value
  if (!entry) return ''
  const parts = []
  if (entry.businessDate) parts.push(`业务日 ${digitsOf(entry.businessDate)}`)
  const from = compareEntry.value?.dataDate
  const to = entry.dataDate
  if (to) {
    parts.push(`数据日 ${from && from !== to ? `${monthDayOf(from)}-${monthDayOf(to)}` : monthDayOf(to)}`)
  } else {
    parts.push(formatFullMoment(entry.at))
  }
  // 漏导过：这次把中间几天的待排期订单一起补结算，报表上要说清楚
  if (Number(entry.settlement?.skippedDays) > 0) {
    parts.push(
      `补结算 ${monthDayOf(entry.settlement.from)}~${monthDayOf(
        entry.settlement.to,
      )}（跳过 ${entry.settlement.skippedDays} 天）`,
    )
  }
  return parts.join(' · ')
})

function digitsOf(dateKey) {
  return String(dateKey ?? '').replace(/\D/g, '')
}

function monthDayOf(dateKey) {
  const text = String(dateKey ?? '')
  const match = text.match(/(\d{4})-(\d{2})-(\d{2})/)
  return match ? `${match[2]}${match[3]}` : text
}

function entryLabel(entry) {
  return entry?.dataDate ? `数据截至 ${entry.dataDate}` : formatFullMoment(entry?.at)
}

function matchesFilter(row, key) {
  if (key === 'all') return true
  if (key === 'io') return row.kind === 'added' || row.kind === 'removed'
  return row.kind === key
}

const counts = computed(() => {
  const result = {}
  for (const item of FILTERS) {
    result[item.key] = rows.value.filter((row) => matchesFilter(row, item.key)).length
  }
  return result
})

const filteredRows = computed(() => {
  const key = filter.value
  const word = keyword.value.trim().toLocaleLowerCase('zh-CN')
  return rows.value.filter((row) => {
    if (!matchesFilter(row, key)) return false
    if (!word) return true
    return (
      String(row.product ?? '').toLocaleLowerCase('zh-CN').includes(word) ||
      String(row.color ?? '').toLocaleLowerCase('zh-CN').includes(word) ||
      String(row.skuId ?? '').toLocaleLowerCase('zh-CN').includes(word)
    )
  })
})

const visibleRows = computed(() => filteredRows.value.slice(0, ROW_LIMIT))
const hiddenRowCount = computed(() => Math.max(0, filteredRows.value.length - ROW_LIMIT))

const emptyText = computed(() => {
  const active = FILTERS.find((item) => item.key === filter.value)
  return filter.value === 'all'
    ? '这次导入没有生产中变动'
    : `${active?.label ?? ''}：这次没有变动`
})

const footText = computed(() => {
  const total = filteredRows.value.length
  return hiddenRowCount.value > 0
    ? `共 ${formatValue(total)} 行 · 显示前 ${ROW_LIMIT} 行`
    : `共 ${formatValue(total)} 行`
})

const entryOptions = computed(() =>
  props.entries.map((entry, position) => ({
    value: position,
    label: position === 0 ? `最新 · ${entryLabel(entry)}` : entryLabel(entry),
  })),
)

function pad(value) {
  return String(value).padStart(2, '0')
}

function formatFullMoment(value) {
  const stamp = Date.parse(value ?? '')
  if (!Number.isFinite(stamp)) return '时间未知'
  const date = new Date(stamp)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`
}

function formatValue(value) {
  const amount = Number(value)
  if (!Number.isFinite(amount)) return '—'
  return amount.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
}

function stateLabel(key) {
  return STATE_LABELS[key] ?? '—'
}

// 待核实的作废行不能写成「整单作废」：上一份没有排期明细时，无法断定是不是同天换了批。
function rowLabel(row) {
  if (row?.review && row.to === 'voided') return '待核实（缺少上一份排期明细）'
  return stateLabel(row?.to)
}

function toClass(row) {
  if (row.to === 'stock') return 'is-stock'
  if (row.to === 'producing') return 'is-produce'
  if (row.to === 'voided') return row.review ? 'is-review' : 'is-voided'
  return ''
}

// 少下 / 多下的悬停口径：昨日登记了多少、今天排期里实际多少、差多少。
function flowHint(row) {
  const actual = Number(row?.amount) || 0
  const shortKg = Number(row?.shortKg) || 0
  const extraKg = Number(row?.extraKg) || 0
  const ordered = Math.round((actual - extraKg + shortKg) * 100) / 100
  const delta = shortKg > 0 ? `少下了 ${formatValue(shortKg)}` : `多下了 ${formatValue(extraKg)}`
  return `昨日登记下单 ${formatValue(ordered)}，今日生产中 ${formatValue(actual)}，${delta}`
}

function exportRows() {
  if (!filteredRows.value.length) return
  const header = ['唯一标识', '品名', '颜色', '变化', '原状态', '新状态', '变化数量（公斤）', '备注']
  const lines = [header]
  for (const row of filteredRows.value) {
    lines.push([
      row.skuId,
      row.product,
      row.color,
      KIND_LABELS[row.kind] ?? '',
      stateLabel(row.from),
      rowLabel(row),
      formatValue(row.amount),
      row.review
        ? '排期行无法唯一匹配（重复行，或上一份快照没有排期明细），待核实，未自动作废'
        : row.kind === 'voided'
          ? `未进排期，整单作废${row.cancelledKg > 0 ? `（已取消 ${formatValue(row.cancelledKg)} 公斤）` : ''}`
          : row.shortKg > 0
            ? `少下 ${formatValue(row.shortKg)} 公斤，差额已回到需安排`
            : row.extraKg > 0
              ? `多下 ${formatValue(row.extraKg)} 公斤（工厂实际进排期多于下单），按实际量走`
              : row.manualKg > 0
                ? `未匹配整单 ${formatValue(row.manualKg)} 公斤，请人工核对`
                : row.from === 'external'
                  ? EXTERNAL_HINT
                  : '',
    ])
  }
  saveWorkbook(
    [{ name: 'SKU数据变动', rows: lines, widths: [22, 18, 16, 10, 14, 14, 16, 34] }],
    `SKU数据变动-${current.value?.dataDate || formatFullMoment(current.value?.at).replace(/[: ]/g, '-')}.xlsx`,
  )
}
</script>

<template>
  <ElDialog
    v-model="visible"
    class="diff-dialog"
    width="min(760px, calc(100vw - 32px))"
    append-to-body
    align-center
  >
    <template #header>
      <div class="diff-head">
        <h2 class="diff-head__title">SKU 数据变动</h2>
        <span v-if="summary" class="diff-head__meta">{{ headMeta }}</span>
        <select
          v-if="entryOptions.length > 1"
          v-model.number="index"
          class="diff-head__picker"
          aria-label="选择导入批次"
        >
          <option v-for="option in entryOptions" :key="option.value" :value="option.value">
            {{ option.label }}
          </option>
        </select>
      </div>
    </template>

    <div v-if="summary" class="diff-body">
      <div v-if="current.initial" class="diff-initial">
        <p class="diff-initial__title">首次导入：已建立对比基线</p>

      </div>

      <template v-else>
        <div class="diff-toolbar">
          <div class="diff-segmented" role="group" aria-label="变动筛选">
            <button
              v-for="item in FILTERS"
              :key="item.key"
              type="button"
              class="diff-seg"
              :class="{ 'is-active': filter === item.key }"
              :aria-pressed="filter === item.key"
              @click="filter = item.key"
            >
              {{ item.label }}
              <span class="diff-seg__count">{{ counts[item.key] }}</span>
            </button>
          </div>
          <span class="diff-toolbar__spacer"></span>
          <ElInput
            v-model="keyword"
            class="diff-search"
            size="small"
            placeholder="品名 / 颜色 / SKU"
            aria-label="按品名、颜色或 SKU 搜索变动"
            clearable
          />
        </div>

        <div class="diff-table-wrap">
          <table class="diff-table">
            <colgroup>
              <col style="width: 1%" />
              <col style="width: 1%" />
              <col style="width: 1%" />
              <col style="width: 1%" />
              <col />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">商品</th>
                <th scope="col">原状态</th>
                <th scope="col">新状态</th>
                <th scope="col">变化数量（公斤）</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in visibleRows"
                :key="`${row.kind}:${row.from}:${row.skuId}`"
                :title="row.skuId"
              >
                <td>
                  <span class="diff-sku">
                    <b>{{ row.product || '—' }}</b>
                    <span class="diff-sku__color">{{ row.color || '—' }}</span>
                    <span v-if="row.kind === 'added'" class="diff-badge diff-badge--new">新增</span>
                    <span v-else-if="row.kind === 'removed'" class="diff-badge diff-badge--gone">消失</span>
                    <span
                      v-else-if="row.review"
                      class="diff-badge diff-badge--review"
                      title="排期行无法唯一匹配（重复行，或上一份快照还没有排期明细），未自动作废，请手工核对"
                    >待核实</span>
                  </span>
                </td>
                <td
                  class="diff-from"
                  :class="{ 'is-external': row.from === 'external' }"
                  :title="row.from === 'external' ? EXTERNAL_HINT : ''"
                >{{ stateLabel(row.from) }}</td>
                <td class="diff-to" :class="toClass(row)">{{ rowLabel(row) }}</td>
                <td class="diff-amount">
                  {{ formatValue(row.amount) }}
                  <span
                    v-if="row.shortKg > 0"
                    class="diff-short"
                    :title="flowHint(row)"
                    >少下 {{ formatValue(row.shortKg) }}</span
                  >
                  <span
                    v-if="row.extraKg > 0"
                    class="diff-over"
                    :title="flowHint(row)"
                    >多下 {{ formatValue(row.extraKg) }}</span
                  >
                  <span
                    v-if="row.manualKg > 0"
                    class="diff-manual"
                    :title="`未匹配整单 ${formatValue(row.manualKg)} 公斤，请到采购订单里人工核对`"
                    >⚠</span
                  >
                </td>
                <td></td>
              </tr>
              <tr v-if="!visibleRows.length">
                <td colspan="4" class="diff-empty">{{ emptyText }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="diff-foot">
          <span>{{ footText }}</span>
          <ElButton size="small" :disabled="!filteredRows.length" @click="exportRows">
            导出 Excel
          </ElButton>
        </div>
      </template>
    </div>
    <div v-else class="diff-empty diff-empty--page">还没有导入记录，导入一次分表后这里会有变动明细</div>
  </ElDialog>
</template>

<style scoped>
:global(.el-dialog.diff-dialog) {
  --el-color-primary: var(--industrial-primary);
  --el-dialog-padding-primary: 0;
  --el-dialog-bg-color: var(--industrial-surface);
  padding: 0;
  border: 1px solid var(--industrial-grid);
  border-radius: 3px;
  min-height: 260px;
  max-height: min(84vh, 760px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

:global(.diff-dialog .el-dialog__header) {
  margin: 0;
  /* 右侧预留关闭按钮的位置：时间选择器不再压在 × 上 */
  padding: 8px 56px 8px 12px;
  border-bottom: 1px solid var(--industrial-grid);
  background: var(--industrial-header);
}

:global(.diff-dialog .el-dialog__body) {
  flex: 1 1 auto;
  min-height: 0;
  padding: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.diff-head {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.diff-head__title {
  margin: 0;
  color: var(--industrial-text);
  font-size: 13.5px;
  font-weight: 600;
}

.diff-head__meta {
  overflow: hidden;
  color: var(--industrial-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.diff-head__picker {
  margin-left: auto;
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--industrial-grid);
  border-radius: 3px;
  background: #fff;
  color: var(--industrial-text);
  font-size: 11.5px;
}

.diff-body {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  flex-direction: column;
}

.diff-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--industrial-grid);
  background: #fbfcfd;
}

.diff-segmented {
  display: inline-flex;
  height: 26px;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
  overflow: hidden;
  background: #fff;
}

.diff-seg {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 0 10px;
  border: 0;
  border-right: 1px solid var(--industrial-grid-light);
  background: transparent;
  color: var(--industrial-text);
  font-family: inherit;
  font-size: 11.5px;
  cursor: pointer;
}

.diff-seg:last-child {
  border-right: 0;
}

.diff-seg:not(.is-active):hover {
  background: #f2f6f8;
  color: var(--industrial-primary);
}

.diff-seg.is-active {
  background: var(--industrial-primary);
  color: #fff;
}

.diff-seg:focus-visible {
  outline: 2px solid rgba(63, 113, 141, 0.45);
  outline-offset: -2px;
}

.diff-seg__count {
  font-variant-numeric: tabular-nums;
  opacity: 0.72;
}

.diff-seg.is-active .diff-seg__count {
  opacity: 1;
}

.diff-toolbar__spacer {
  flex: 1 1 auto;
}

.diff-search {
  flex: 0 0 170px;
  width: 170px;
}

.diff-table-wrap {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}

/* 真表格：列宽按内容收缩，列间距统一 28px，文字一律左对齐 */
.diff-table {
  width: 100%;
  border-collapse: collapse;
}

.diff-table th,
.diff-table td {
  padding: 0 28px 0 0;
  text-align: left;
  white-space: nowrap;
}

.diff-table th:first-child,
.diff-table td:first-child {
  padding-left: 12px;
}

.diff-table thead th {
  position: sticky;
  top: 0;
  z-index: 1;
  height: 26px;
  border-bottom: 1px solid var(--industrial-grid);
  background: #f5f8f9;
  color: var(--industrial-muted);
  font-size: 10.5px;
  font-weight: 600;
}

.diff-table tbody td {
  height: 34px;
  border-bottom: 1px solid var(--line-soft);
  font-size: 11.5px;
}

.diff-table tbody tr:hover td {
  background: #eaf1f4;
}

.diff-sku {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.diff-sku b {
  overflow: hidden;
  font-weight: 600;
  text-overflow: ellipsis;
}

.diff-sku__color {
  flex: 0 0 auto;
}

.diff-from {
  color: var(--industrial-muted);
}

.diff-from.is-external {
  cursor: help;
  text-decoration: underline dotted;
  text-underline-offset: 2px;
}

.diff-to {
  font-weight: 600;
}

.diff-to.is-stock {
  color: #55705b;
}

.diff-to.is-produce {
  color: #315e77;
}

.diff-to.is-voided {
  color: var(--industrial-danger);
}

.diff-to.is-review {
  color: #8a6d00;
}

.diff-amount {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.diff-manual {
  margin-left: 4px;
  color: #a5824a;
  cursor: help;
}

.diff-short {
  margin-left: 6px;
  padding: 0 5px;
  border-radius: 2px;
  background: rgba(197, 154, 61, 0.16);
  color: #8a6a24;
  font-size: 10px;
  cursor: help;
}

.diff-over {
  margin-left: 6px;
  padding: 0 5px;
  border-radius: 2px;
  background: rgba(49, 94, 119, 0.12);
  color: #315e77;
  font-size: 10px;
  cursor: help;
}

.diff-badge {
  padding: 0 5px;
  border-radius: 2px;
  font-size: 10px;
  font-weight: 400;
}

.diff-badge--new {
  background: rgba(142, 122, 145, 0.14);
  color: #7a5f7f;
}

.diff-badge--gone {
  background: rgba(184, 79, 72, 0.1);
  color: var(--industrial-danger);
}

.diff-badge--review {
  background: rgba(191, 143, 0, 0.14);
  color: #8a6d00;
}

.diff-empty {
  padding: 24px 12px;
  color: var(--industrial-muted);
  font-size: 11.5px;
  text-align: center;
}

.diff-empty--page {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  justify-content: center;
  padding: 40px 12px;
}

.diff-initial {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  flex-direction: column;
  justify-content: center;
  gap: 8px;
  padding: 24px 32px;
  text-align: center;
}

.diff-initial__title {
  margin: 0;
  color: var(--industrial-text);
  font-size: 13px;
  font-weight: 600;
}

.diff-initial__text {
  max-width: 560px;
  margin: 0 auto;
  color: var(--industrial-muted);
  font-size: 11.5px;
  line-height: 1.7;
}

.diff-initial__text b {
  color: var(--industrial-text);
  font-variant-numeric: tabular-nums;
}

.diff-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 12px;
  border-top: 1px solid var(--industrial-grid-light);
  background: #f8fafb;
  color: var(--industrial-muted);
  font-size: 10.5px;
}
</style>
