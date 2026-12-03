<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useRouter } from 'vue-router'
import { useDictionaryDiff } from '@/composables/useDictionaryDiff'
import { useSalesLedgerBackfill } from '@/composables/useSalesLedgerBackfill'
import { applyDictionaryPatch, spuRowsOf } from '@/utils/dictionaryPatch'
import { DIFF_KIND, buildRateGapSheets } from '@/utils/dictDiff'
import { saveWorkbook } from '@/utils/xlsxWrite'
import { readSplitSourceSnapshot } from '@/data/splitSourceSnapshot'
import { localDateKey } from '@/utils/dayRange'
import { MAIN_PANEL } from '@/data/panels'

// 缺出码率：只关心「码单位、产品资料里还没有」的 SPU —— 这批货引擎按无法换算剔除，
// 不进总表也不进销售表，所以必须人给出「一码 = 多少公斤」才会出现在报表里。
// 4,429 个 SKU 只对应 246 个品名，所以按 SPU 一行、行内填系数。

const PAGE_SIZE = 30
const router = useRouter()
const { result, loading, error, progress, meta, refresh } = useDictionaryDiff()
const { progress: recomputeProgress, recomputeAll } = useSalesLedgerBackfill()

const keyword = ref('')
const page = ref(1)
const rateDraft = ref({})
const busy = ref(false)
const hasSnapshot = ref(true)

const systemDay = computed(() => localDateKey())
const lakeEmpty = computed(() => !result.value?.stats?.lakeSkuCount)

// 面板只列「码单位、字典里没有」的 SPU（含系数已有、只差产品资料的）
const gapSpus = computed(() =>
  (result.value?.spus ?? []).filter((spu) => spu.kind === DIFF_KIND.newSpuRate),
)
const gapSkuCount = computed(() => gapSpus.value.reduce((sum, spu) => sum + spu.colors, 0))
const missingRateCount = computed(() => gapSpus.value.filter((spu) => !spu.hasRate).length)
const gapQty = computed(() => gapSpus.value.reduce((sum, spu) => sum + (spu.qty || 0), 0))
const knownRateCount = computed(() => gapSpus.value.length - missingRateCount.value)

const filtered = computed(() => {
  const word = keyword.value.trim().toLowerCase()
  if (!word) return gapSpus.value
  return gapSpus.value.filter((spu) => String(spu.name).toLowerCase().includes(word))
})
const pageCount = computed(() => Math.max(1, Math.ceil(filtered.value.length / PAGE_SIZE)))
const pagedRows = computed(() => {
  const start = (page.value - 1) * PAGE_SIZE
  return filtered.value.slice(start, start + PAGE_SIZE)
})

const filledRows = computed(() =>
  gapSpus.value
    .map((spu) => ({ name: spu.name, rate: Number(rateDraft.value[spu.name]) || 0 }))
    .filter((row) => row.rate > 0),
)

watch(keyword, () => {
  page.value = 1
})
watch(pageCount, (count) => {
  if (page.value > count) page.value = count
})

// 系数已经有的 SPU（只差产品资料）：把已有值带进输入框，点「应用」一次补齐
watch(result, (one) => {
  if (!one) return
  const next = { ...rateDraft.value }
  for (const spu of one.spus ?? []) {
    if (spu.kind !== DIFF_KIND.newSpuRate) continue
    if (spu.hasRate && spu.rate && !next[spu.name]) next[spu.name] = spu.rate
  }
  rateDraft.value = next
})

function goImport() {
  router.push({ name: MAIN_PANEL.routeName })
}

onMounted(async () => {
  await refresh()
  try {
    hasSnapshot.value = Boolean(await readSplitSourceSnapshot())
  } catch {
    hasSnapshot.value = false
  }
})

async function handleRefresh() {
  await refresh({ force: true })
}

async function handleApply() {
  const filled = filledRows.value
  if (!filled.length) {
    ElMessage.warning('还没有填写任何出码率')
    return
  }
  try {
    await ElMessageBox.confirm(
      `将补入 ${filled.length} 个品名的产品资料并写入出码率，随后重算。\n这会改变这些「码」单位 SKU 过去一年的公斤销量。`,
      '应用出码率',
      { type: 'warning', confirmButtonText: '应用', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  await writeRates(filled)
}

async function writeRates(filled) {
  busy.value = true
  try {
    const names = filled.map((row) => row.name)
    const applied = await applyDictionaryPatch({
      colors: spuRowsOf(result.value?.skus ?? [], names),
      rates: filled.map((row) => ({ 品名: row.name, 出码率: row.rate })),
      sourceFiles: ['缺出码率面板'],
    })
    rateDraft.value = {}
    ElMessage.success(
      `已写入 ${applied.addedSku} 个 SKU / ${applied.addedRate} 条出码率，${
        hasSnapshot.value ? '正在重算…' : '下次正常导入后生效'
      }`,
    )
    await refresh({ force: true })
    if (hasSnapshot.value) await recomputeAll()
  } catch (failed) {
    ElMessage.error(`应用失败：${failed instanceof Error ? failed.message : failed}`)
  } finally {
    busy.value = false
  }
}

const rateFileInput = ref(null)

async function onRateFilePicked(event) {
  const file = event.target?.files?.[0] ?? null
  if (event.target) event.target.value = ''
  if (!file || busy.value) return
  busy.value = true
  try {
    const applied = await applyDictionaryPatch({ ratesFile: file, sourceFiles: [file.name] })
    ElMessage.success(`已导入出码率：新增 ${applied.addedRate} 条（共 ${applied.rateCount} 条）`)
    await refresh({ force: true })
    if (hasSnapshot.value) await recomputeAll()
  } catch (failed) {
    ElMessage.error(`导入失败：${failed instanceof Error ? failed.message : failed}`)
  } finally {
    busy.value = false
  }
}

function handleExport() {
  if (!result.value) return
  saveWorkbook(
    buildRateGapSheets(result.value, {
      systemDay: systemDay.value,
      generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
    }),
    `缺出码率_${systemDay.value.replace(/-/g, '')}.xlsx`,
  )
}

const percentText = computed(() => {
  const one = progress.value
  return one.message ? `${one.message} ${one.percent}%` : ''
})
</script>

<template>
  <section class="gap-panel">
    <section class="gap-status" :data-tone="lakeEmpty ? 'empty' : missingRateCount ? 'warn' : 'ok'">
      <div class="gap-status__top">
        <span class="gap-status__chip">
          <template v-if="lakeEmpty">○ 明细湖为空</template>
          <template v-else-if="!missingRateCount">✓ 出码率已齐</template>
          <template v-else>▲ 缺出码率 {{ missingRateCount }} 个品名</template>
        </span>
        <template v-if="!lakeEmpty">
          <span class="gap-status__dot">·</span>
          <span><b>{{ gapSkuCount.toLocaleString('zh-CN') }}</b> 个 SKU</span>
          <span class="gap-status__dot">·</span>
          <span>出库量 <b>{{ Math.round(gapQty).toLocaleString('zh-CN') }}</b></span>
        </template>
        <span class="gap-status__spacer"></span>
        <button type="button" class="btn btn--text btn--sm" :disabled="loading" @click="handleRefresh">
          重算
        </button>
        <button type="button" class="btn btn--text btn--sm" :disabled="!gapSpus.length" @click="handleExport">
          导出清单
        </button>
      </div>
      <div v-if="!lakeEmpty" class="gap-status__meta">
        明细湖 {{ (result?.stats.lakeSkuCount ?? 0).toLocaleString('zh-CN') }} 个 SKU ↔ 字典
        {{ (result?.stats.dictSkuCount ?? 0).toLocaleString('zh-CN') }} 条
        <template v-if="meta.dictSource">
          · 来源 {{ meta.dictSource === 'override' ? '本机覆盖' : '内置字典' }}
        </template>
        <template v-if="knownRateCount"> · 已有系数 {{ knownRateCount }} 个（只差产品资料）</template>
      </div>
      <div v-if="percentText" class="gap-status__meter">
        <i :style="{ width: `${progress.percent}%` }"></i>
        <span>{{ percentText }}</span>
      </div>
      <div v-if="recomputeProgress.running" class="gap-status__meter">
        <i :style="{ width: `${recomputeProgress.percent}%` }"></i>
        <span>重算中 {{ recomputeProgress.percent }}% · {{ recomputeProgress.message }}</span>
      </div>
    </section>

    <section v-if="lakeEmpty && !loading" class="gap-card gap-empty">
      <p>{{ error || '明细湖里还没有销售明细，先导入一次再回来补出码率。' }}</p>
      <button type="button" class="btn btn--primary" @click="goImport">去需求表导入</button>
    </section>

    <section v-else class="gap-card">
      <header class="gap-card__head">
        <input v-model="keyword" class="gap-search" type="search" placeholder="搜索品名" />
        <span v-if="knownRateCount" class="gap-card__hint">
          另有 {{ knownRateCount }} 个系数已有、只差产品资料
        </span>
        <span class="gap-card__spacer"></span>
        <span class="gap-card__count">{{ filtered.length }} 个品名 · 第 {{ page }} / {{ pageCount }} 页</span>
        <button type="button" class="btn btn--text btn--sm" :disabled="page <= 1" @click="page -= 1">
          上一页
        </button>
        <button
          type="button"
          class="btn btn--text btn--sm"
          :disabled="page >= pageCount"
          @click="page += 1"
        >
          下一页
        </button>
      </header>

      <div class="gap-scroll">
        <table class="gap-table">
          <colgroup>
            <col />
            <col style="width: 88px" />
            <col style="width: 116px" />
            <col style="width: 148px" />
            <col style="width: 202px" />
          </colgroup>
          <thead>
            <tr>
              <th>品名</th>
              <th class="is-num">颜色数</th>
              <th class="is-num">出库量</th>
              <th class="is-num">出码率</th>
              <th>区间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in pagedRows" :key="row.name" :data-known="row.hasRate || undefined">
              <td class="name" :title="row.name">{{ row.name }}</td>
              <td class="is-num">{{ row.colors }}</td>
              <td class="is-num">{{ row.qty.toLocaleString('zh-CN') }}</td>
              <td class="is-num">
                <input
                  v-model="rateDraft[row.name]"
                  class="gap-input"
                  type="number"
                  min="0"
                  step="0.1"
                  placeholder="待填"
                  :title="row.hasRate ? `系数 ${row.rate} 已有，只差产品资料` : '一码等于多少公斤'"
                />
              </td>
              <td class="range">{{ row.firstDay }} ~ {{ row.lastDay }}</td>
            </tr>
            <tr v-if="!pagedRows.length">
              <td colspan="5" class="gap-muted">
                {{ keyword ? '没有匹配的品名' : '没有缺出码率的品名' }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <footer class="gap-actions">
      <button
        type="button"
        class="btn btn--primary"
        :disabled="busy || !filledRows.length"
        @click="handleApply"
      >
        应用出码率并重算{{ filledRows.length ? ` ${filledRows.length}` : '' }}
      </button>
      <button type="button" class="btn" :disabled="busy" @click="rateFileInput?.click()">
        导入出码率 Excel
      </button>
      <span class="gap-actions__hint">
        {{
          hasSnapshot
            ? '补完立刻重算，主面板随之更新'
            : '还没有分表快照：写进字典后，等下次正常导入才会生效'
        }}
      </span>
      <input
        ref="rateFileInput"
        class="gap-file"
        type="file"
        accept=".xlsx"
        @change="onRateFilePicked"
      />
    </footer>

    <p class="gap-note">
      这些 SKU 现在不在主面板与销售表里（引擎按无法换算剔除，不是销量为 0）。填上「一码等于多少公斤」后才会进报表；
      「导出清单」给出的是可回导的表，填完直接选「导入出码率 Excel」。
    </p>
  </section>
</template>

<style scoped>
.gap-panel {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  flex-direction: column;
  gap: 8px;
}

.gap-status {
  flex: 0 0 auto;
  padding: 10px 12px;
  border: 1px solid var(--industrial-grid);
  border-left: 3px solid var(--industrial-primary);
  border-radius: 6px;
  background: var(--industrial-panel);
}

.gap-status[data-tone='warn'] {
  border-left-color: #b5763a;
}

.gap-status[data-tone='empty'] {
  border-left-color: var(--industrial-muted);
}

.gap-status[data-tone='ok'] {
  border-left-color: #4d7d61;
}

.gap-status__top {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  font-size: 13px;
}

.gap-status__chip {
  color: var(--industrial-text);
  font-size: 14px;
  font-weight: 600;
}

.gap-status__dot {
  color: var(--industrial-muted);
}

.gap-status__spacer {
  flex: 1 1 auto;
}

.gap-status__top b {
  color: var(--industrial-text);
  font-variant-numeric: tabular-nums;
}

.gap-status__meta {
  margin-top: 4px;
  color: var(--industrial-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.gap-status__meter {
  position: relative;
  height: 16px;
  margin-top: 6px;
  overflow: hidden;
  border-radius: 8px;
  background: var(--industrial-grid);
}

.gap-status__meter i {
  display: block;
  height: 100%;
  background: var(--industrial-primary);
  transition: width 0.2s ease;
}

.gap-status__meter span {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--industrial-text);
  font-size: 11px;
}

.gap-card {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--industrial-grid);
  border-radius: 6px;
  background: var(--industrial-panel);
}

.gap-card__head {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--industrial-grid);
}

.gap-card__hint {
  color: var(--industrial-muted);
  font-size: 12px;
}

.gap-card__spacer {
  flex: 1 1 auto;
}

.gap-card__count {
  color: var(--industrial-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.gap-search {
  width: 200px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--industrial-grid);
  border-radius: 4px;
  background: var(--industrial-panel);
  color: var(--industrial-text);
  font-size: 12px;
}

.gap-search:focus {
  outline: none;
  border-color: var(--industrial-primary);
}

/* 滚动交给外层 div：表格保持 table-layout:fixed，表头与数据列宽才不会脱钩 */
.gap-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}

.gap-table {
  width: 100%;
  max-width: 1080px;
  table-layout: fixed;
  border-collapse: collapse;
  font-size: 12px;
}

.gap-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 7px 10px;
  border-bottom: 1px solid var(--industrial-grid);
  background: var(--industrial-panel);
  color: var(--industrial-muted);
  font-weight: 600;
  text-align: left;
  white-space: nowrap;
}

.gap-table td {
  height: 30px;
  padding: 3px 10px;
  overflow: hidden;
  border-bottom: 1px solid var(--industrial-grid);
  color: var(--industrial-text);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.gap-table tr[data-known] td {
  background: color-mix(in srgb, #4d7d61 7%, transparent);
}

.gap-table .is-num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.gap-table .name {
  font-weight: 600;
}

.gap-table .range {
  color: var(--industrial-muted);
  font-variant-numeric: tabular-nums;
}

.gap-input {
  width: 100%;
  max-width: 108px;
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--industrial-grid);
  border-radius: 4px;
  background: var(--industrial-panel);
  color: var(--industrial-text);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.gap-input:focus {
  outline: none;
  border-color: var(--industrial-primary);
}

.gap-muted {
  padding: 26px 10px !important;
  color: var(--industrial-muted);
  text-align: center;
}

.gap-empty {
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 40px 0;
  color: var(--industrial-muted);
}

.gap-actions {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.gap-actions__hint {
  color: var(--industrial-muted);
  font-size: 12px;
}

.gap-file {
  display: none;
}

.gap-note {
  margin: 0;
  color: var(--industrial-muted);
  font-size: 12px;
  line-height: 1.5;
}
</style>
