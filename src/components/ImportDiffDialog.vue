<script setup>
import { computed, ref, watch } from 'vue'
import { ElButton, ElDialog, ElInput, ElMessageBox } from 'element-plus'
import { saveWorkbook } from '@/utils/xlsxWrite'
import { parseProductColorSkuId } from '@/utils/inventory'
import { loadCleaningCache } from '@/utils/cleaningCache'
import { normalizeDiffKey } from '@/utils/dictDiff'
import { useDictionaryRateWrite } from '@/composables/useDictionaryRateWrite'

// 「SKU 数据变动」：每次导入后跟上一份比出来的「生产中」迁移，回答「这批货从哪挪到了哪」。
// 全表只看生产排期快照：生产中 ↓ = 进仓，生产中 ↑ = 生产（今日已下单 / 外部）；在仓不参与核对。
const props = defineProps({
  modelValue: { type: Boolean, default: false },
  entries: { type: Array, default: () => [] },
})
const emit = defineEmits(['update:modelValue'])

const FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'toProducing', label: '→生产中' },
  { key: 'toStock', label: '→回货' },
  { key: 'voided', label: '→作废' },
  { key: 'added', label: '新增SKU' },
  { key: 'missingRate', label: '新增缺出码率' },
]

// 状态键 → 文案；改文案不用迁移已存的 diff。
const STATE_LABELS = {
  producing: '生产中',
  pendingOrder: '昨日已下单',
  external: '额外单',
  stock: '回货',
  voided: '未进排期，整单作废',
  panel: '主面板',
  new: '—',
  gone: '—',
}

const KIND_LABELS = {
  added: '新增',
  toProducing: '→生产中',
  toStock: '→回货',
  voided: '→作废',
}

// 父行分项标签与同 SKU 子行的排列顺序：异常/待处理在前，回货在后。
const KIND_SUMMARY_ORDER = ['voided', 'toProducing', 'toStock', 'added']

// 「外部」只有一个来源：本系统昨天没登记这张单，今天排期里却出现了这个 SKU 的量。
const EXTERNAL_HINT = '该单未在本系统昨日下单登记，今天新增进排期表，来源未知'

const visible = computed({
  get: () => props.modelValue,
  set: (value) => emit('update:modelValue', value),
})

const index = ref(0)
const filter = ref('all')
const keyword = ref('')
const collapsedProducts = ref(new Set())

const MISSING_RATE_PAGE_SIZE = 30
const rateDraft = ref({})
const appliedRateNames = ref(new Set())
const dictRateNames = ref(new Set())
const ratePage = ref(1)
const {
  busy: rateBusy,
  hasSnapshot,
  recomputeProgress,
  syncSnapshot,
  applyRates,
} = useDictionaryRateWrite()

async function refreshDictionaryRates() {
  try {
    const cache = await loadCleaningCache()
    const names = new Set()
    for (const row of cache.rates ?? []) {
      const name = normalizeDiffKey(row?.['品名'])
      const rate = Number(row?.['出码率'])
      if (name && rate > 0) names.add(name)
    }
    dictRateNames.value = names
  } catch (error) {
    console.warn('读取清洗字典出码率失败', error)
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    index.value = 0
    filter.value = 'all'
    keyword.value = ''
    collapsedProducts.value = new Set()
    rateDraft.value = {}
    appliedRateNames.value = new Set()
    ratePage.value = 1
    void syncSnapshot()
    void refreshDictionaryRates()
  },
)

watch(index, () => {
  rateDraft.value = {}
  appliedRateNames.value = new Set()
  ratePage.value = 1
})

const current = computed(() => props.entries[index.value] ?? null)
const summary = computed(() => current.value?.summary ?? null)
// 老报表里的「新增」行可能只存了唯一标识（排期有、库存总表没有的 SKU），
// 名称与颜色从「品名|颜色」还原，避免界面上只剩一个「—」。
const rows = computed(() =>
  (current.value?.rows ?? [])
    .filter((row) => row?.kind !== 'removed')
    .map((row) => {
      const product = String(row?.product ?? '').trim()
      const color = String(row?.color ?? '').trim()
      if (product && color) return row
      const parts = parseProductColorSkuId(row?.skuId)
      return { ...row, product: product || parts.product, color: color || parts.color }
    }),
)

// 「新增缺出码率」：本次导入引擎回传的缺率新 SKU（按 SPU 分组；已补过 / 字典已有率的剔除）。
const allMissingRateGroups = computed(() => {
  const groups = new Map()
  for (const item of current.value?.missingRateSkus ?? []) {
    const name = String(item?.product ?? '').trim()
    const color = String(item?.color ?? '').trim()
    if (!name || !color) continue
    const key = normalizeDiffKey(name)
    if (dictRateNames.value.has(key) || appliedRateNames.value.has(key)) continue
    let group = groups.get(name)
    if (!group) {
      group = { name, colors: [], treeCategory: '' }
      groups.set(name, group)
    }
    if (!group.colors.includes(color)) group.colors.push(color)
    if (!group.treeCategory && item?.treeCategory) {
      group.treeCategory = String(item.treeCategory).trim()
    }
  }
  return [...groups.values()].sort((a, b) => compareNatural(a.name, b.name))
})

const missingRateSkuCount = computed(() =>
  allMissingRateGroups.value.reduce((sum, group) => sum + group.colors.length, 0),
)

const filteredMissingRateGroups = computed(() => {
  const word = keyword.value.trim().toLocaleLowerCase('zh-CN')
  if (!word) return allMissingRateGroups.value
  return allMissingRateGroups.value.filter((group) =>
    group.name.toLocaleLowerCase('zh-CN').includes(word),
  )
})

const missingRatePageCount = computed(() =>
  Math.max(1, Math.ceil(filteredMissingRateGroups.value.length / MISSING_RATE_PAGE_SIZE)),
)

const pagedMissingRateGroups = computed(() => {
  const start = (ratePage.value - 1) * MISSING_RATE_PAGE_SIZE
  return filteredMissingRateGroups.value.slice(start, start + MISSING_RATE_PAGE_SIZE)
})

const filledRateRows = computed(() =>
  allMissingRateGroups.value
    .map((group) => ({ name: group.name, rate: Number(rateDraft.value[group.name]) || 0 }))
    .filter((row) => row.rate > 0),
)

watch(keyword, () => {
  ratePage.value = 1
})
watch(missingRatePageCount, (count) => {
  if (ratePage.value > count) ratePage.value = count
})

async function applyRateDrafts() {
  if (rateBusy.value) return
  const filled = filledRateRows.value
  if (!filled.length) return
  const selected = new Set(filled.map((row) => row.name))
  const colors = allMissingRateGroups.value
    .filter((group) => selected.has(group.name))
    .flatMap((group) =>
      group.colors.map((color) => ({
        品名: group.name,
        颜色: color,
        单位: '码',
        树形分类: group.treeCategory || '',
      })),
    )
  try {
    await ElMessageBox.confirm(
      `将补入 ${filled.length} 个品名的产品资料并写入出码率，随后按新系数重算。`,
      '应用出码率',
      { type: 'warning', confirmButtonText: '确定', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  const applied = await applyRates({
    rates: filled.map((row) => ({ 品名: row.name, 出码率: row.rate })),
    colors,
    sourceFiles: ['新增缺出码率'],
    successText: (result) => `已写入 ${result.addedSku} 个 SKU / ${result.addedRate} 条出码率`,
  })
  if (!applied) return
  const nextNames = new Set(appliedRateNames.value)
  for (const row of filled) nextNames.add(normalizeDiffKey(row.name))
  appliedRateNames.value = nextNames
  const nextDraft = { ...rateDraft.value }
  for (const row of filled) delete nextDraft[row.name]
  rateDraft.value = nextDraft
}

// 页头只留两段：数据日 20261025 · 业务日 20261026，日期一律 YYYYMMDD。
const headMeta = computed(() => {
  const entry = current.value
  if (!entry) return ''
  const parts = []
  const to = entry.dataDate
  if (to) {
    parts.push(`数据日 ${digitsOf(to)}`)
  } else {
    parts.push(formatFullMoment(entry.at))
  }
  if (entry.businessDate) parts.push(`业务日 ${digitsOf(entry.businessDate)}`)
  return parts.join(' · ')
})

function digitsOf(dateKey) {
  return String(dateKey ?? '').replace(/\D/g, '')
}

function entryLabel(entry) {
  return entry?.dataDate ? `数据截至 ${entry.dataDate}` : formatFullMoment(entry?.at)
}

function matchesFilter(row, key) {
  if (key === 'all') return true
  if (key === 'added') return row.kind === 'added'
  if (key === 'missingRate') return false
  return row.kind === key
}

const counts = computed(() => {
  const result = {}
  for (const item of FILTERS) {
    if (item.key === 'missingRate') {
      result[item.key] = allMissingRateGroups.value.length
      continue
    }
    result[item.key] = rows.value.filter((row) => matchesFilter(row, item.key)).length
  }
  return result
})

const filteredRows = computed(() => {
  if (filter.value === 'missingRate') return []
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

function compareNatural(a, b) {
  return String(a ?? '').localeCompare(String(b ?? ''), 'zh-CN', { numeric: true })
}

function kindOrder(kind) {
  const order = KIND_SUMMARY_ORDER.indexOf(kind)
  return order < 0 ? KIND_SUMMARY_ORDER.length : order
}

// 按品名归组；组内先按颜色自然序，同一 SKU 的多条变化再按类型排序。
const productGroups = computed(() => {
  const groupsByProduct = new Map()
  for (const row of filteredRows.value) {
    const product = String(row.product ?? '').trim() || '—'
    let group = groupsByProduct.get(product)
    if (!group) {
      group = {
        id: `product:${product}`,
        product,
        rows: [],
        colors: new Set(),
        amount: 0,
        kindCounts: new Map(),
      }
      groupsByProduct.set(product, group)
    }
    group.rows.push(row)
    group.colors.add(String(row.color ?? '').trim() || '—')
    group.amount += Number(row.amount) || 0
    group.kindCounts.set(row.kind, (group.kindCounts.get(row.kind) ?? 0) + 1)
  }
  const groups = [...groupsByProduct.values()]
  for (const group of groups) {
    group.rows.sort((a, b) => {
      const colorOrder = compareNatural(a.color, b.color)
      if (colorOrder !== 0) return colorOrder
      const order = kindOrder(a.kind) - kindOrder(b.kind)
      if (order !== 0) return order
      return (Number(b.amount) || 0) - (Number(a.amount) || 0)
    })
    group.kindSummary = KIND_SUMMARY_ORDER.map((kind) => ({
      kind,
      label: KIND_LABELS[kind],
      count: group.kindCounts.get(kind) ?? 0,
    })).filter((entry) => entry.count > 0)
  }
  groups.sort((a, b) => compareNatural(a.product, b.product))
  return groups
})

const orderedRows = computed(() => productGroups.value.flatMap((group) => group.rows))

const allExpanded = computed(
  () =>
    productGroups.value.length > 0 &&
    productGroups.value.every((group) => !collapsedProducts.value.has(group.id)),
)

function toggleProduct(productId) {
  const next = new Set(collapsedProducts.value)
  if (next.has(productId)) next.delete(productId)
  else next.add(productId)
  collapsedProducts.value = next
}

function toggleAllProducts() {
  collapsedProducts.value = allExpanded.value
    ? new Set(productGroups.value.map((group) => group.id))
    : new Set()
}

function groupAmountTitle(group) {
  return `当前筛选下 ${group.rows.length} 条变化的公斤合计（回货与进入生产不抵消）`
}

const emptyText = computed(() => {
  const active = FILTERS.find((item) => item.key === filter.value)
  return filter.value === 'all'
    ? '这次导入没有 SKU 或生产中变动'
    : `${active?.label ?? ''}：这次没有变动`
})

const footText = computed(() => `共 ${formatValue(filteredRows.value.length)} 行`)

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
  if (value === null || value === undefined || value === '') return '—'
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
  for (const row of orderedRows.value) {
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
        : row.kind === 'added'
          ? '导入后进入主面板（导入前没有这个 SKU）'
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
            :placeholder="filter === 'missingRate' ? '搜索品名' : '品名 / 颜色 / SKU'"
            :aria-label="filter === 'missingRate' ? '按品名搜索' : '按品名、颜色或 SKU 搜索变动'"
            clearable
          />
        </div>

        <template v-if="filter === 'missingRate'">
          <div class="rate-gap">
            <div v-if="recomputeProgress.running || rateBusy" class="rate-gap__progress" role="status">
              正在按新出码率重算 {{ recomputeProgress.percent }}%<span v-if="recomputeProgress.message">
                · {{ recomputeProgress.message }}</span
              >
            </div>
            <div class="diff-table-wrap">
              <table class="diff-table rate-gap__table">
                <colgroup>
                  <col style="width: 38%" />
                  <col style="width: 12%" />
                  <col style="width: 28%" />
                  <col style="width: 22%" />
                </colgroup>
                <thead>
                  <tr>
                    <th scope="col">品名（SPU）</th>
                    <th scope="col" class="diff-cell-center">颜色数</th>
                    <th scope="col">颜色</th>
                    <th scope="col">出码率</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="group in pagedMissingRateGroups" :key="group.name">
                    <td :title="group.name">{{ group.name }}</td>
                    <td class="diff-cell-center">{{ group.colors.length }}</td>
                    <td class="rate-gap__colors" :title="group.colors.join('、')">
                      {{ group.colors.join('、') }}
                    </td>
                    <td>
                      <input
                        v-model="rateDraft[group.name]"
                        class="rate-gap__input"
                        type="number"
                        min="0"
                        step="0.01"
                        placeholder="待填"
                        :aria-label="`${group.name} 的出码率`"
                      />
                    </td>
                  </tr>
                  <tr v-if="!pagedMissingRateGroups.length">
                    <td colspan="4" class="diff-empty">
                      {{ keyword ? '没有匹配的品名' : '本次导入没有新增缺出码率的 SPU' }}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div class="diff-foot">
              <span class="diff-foot__meta">
                <span>{{ allMissingRateGroups.length }} 个 SPU / {{ missingRateSkuCount }} 个 SKU</span>
                <template v-if="missingRatePageCount > 1">
                  <button
                    type="button"
                    class="diff-foot__toggle"
                    :disabled="ratePage <= 1"
                    @click="ratePage -= 1"
                  >
                    上一页
                  </button>
                  <span>{{ ratePage }} / {{ missingRatePageCount }}</span>
                  <button
                    type="button"
                    class="diff-foot__toggle"
                    :disabled="ratePage >= missingRatePageCount"
                    @click="ratePage += 1"
                  >
                    下一页
                  </button>
                </template>
              </span>
              <span class="rate-gap__actions">
                <span class="rate-gap__hint">{{
                  hasSnapshot
                    ? '填完点确定，写入字典并重算主面板'
                    : '还没有分表快照：写入字典后下次正常导入生效'
                }}</span>
                <ElButton
                  type="primary"
                  size="small"
                  :loading="rateBusy"
                  :disabled="!filledRateRows.length || rateBusy"
                  @click="applyRateDrafts"
                >
                  确定{{ filledRateRows.length ? `（应用 ${filledRateRows.length} 个）` : '' }}
                </ElButton>
              </span>
            </div>
          </div>
        </template>

        <template v-else>
        <div class="diff-table-wrap">
          <table class="diff-table">
            <colgroup>
              <col style="width: 25%" />
              <col style="width: 17%" />
              <col style="width: 13%" />
              <col style="width: 19%" />
              <col style="width: 26%" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col" class="diff-cell-center">品名</th>
                <th scope="col" class="diff-cell-center">颜色</th>
                <th scope="col">原状态</th>
                <th scope="col">新状态</th>
                <th scope="col">变化数量（公斤）</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="group in productGroups" :key="group.id">
                <tr
                  class="diff-row-group"
                  :aria-expanded="!collapsedProducts.has(group.id)"
                  @click="toggleProduct(group.id)"
                >
                  <td class="diff-cell-center">
                    <span class="diff-product">
                      <span
                        class="diff-caret"
                        :class="{ 'diff-caret--expanded': !collapsedProducts.has(group.id) }"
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
                      <span class="diff-product-text" :title="group.product">{{ group.product }}</span>
                    </span>
                  </td>
                  <td class="diff-cell-center diff-group-color">{{ group.colors.size }} 色</td>
                  <td colspan="2" class="diff-summary">
                    <span
                      v-for="item in group.kindSummary"
                      :key="item.kind"
                      class="diff-summary-tag"
                      :class="`diff-summary-tag--${item.kind}`"
                      >{{ item.label }} {{ item.count }}</span
                    >
                  </td>
                  <td class="diff-amount" :title="groupAmountTitle(group)">
                    {{ formatValue(group.amount) }}
                  </td>
                </tr>
                <template v-if="!collapsedProducts.has(group.id)">
                  <tr
                    v-for="(row, rowIndex) in group.rows"
                    :key="`${group.id}:${row.skuId}:${row.kind}:${row.from}:${rowIndex}`"
                    class="diff-row-child"
                    :title="row.skuId"
                  >
                    <td class="diff-cell-center">
                      <span class="diff-product">
                        <span class="diff-product-text" :title="row.product || '—'">{{
                          row.product || '—'
                        }}</span>
                      </span>
                    </td>
                    <td class="diff-cell-center">
                      <span class="diff-color-text" :title="row.color || '—'">{{
                        row.color || '—'
                      }}</span>
                    </td>
                    <td
                      class="diff-from"
                      :class="{ 'is-external': row.from === 'external' }"
                      :title="row.from === 'external' ? EXTERNAL_HINT : ''"
                    >{{ stateLabel(row.from) }}</td>
                    <td class="diff-to" :class="toClass(row)" :title="rowLabel(row)">
                      <span class="diff-state-text">{{ rowLabel(row) }}</span>
                      <span v-if="row.kind === 'added'" class="diff-badge diff-badge--new">新增</span>
                      <span
                        v-else-if="row.review && row.to !== 'voided'"
                        class="diff-badge diff-badge--review"
                        title="排期行无法唯一匹配（重复行，或上一份快照还没有排期明细），未自动作废，请手工核对"
                      >待核实</span>
                    </td>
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
                  </tr>
                </template>
              </template>
              <tr v-if="!productGroups.length">
                <td colspan="5" class="diff-empty">{{ emptyText }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="diff-foot">
          <span class="diff-foot__meta">
            <span>{{ footText }}</span>
            <button
              v-if="productGroups.length"
              type="button"
              class="diff-foot__toggle"
              @click="toggleAllProducts"
            >
              {{ allExpanded ? '全部收起' : '全部展开' }}
            </button>
          </span>
          <ElButton size="small" :disabled="!filteredRows.length" @click="exportRows">
            导出 Excel
          </ElButton>
        </div>
        </template>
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

/* 固定列宽：品名、颜色两列单独对齐，同品名父行与颜色子行一一对应 */
.diff-table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
}

.diff-table th,
.diff-table td {
  padding: 0 12px;
  overflow: hidden;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.diff-table th.diff-cell-center,
.diff-table td.diff-cell-center {
  text-align: center;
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

.diff-row-group td {
  background: #f8fafb;
  cursor: pointer;
  font-weight: 600;
}

.diff-row-group .diff-product {
  color: var(--industrial-text);
}

.diff-product {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  max-width: 100%;
  min-width: 0;
  vertical-align: middle;
}

.diff-product-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.diff-row-child .diff-product-text {
  color: var(--industrial-muted);
  font-weight: 400;
}

.diff-color-text {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: middle;
  white-space: nowrap;
}

.diff-caret {
  display: inline-flex;
  flex: 0 0 12px;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 12px;
  color: var(--industrial-muted);
  transition: transform 0.12s ease;
}

.diff-caret svg {
  width: 10px;
  height: 10px;
}

.diff-caret--expanded {
  transform: rotate(90deg);
}

.diff-table td.diff-group-color {
  color: var(--industrial-muted);
  font-weight: 400;
}

/* 父行状态列的分项条数标签；多条时允许换行，不挤压数值列 */
.diff-table td.diff-summary {
  padding-top: 4px;
  padding-bottom: 4px;
  font-weight: 400;
  white-space: normal;
}

.diff-summary-tag {
  display: inline-flex;
  align-items: center;
  margin: 1px 4px 1px 0;
  padding: 0 5px;
  border-radius: 2px;
  background: rgba(63, 113, 141, 0.1);
  color: #315e77;
  font-size: 10px;
  line-height: 16px;
}

.diff-summary-tag--voided {
  background: rgba(184, 79, 72, 0.1);
  color: var(--industrial-danger);
}

.diff-summary-tag--toStock {
  background: rgba(85, 112, 91, 0.12);
  color: #55705b;
}

.diff-summary-tag--added,
.diff-summary-tag--removed {
  background: rgba(142, 122, 145, 0.14);
  color: #7a5f7f;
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

.diff-foot__meta {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

.diff-foot__toggle {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--industrial-primary);
  font: inherit;
  cursor: pointer;
}

.diff-foot__toggle:hover {
  text-decoration: underline;
}

.rate-gap {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  flex-direction: column;
}

.rate-gap__progress {
  padding: 6px 12px;
  border-bottom: 1px solid var(--industrial-grid-light);
  background: #f5f9fa;
  color: var(--industrial-primary);
  font-size: 11.5px;
}

.rate-gap__colors {
  color: var(--industrial-muted);
}

.rate-gap__input {
  width: 100%;
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--industrial-grid);
  border-radius: 2px;
  background: var(--industrial-surface);
  font: inherit;
  font-size: 12px;
}

.rate-gap__actions {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
}

.rate-gap__hint {
  color: var(--industrial-muted);
}
</style>
