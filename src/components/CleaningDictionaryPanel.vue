<script setup>
import { computed, onMounted, ref, shallowRef, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { buildDictionaryFromFiles } from '@/utils/cleanMerge'
import {
  invalidateCleaningCache,
  loadBundledCleaningCache,
  loadCleaningCache,
} from '@/utils/cleaningCache'
import {
  clearCleaningDictionaryOverride,
  writeCleaningDictionaryOverride,
} from '@/data/cleaningDictionary'
import { useDictionaryRateWrite } from '@/composables/useDictionaryRateWrite'

// 清洗字典 = 导入分表时「产品资料 / 出码率」缺省时用的稳定字典。
// 内置字典随代码发布、只读；这里可以单独导入产品资料 / 出码率，写成本机覆盖并立即生效。
// 这是字典的**唯一写入口**：导入分表对话框只读，不会改写这里。
const PAGE_SIZE = 50

const loading = ref(true)
const error = ref('')
const bundled = shallowRef(null)
const effective = shallowRef(null)

// 出码率写入 + 重算与「缺出码率」面板共用一份实现；保存后留在当前页，不跳回第 1 页。
const { busy, hasSnapshot, recomputeProgress, syncSnapshot, applyRates, offerRecompute } =
  useDictionaryRateWrite({ onApplied: () => refresh({ keepPage: true }) })

const productFile = shallowRef(null)
const ratesFile = shallowRef(null)
const mode = ref('merge')
const candidate = shallowRef(null)

// 明细分两列：SKU 字典（品名 × 颜色）与出码率（按品名 / SPU 一条）；搜索词两列共用，切列不丢
const viewMode = ref('sku')
const keyword = ref('')
const unitFilter = ref('all')
const skuPage = ref(1)
const ratePage = ref(1)
const rateDraft = ref({})

const productInput = ref(null)
const ratesInput = ref(null)

function errorText(value) {
  return value instanceof Error ? value.message : String(value ?? '未知错误')
}

function formatTime(iso) {
  const text = String(iso ?? '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

async function refresh({ keepPage = false } = {}) {
  loading.value = true
  error.value = ''
  try {
    const [bundledCache, effectiveCache] = await Promise.all([
      loadBundledCleaningCache(),
      loadCleaningCache(),
    ])
    bundled.value = bundledCache
    effective.value = effectiveCache
    if (!keepPage) {
      skuPage.value = 1
      ratePage.value = 1
    }
    resetRateDraft()
  } catch (failed) {
    error.value = errorText(failed)
  } finally {
    loading.value = false
  }
}

onMounted(async () => {
  await refresh()
  await syncSnapshot()
})

const skuCount = computed(() => effective.value?.productMaster?.length ?? 0)
const productCount = computed(() => {
  const names = new Set()
  for (const row of effective.value?.productMaster ?? []) names.add(row.品名)
  return names.size
})
const rateCount = computed(() => effective.value?.rates?.length ?? 0)
const sourceLabel = computed(() =>
  effective.value?.source === 'override' ? '本机覆盖' : '内置字典',
)
const updatedAt = computed(() => effective.value?.meta?.updatedAt ?? '')
const bundledSkuCount = computed(() => bundled.value?.productMaster?.length ?? 0)
const bundledRateCount = computed(() => bundled.value?.rates?.length ?? 0)

const unitStats = computed(() => {
  const stats = { 码: 0, 公斤: 0 }
  for (const row of effective.value?.productMaster ?? []) {
    if (row.单位 === '码') stats.码 += 1
    else if (row.单位 === '公斤') stats.公斤 += 1
  }
  return stats
})

const skuRows = computed(() => {
  const word = keyword.value.trim().toLowerCase()
  const rows = (effective.value?.productMaster ?? []).filter(
    (row) => unitFilter.value === 'all' || row.单位 === unitFilter.value,
  )
  if (!word) return rows
  return rows.filter((row) =>
    `${row.品名} ${row.颜色} ${row.单位} ${row.树形分类}`.toLowerCase().includes(word),
  )
})

const skuPageCount = computed(() => Math.max(1, Math.ceil(skuRows.value.length / PAGE_SIZE)))
const pagedSkuRows = computed(() => {
  const start = (skuPage.value - 1) * PAGE_SIZE
  return skuRows.value.slice(start, start + PAGE_SIZE)
})

const rateRows = computed(() => {
  const word = keyword.value.trim().toLowerCase()
  const rows = [...(effective.value?.rates ?? [])].sort((left, right) =>
    String(left.品名).localeCompare(String(right.品名), 'zh-CN'),
  )
  if (!word) return rows
  return rows.filter((row) => String(row.品名).toLowerCase().includes(word))
})

const ratePageCount = computed(() => Math.max(1, Math.ceil(rateRows.value.length / PAGE_SIZE)))
const pagedRateRows = computed(() => {
  const start = (ratePage.value - 1) * PAGE_SIZE
  return rateRows.value.slice(start, start + PAGE_SIZE)
})

// 出码率明细就地编辑：草稿以品名为键（跨分页保留），保存时只提交与当前字典不同的正数。
const rateBase = computed(() => {
  const map = new Map()
  for (const row of effective.value?.rates ?? []) map.set(row.品名, Number(row.出码率) || 0)
  return map
})

function resetRateDraft() {
  const next = {}
  for (const row of effective.value?.rates ?? []) next[row.品名] = row.出码率
  rateDraft.value = next
}

const rateChanges = computed(() => {
  const changes = []
  for (const [name, value] of Object.entries(rateDraft.value)) {
    const rate = Number(value)
    if (!(rate > 0)) continue
    const base = rateBase.value.get(name)
    if (Number.isFinite(base) && Math.abs(base - rate) < 1e-9) continue
    changes.push({ 品名: name, 出码率: rate })
  }
  return changes
})

const rateDraftInvalid = computed(
  () => Object.values(rateDraft.value).filter((value) => !(Number(value) > 0)).length,
)

watch(keyword, () => {
  skuPage.value = 1
  ratePage.value = 1
})
watch(unitFilter, () => {
  skuPage.value = 1
})
watch(skuPageCount, (count) => {
  if (skuPage.value > count) skuPage.value = count
})
watch(ratePageCount, (count) => {
  if (ratePage.value > count) ratePage.value = count
})

function rowKey(row) {
  return `${row.品名}|${row.颜色}`
}

const diff = computed(() => {
  if (!candidate.value || !effective.value) return null

  const currentSkus = new Map()
  for (const row of effective.value.productMaster ?? []) currentSkus.set(rowKey(row), row)
  const nextSkus = new Map()
  for (const row of candidate.value.productMaster ?? []) nextSkus.set(rowKey(row), row)

  let addedSku = 0
  let removedSku = 0
  let changedSku = 0
  for (const [key, row] of nextSkus) {
    const old = currentSkus.get(key)
    if (!old) addedSku += 1
    else if (old.单位 !== row.单位 || old.树形分类 !== row.树形分类) changedSku += 1
  }
  for (const key of currentSkus.keys()) {
    if (!nextSkus.has(key)) removedSku += 1
  }

  const currentRates = new Map((effective.value.rates ?? []).map((row) => [row.品名, row.出码率]))
  const nextRates = new Map((candidate.value.rates ?? []).map((row) => [row.品名, row.出码率]))
  let addedRate = 0
  let removedRate = 0
  let changedRate = 0
  const rateChanges = []
  for (const [name, rate] of nextRates) {
    if (!currentRates.has(name)) {
      addedRate += 1
      rateChanges.push({ 品名: name, from: null, to: rate })
    } else if (currentRates.get(name) !== rate) {
      changedRate += 1
      rateChanges.push({ 品名: name, from: currentRates.get(name), to: rate })
    }
  }
  for (const [name, rate] of currentRates) {
    if (!nextRates.has(name)) {
      removedRate += 1
      rateChanges.push({ 品名: name, from: rate, to: null })
    }
  }
  // 变化最大的排前面：出码率一变，这个品名过去一年的公斤销量会整段跟着变。
  rateChanges.sort(
    (left, right) =>
      Math.abs((right.to ?? 0) - (right.from ?? 0)) -
      Math.abs((left.to ?? 0) - (left.from ?? 0)),
  )

  return {
    addedSku,
    removedSku,
    changedSku,
    addedRate,
    removedRate,
    changedRate,
    rateChangeCount: rateChanges.length,
    topRateChanges: rateChanges.slice(0, 5),
    rateChanges,
    nextSkuCount: nextSkus.size,
    nextRateCount: nextRates.size,
  }
})

// 受影响的「码」单位 SKU 数：这些 SKU 的历史公斤销量会按新出码率整段重算。
const affectedCodeSkuCount = computed(() => {
  if (!diff.value) return 0
  const names = new Set(diff.value.rateChanges.map((entry) => entry.品名))
  const seen = new Set()
  let count = 0
  for (const row of [
    ...(effective.value?.productMaster ?? []),
    ...(candidate.value?.productMaster ?? []),
  ]) {
    if (String(row.单位 ?? '').trim() !== '码') continue
    const name = String(row.品名 ?? '').trim()
    if (!names.has(name)) continue
    const key = `${name}|${row.颜色}`
    if (seen.has(key)) continue
    seen.add(key)
    count += 1
  }
  return count
})

const hasSelection = computed(() => Boolean(productFile.value || ratesFile.value))

function pickProduct() {
  productInput.value?.click()
}

function pickRates() {
  ratesInput.value?.click()
}

async function previewCandidate() {
  if (!hasSelection.value) {
    candidate.value = null
    return
  }
  busy.value = true
  error.value = ''
  try {
    candidate.value = await buildDictionaryFromFiles({
      productFile: productFile.value,
      ratesFile: ratesFile.value,
      mode: mode.value,
    })
  } catch (failed) {
    candidate.value = null
    error.value = errorText(failed)
    ElMessage.error(`读取字典失败：${errorText(failed)}`)
  } finally {
    busy.value = false
  }
}

async function onProductChange(event) {
  const file = event.target.files?.[0] ?? null
  event.target.value = ''
  productFile.value = file
  await previewCandidate()
}

async function onRatesChange(event) {
  const file = event.target.files?.[0] ?? null
  event.target.value = ''
  ratesFile.value = file
  await previewCandidate()
}

watch(mode, () => {
  if (hasSelection.value) previewCandidate()
})

function clearSelection() {
  productFile.value = null
  ratesFile.value = null
  candidate.value = null
  error.value = ''
}

async function handleSave() {
  if (!candidate.value) return

  if (
    mode.value === 'replace' &&
    diff.value &&
    (diff.value.removedSku > 0 || diff.value.removedRate > 0)
  ) {
    try {
      await ElMessageBox.confirm(
        `整体替换会删除 ${diff.value.removedSku} 个 SKU 和 ${diff.value.removedRate} 条出码率，确定继续？`,
        '替换本机字典',
        { type: 'warning', confirmButtonText: '替换', cancelButtonText: '取消' },
      )
    } catch {
      return
    }
  }

  // 出码率一变，码单位 SKU 过去一年的公斤销量会整段跟着变——写之前必须说清影响。
  if (affectedCodeSkuCount.value > 0) {
    const lines = diff.value.topRateChanges
      .map((entry) => `${entry.品名}：${entry.from ?? '无'} → ${entry.to ?? '无'}`)
      .join('\n')
    const more = diff.value.rateChangeCount > diff.value.topRateChanges.length ? '\n…' : ''
    try {
      await ElMessageBox.confirm(
        `本次有 ${diff.value.rateChangeCount} 个品名的出码率变化，将重算 ${affectedCodeSkuCount.value} 个「码」单位 SKU 的历史公斤销量（过去一年全部按新系数）。\n\n${lines}${more}`,
        '出码率变更影响',
        { type: 'warning', confirmButtonText: '确定写入', cancelButtonText: '取消' },
      )
    } catch {
      return
    }
  }

  busy.value = true
  try {
    await writeCleaningDictionaryOverride({
      productMaster: candidate.value.productMaster,
      rates: candidate.value.rates,
      sourceFiles: [productFile.value?.name, ratesFile.value?.name].filter(Boolean),
    })
    invalidateCleaningCache()
    clearSelection()
    await refresh()
    ElMessage.success('已写入本机字典，后续清洗将使用新字典')
    await offerRecompute()
  } catch (failed) {
    ElMessage.error(`写入失败：${errorText(failed)}`)
  } finally {
    busy.value = false
  }
}

// 就地保存出码率：写完本机覆盖后按新系数重算主面板与销售表（没有快照时只能等下次导入）。
async function handleSaveRates() {
  const changes = rateChanges.value
  if (!changes.length) {
    ElMessage.warning('出码率没有修改')
    return
  }
  const preview = changes
    .slice(0, 3)
    .map((row) => `${row.品名} → ${row.出码率}`)
    .join('、')
  try {
    await ElMessageBox.confirm(
      `将更新 ${changes.length} 个品名的出码率（${preview}${changes.length > 3 ? ' 等' : ''}），这会把它们过去一年的公斤销量按新系数重算。\n${
        hasSnapshot.value
          ? '保存后会立即重算主面板与销售表。'
          : '还没有分表快照：保存后要等下次正常导入才会生效。'
      }`,
      '保存出码率',
      {
        type: 'warning',
        confirmButtonText: hasSnapshot.value ? '保存并重算' : '保存',
        cancelButtonText: '取消',
      },
    )
  } catch {
    return
  }
  await applyRates({
    rates: changes,
    sourceFiles: ['配置板块出码率明细'],
    successText: `已保存 ${changes.length} 个品名的出码率`,
  })
}

async function handleReset() {
  try {
    await ElMessageBox.confirm(
      '恢复随版本发布的内置字典？本机导入的覆盖会被删除。',
      '恢复内置字典',
      { type: 'warning', confirmButtonText: '恢复', cancelButtonText: '取消' },
    )
  } catch {
    return
  }

  try {
    await clearCleaningDictionaryOverride()
    invalidateCleaningCache()
    await refresh()
    ElMessage.success('已恢复内置字典')
    // 恢复后码系数又变了，页面数字同样会过期，给同一个重算入口
    await offerRecompute()
  } catch (failed) {
    ElMessage.error(`恢复失败：${errorText(failed)}`)
  }
}
</script>

<template>
  <section class="panel">
    <div class="panel__head">
      <h2 class="panel__title">SKU 字典与出码率</h2>
      <div class="panel__head-actions">
        <button type="button" class="btn btn--sm" :disabled="loading || busy" @click="refresh()">
          刷新
        </button>
      </div>
    </div>

    <div class="panel__body">
      <p class="form__note">
        导入分表时没选「产品资料 / 出码率」，清洗会使用这份字典。内置字典随版本发布、不可直接改写；
        在明细里改出码率或单独导入产品资料 / 出码率，都会保存为本机覆盖，刷新和重启都保留。
      </p>

      <div class="storage-grid">
        <div class="storage-card">
          <span class="storage-card__label">当前生效字典</span>
          <strong class="storage-card__value">{{ sourceLabel }}</strong>
        </div>
        <div class="storage-card">
          <span class="storage-card__label">SKU（品名 × 颜色）</span>
          <strong class="storage-card__value">{{ skuCount }} 条 · {{ productCount }} 个品名</strong>
        </div>
        <div class="storage-card">
          <span class="storage-card__label">出码率（按品名）</span>
          <strong class="storage-card__value">{{ rateCount }} 条</strong>
        </div>
        <div class="storage-card">
          <span class="storage-card__label">源表单位分布</span>
          <strong class="storage-card__value">{{ unitStats.码 }} 码 · {{ unitStats.公斤 }} 公斤</strong>
        </div>
        <div class="storage-card">
          <span class="storage-card__label">更新时间</span>
          <strong class="storage-card__value">{{ formatTime(updatedAt) }}</strong>
        </div>
        <div class="storage-card">
          <span class="storage-card__label">内置字典</span>
          <strong class="storage-card__value">{{ bundledSkuCount }} 条 SKU · {{ bundledRateCount }} 条出码率</strong>
        </div>
      </div>

      <p v-if="error" class="form__note">最近一次读取失败：{{ error }}</p>
      <p v-if="recomputeProgress.running" class="form__note">
        正在按新字典重算：{{ recomputeProgress.message }}（{{ recomputeProgress.percent }}%）
      </p>

      <div class="storage-block">
        <div class="storage-block__head">
          <span class="storage-block__title">单独导入更新</span>
          <span class="storage-block__hint">只更新字典，不跑分表清洗，也不影响已导入的库存</span>
        </div>

        <div class="dict-picker">
          <button type="button" class="btn btn--sm" :disabled="busy" @click="pickProduct">
            选择产品资料
          </button>
          <span class="dict-picker__file">{{ productFile?.name || '未选择' }}</span>
          <button type="button" class="btn btn--sm" :disabled="busy" @click="pickRates">
            选择出码率
          </button>
          <span class="dict-picker__file">{{ ratesFile?.name || '未选择' }}</span>
          <button
            v-if="hasSelection"
            type="button"
            class="btn btn--text btn--sm"
            :disabled="busy"
            @click="clearSelection"
          >
            清空选择
          </button>
          <input
            ref="productInput"
            type="file"
            accept=".xlsx"
            class="dict-file-input"
            @change="onProductChange"
          />
          <input
            ref="ratesInput"
            type="file"
            accept=".xlsx"
            class="dict-file-input"
            @change="onRatesChange"
          />
        </div>

        <div class="dict-mode">
          <span class="dict-mode__label">写入方式</span>
          <label class="dict-mode__option">
            <input v-model="mode" type="radio" value="merge" />
            合并（只增改，不删除）
          </label>
          <label class="dict-mode__option">
            <input v-model="mode" type="radio" value="replace" />
            整体替换（会删除未出现的条目）
          </label>
        </div>

        <p v-if="busy" class="form__note">正在读取字典…</p>

        <div v-if="diff" class="dict-diff">
          <span class="dict-diff__title">预览</span>
          <span>SKU：新增 {{ diff.addedSku }} · 变更 {{ diff.changedSku }} · 将删除 {{ diff.removedSku }}</span>
          <span>出码率：新增 {{ diff.addedRate }} · 变更 {{ diff.changedRate }} · 将删除 {{ diff.removedRate }}</span>
          <ul v-if="diff.topRateChanges.length" class="dict-diff__list">
            <li v-for="entry in diff.topRateChanges" :key="entry.品名">
              {{ entry.品名 }}：{{ entry.from ?? '无' }} → {{ entry.to ?? '无' }}
            </li>
          </ul>
          <span v-if="diff.rateChangeCount > diff.topRateChanges.length" class="dict-diff__total">
            另有 {{ diff.rateChangeCount - diff.topRateChanges.length }} 个品名的出码率变化
          </span>
          <span v-if="affectedCodeSkuCount > 0" class="dict-diff__warn">
            ⚠ 将重算 {{ affectedCodeSkuCount }} 个「码」单位 SKU 的历史公斤销量
          </span>
          <span class="dict-diff__total">写入后：{{ diff.nextSkuCount }} 条 SKU · {{ diff.nextRateCount }} 条出码率</span>
        </div>

        <div class="storage-actions">
          <button
            type="button"
            class="btn btn--primary btn--sm"
            :disabled="!candidate || busy"
            @click="handleSave"
          >
            写入本机字典
          </button>
          <button
            type="button"
            class="btn btn--sm"
            :disabled="effective?.source !== 'override' || busy"
            @click="handleReset"
          >
            恢复内置字典
          </button>
        </div>
      </div>

      <div class="storage-block">
        <div class="storage-block__head">
          <span class="storage-block__title">当前字典明细</span>
          <span class="storage-block__hint">
            {{ viewMode === 'sku' ? `${skuRows.length} 条匹配` : `${rateRows.length} 条匹配` }}
          </span>
        </div>

        <input
          v-model="keyword"
          type="search"
          class="dict-search"
          :placeholder="
            viewMode === 'sku' ? '搜索品名 / 颜色 / 单位 / 树形分类' : '搜索品名'
          "
        />

        <div class="dict-filter">
          <span class="dict-filter__label">明细</span>
          <label class="dict-mode__option">
            <input v-model="viewMode" type="radio" value="sku" />
            SKU 字典（{{ skuCount }} 条）
          </label>
          <label class="dict-mode__option">
            <input v-model="viewMode" type="radio" value="rate" />
            出码率（{{ rateCount }} 条）
          </label>
        </div>

        <template v-if="viewMode === 'sku'">
          <div class="dict-filter">
            <span class="dict-filter__label">单位</span>
            <label class="dict-mode__option">
              <input v-model="unitFilter" type="radio" value="all" />
              全部
            </label>
            <label class="dict-mode__option">
              <input v-model="unitFilter" type="radio" value="码" />
              码
            </label>
            <label class="dict-mode__option">
              <input v-model="unitFilter" type="radio" value="公斤" />
              公斤
            </label>
          </div>

          <p class="form__note">
            单位取产品资料的入库单位，只决定码要不要按出码率换算；主面板的库存 / 销量 / 在产都已折成公斤。
            码单位但品名没有出码率的 SKU 清洗时会被剔除。
          </p>

          <div class="dict-table-wrap">
            <table class="dict-table">
              <thead>
                <tr>
                  <th>品名</th>
                  <th>颜色</th>
                  <th>单位（源表）</th>
                  <th>树形分类</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in pagedSkuRows" :key="rowKey(row)">
                  <td>{{ row.品名 }}</td>
                  <td>{{ row.颜色 }}</td>
                  <td>{{ row.单位 }}</td>
                  <td>{{ row.树形分类 || '—' }}</td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="dict-pager">
            <button
              type="button"
              class="btn btn--text btn--sm"
              :disabled="skuPage <= 1"
              @click="skuPage -= 1"
            >
              上一页
            </button>
            <span>第 {{ skuPage }} / {{ skuPageCount }} 页</span>
            <button
              type="button"
              class="btn btn--text btn--sm"
              :disabled="skuPage >= skuPageCount"
              @click="skuPage += 1"
            >
              下一页
            </button>
          </div>
        </template>

        <template v-else>
          <p class="form__note">
            出码率按品名（SPU）一条，同一品名的颜色共用；码单位的 SKU 靠它换算成公斤。
            直接改下面的数值再保存，就写成本机覆盖并重算主面板与销售表。
          </p>

          <div class="dict-rate-actions">
            <button
              type="button"
              class="btn btn--primary btn--sm"
              :disabled="!rateChanges.length || busy"
              @click="handleSaveRates"
            >
              保存出码率{{ rateChanges.length ? ` ${rateChanges.length}` : '' }}
            </button>
            <button
              v-if="rateChanges.length"
              type="button"
              class="btn btn--text btn--sm"
              :disabled="busy"
              @click="resetRateDraft"
            >
              撤销修改
            </button>
            <span class="dict-rate-actions__hint">
              {{
                hasSnapshot
                  ? '保存后立即按新字典重算主面板与销售表'
                  : '还没有分表快照：保存后等下次正常导入才生效'
              }}
            </span>
          </div>
          <p v-if="rateDraftInvalid" class="dict-rate-actions__warn">
            有 {{ rateDraftInvalid }} 行是空值或 ≤ 0，保存时会跳过
          </p>

          <div class="dict-table-wrap">
            <table class="dict-table dict-table--rate">
              <thead>
                <tr>
                  <th>品名</th>
                  <th class="is-num">出码率</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in pagedRateRows" :key="row.品名">
                  <td>{{ row.品名 }}</td>
                  <td class="is-num">
                    <input
                      v-model="rateDraft[row.品名]"
                      class="dict-rate-input"
                      type="number"
                      min="0"
                      step="0.01"
                      :title="`一码等于多少公斤（当前 ${row.出码率}）`"
                    />
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="dict-pager">
            <button
              type="button"
              class="btn btn--text btn--sm"
              :disabled="ratePage <= 1"
              @click="ratePage -= 1"
            >
              上一页
            </button>
            <span>第 {{ ratePage }} / {{ ratePageCount }} 页</span>
            <button
              type="button"
              class="btn btn--text btn--sm"
              :disabled="ratePage >= ratePageCount"
              @click="ratePage += 1"
            >
              下一页
            </button>
          </div>
        </template>
      </div>
    </div>
  </section>
</template>

<style scoped>
.dict-file-input {
  display: none;
}

.storage-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 8px;
}

.storage-card {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
}

.storage-card__label {
  font-size: 12px;
  color: var(--industrial-muted);
}

.storage-card__value {
  font-size: 13px;
  font-weight: 600;
}

.storage-block {
  margin-top: 16px;
}

.storage-block__head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 6px;
}

.storage-block__title {
  font-size: 12.5px;
  font-weight: 600;
}

.storage-block__hint {
  font-size: 12px;
  color: var(--industrial-muted);
}

.storage-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.dict-picker {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.dict-picker__file {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  color: var(--industrial-muted);
}

.dict-mode {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-top: 10px;
  font-size: 12.5px;
}

.dict-mode__label {
  color: var(--industrial-muted);
}

.dict-mode__option {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.dict-diff {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 10px;
  padding: 8px 10px;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
  font-size: 12.5px;
}

.dict-diff__title {
  font-weight: 600;
}

.dict-diff__total {
  color: var(--industrial-muted);
}

.dict-diff__list {
  flex-basis: 100%;
  margin: 0;
  padding-left: 18px;
  color: var(--industrial-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.dict-diff__warn {
  flex-basis: 100%;
  color: var(--industrial-replenish);
  font-weight: 600;
}

.dict-rate-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.dict-rate-actions__hint {
  color: var(--industrial-muted);
  font-size: 12px;
}

.dict-rate-actions__warn {
  margin: 0 0 8px;
  color: var(--industrial-replenish);
  font-size: 12px;
}

.dict-rate-input {
  width: 92px;
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
  background: var(--industrial-panel);
  color: var(--industrial-text);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.dict-rate-input:focus {
  outline: none;
  border-color: var(--industrial-primary);
}

.dict-search {
  width: 100%;
  max-width: 360px;
  margin-bottom: 8px;
  padding: 4px 8px;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
  font-size: 12.5px;
}

.dict-filter {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-bottom: 8px;
  font-size: 12.5px;
}

.dict-filter__label {
  color: var(--industrial-muted);
}

.dict-table-wrap {
  max-height: 420px;
  overflow: auto;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
}

.dict-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

.dict-table th,
.dict-table td {
  padding: 5px 8px;
  text-align: left;
  border-bottom: 1px solid var(--industrial-grid-light);
  white-space: nowrap;
}

.dict-table th {
  position: sticky;
  top: 0;
  background: #f6f8f9;
  font-weight: 600;
}

.dict-table .is-num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.dict-table--rate {
  table-layout: fixed;
}

.dict-table--rate th:first-child,
.dict-table--rate td:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
}

.dict-table--rate .is-num {
  width: 96px;
}

.dict-pager {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 8px;
  font-size: 12.5px;
  color: var(--industrial-muted);
}
</style>
