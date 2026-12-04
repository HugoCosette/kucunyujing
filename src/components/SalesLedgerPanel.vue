<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElDialog, ElMessage } from 'element-plus'
import { useRouter } from 'vue-router'
import { businessDate } from '@/utils/businessClock'
import { useSalesLedgerBackfill } from '@/composables/useSalesLedgerBackfill'
import { MAIN_PANEL } from '@/data/panels'
import { refreshSalesCoverage, salesCoverage } from '@/data/salesCoverage'
import { addSalesLedgerIgnore, removeSalesLedgerIgnore } from '@/data/salesLedger'
import { loadSeedMeta } from '@/data/salesLedgerSeed'
import { debugMode } from '@/data/debugMode'
import SalesLedgerHeat from '@/components/SalesLedgerHeat.vue'
import SalesLedgerStorageDialog from '@/components/SalesLedgerStorageDialog.vue'

// 销售明细湖子面板：一块只读状态条 + 一张「一年覆盖」日历 + 一个补导入口。
// 日历本身就是操作面：点白格＝忽略这天，点蓝格＝恢复提醒，按住拖动＝整段切换；
// 不再有单独的缺口清单，也不再有用来说明口径的长文字（需要解释的都进 ⓘ）。
const router = useRouter()
const coverage = salesCoverage
const busy = ref(false)
const seedInfo = ref(null)

// 湖里正好是内置种子那一份（还没做过正常导入）时，明确标一句「这一年是哪来的」
const isSeedOnly = computed(() => {
  const seed = seedInfo.value
  const one = coverage.value
  if (!seed || !one || one.empty) return false
  return one.from === seed.from && one.to === seed.to && one.months === seed.months
})

const { progress, backfill } = useSalesLedgerBackfill()
const fileInput = ref(null)
const storageVisible = ref(false)

const businessDay = computed(() => businessDate.value || '')

const percent = computed(() => {
  const total = coverage.value.windowDays || 0
  if (!total) return 0
  const ratio = ((coverage.value.coveredCount ?? 0) / total) * 100
  // 保留一位：缺 1 天时显示 99.7%，而不是四舍五入成 100% 和「缺 1 天」自相矛盾
  return Math.min(100, Math.round(ratio * 10) / 10)
})

const tone = computed(() => {
  if (coverage.value.empty) return 'empty'
  return coverage.value.ok ? 'ok' : 'warn'
})

const chip = computed(() => {
  const one = coverage.value
  if (one.empty) return '○ 未导入'
  return one.ok ? '✓ 一年完整' : `▲ 缺 ${one.missingCount} 天`
})

const footerHint = computed(() =>
  coverage.value.ok ? '明细已完整，不需要补导' : '自动识别文件里的日期，补上图中白色格子',
)

function goImport() {
  router.push({ name: MAIN_PANEL.routeName })
}

// ---- 补导销售表 Excel：唯一入口。只选一份出入库明细，其余分表用上次导入的快照顶上；
//      文件里有哪些天就补哪些天，图上的白格会自动变绿。 ----
function pickFile() {
  if (progress.running) return
  fileInput.value?.click()
}

async function onFilePicked(event) {
  const file = event.target?.files?.[0] ?? null
  if (event.target) event.target.value = ''
  if (!file) return
  await backfill(file)
  await refreshSalesCoverage()
}

// ---- 日历：点 / 拖选后切换忽略状态 ----
async function handleSelect({ days, state }) {
  if (busy.value || !days?.length) return
  busy.value = true
  try {
    if (state === 'ignored') await addSalesLedgerIgnore(days)
    else await removeSalesLedgerIgnore(days)
    await refreshSalesCoverage()
    ElMessage.success(state === 'ignored' ? `已忽略 ${days.length} 天` : `已恢复 ${days.length} 天提醒`)
  } catch (error) {
    console.warn('明细湖操作失败', error)
    ElMessage.error('操作失败：本机数据可能被其它标签页占用，刷新后再试')
  } finally {
    busy.value = false
  }
}

// ---- 导出明细（Worker 生成，主线程只负责下载）----
const exportState = ref({ running: false, percent: 0, message: '', months: [] })
const exportDialogVisible = ref(false)
const exportMonths = ref([])
let exportWorker = null

const monthRows = computed(() => coverage.value.entries.map((entry) => ({ ...entry })))

const activePercent = computed(() => (exportState.value.running ? exportState.value.percent : progress.percent))
const activeMessage = computed(() => (exportState.value.running ? exportState.value.message : progress.message))

const exportRowCount = computed(() =>
  monthRows.value
    .filter((row) => exportMonths.value.includes(row.month))
    .reduce((sum, row) => sum + (row.rowCount ?? 0), 0),
)

function openExportDialog() {
  if (exportState.value.running || !monthRows.value.length) return
  exportMonths.value = monthRows.value.map((row) => row.month)
  exportDialogVisible.value = true
}

function toggleExportMonth(month) {
  const set = new Set(exportMonths.value)
  if (set.has(month)) set.delete(month)
  else set.add(month)
  exportMonths.value = [...set].sort()
}

function selectAllExportMonths() {
  exportMonths.value = monthRows.value.map((row) => row.month)
}

function clearExportMonths() {
  exportMonths.value = []
}

function finishExport() {
  exportWorker?.terminate()
  exportWorker = null
  exportState.value = { running: false, percent: 0, message: '', months: [] }
}

function downloadBytes(bytes, fileName) {
  const blob = new Blob([bytes], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

async function startExport() {
  const months = [...exportMonths.value].sort()
  if (!months.length) {
    ElMessage.warning('至少选一个月')
    return
  }
  exportDialogVisible.value = false
  exportState.value = { running: true, percent: 0, message: '准备导出…', months }
  exportWorker = new Worker(new URL('../workers/ledgerExportWorker.js', import.meta.url), {
    type: 'module',
  })
  exportWorker.onmessage = (event) => {
    const data = event.data ?? {}
    if (data.type === 'progress') {
      exportState.value = {
        ...exportState.value,
        percent: data.percent ?? 0,
        message: data.message ?? '',
      }
      return
    }
    if (data.type === 'error') {
      finishExport()
      ElMessage.error(`导出失败：${data.message}`)
      return
    }
    if (data.type === 'done') {
      const bytes = new Uint8Array(data.buffer)
      const range =
        months.length === 1 ? months[0] : `${months[0]}_${months[months.length - 1]}`
      downloadBytes(bytes, `销售明细湖-${range}.xlsx`)
      const count = Number(data.rowCount) || 0
      finishExport()
      ElMessage.success(`已导出 ${count.toLocaleString('zh-CN')} 行明细`)
    }
  }
  exportWorker.onerror = (event) => {
    finishExport()
    ElMessage.error(`导出失败：${event.message || '未知错误'}`)
  }
  exportWorker.postMessage({ type: 'export', months })
}

onMounted(() => {
  void refreshSalesCoverage()
  void loadSeedMeta().then((meta) => {
    seedInfo.value = meta
  })
})

onBeforeUnmount(() => {
  exportWorker?.terminate()
  exportWorker = null
})
</script>

<template>
  <section class="ledger-panel">
    <!-- 状态：只读展示 -->
    <section class="ledger-status" :data-tone="tone">
      <div class="ledger-status__top">
        <span class="ledger-status__chip">{{ chip }}</span>
        <span class="ledger-status__dates">
          <span>窗口 <b>{{ coverage.windowStart }} ~ {{ coverage.windowEnd }}</b></span>
          <template v-if="businessDay">
            <span class="dot">·</span>
            <span>业务日 <b>{{ businessDay }}</b></span>
          </template>
          <i
            class="ledger-info"
            title="窗口＝今天往前一年到昨天；业务日＝导入数据日 + 1，全系统计算都以业务日为准。"
            >i</i
          >
        </span>
        <span class="ledger-status__spacer"></span>
        <span v-if="!coverage.empty" class="ledger-status__pct">已覆盖 <b>{{ percent }}%</b></span>
      </div>
      <div v-if="!coverage.empty" class="ledger-status__stats">
        <span><b>{{ coverage.dataDayCount }}</b>天有数据</span>
        <span><b>{{ coverage.ignoreDays.length }}</b>天已忽略</span>
        <span class="ledger-status__window">
          湖内 {{ coverage.months }} 个月 · 已存 {{ coverage.rowCount.toLocaleString('zh-CN') }} 行 ·
          参与计算 {{ coverage.activeMonths }} 个月
        </span>
        <span v-if="isSeedOnly" class="ledger-status__note">
          内置历史明细 · 截至 {{ seedInfo.to }}（导入一次即可按它出报表）
        </span>
      </div>
      <div class="ledger-status__meter"><i :style="{ width: `${percent}%` }"></i></div>
    </section>

    <!-- 一年覆盖：日历就是操作面 -->
    <section class="ledger-card">
      <header class="ledger-card__head">
        <h2>一年覆盖</h2>
        <span v-if="!coverage.empty" class="ledger-card__range">
          参与计算 {{ coverage.activeFrom }} ~ {{ coverage.activeTo }}
        </span>
        <span v-if="debugMode" class="ledger-debug-badge">调试模式 · 允许数据日回退</span>
      </header>
      <div class="ledger-card__body">
        <SalesLedgerHeat
          :days="coverage.dayStatus"
          :today="coverage.systemDay"
          :active-months="coverage.activeMonthKeys"
          :data-date="coverage.dataDate"
          :disabled="busy || progress.running"
          @select="handleSelect"
        />
        <div class="ledger-heat-foot">
          <span class="lg"><i class="sw sw--data"></i>有数据</span>
          <span class="lg"><i class="sw sw--ignored"></i>已忽略</span>
          <span class="lg"><i class="sw sw--missing"></i>缺</span>
          <span class="lg"><i class="sw sw--today"></i>今天</span>
          <span class="lg"><i class="sw sw--active"></i>参与计算</span>
          <span class="sep">|</span>
          <span>{{ coverage.empty ? '导入后显示每天覆盖情况' : '点白格忽略该天，再点恢复；灰格是窗口外，淡色是只存档' }}</span>
        </div>
      </div>
    </section>

    <!-- 底部：一个主操作 + 两个低频入口 -->
    <footer class="ledger-actions">
      <template v-if="coverage.empty">
        <button type="button" class="btn btn--primary" @click="goImport">去需求表导入</button>
        <span class="ledger-actions__hint">先正常导入一次，明细湖才开始累积</span>
      </template>
      <template v-else>
        <button
          type="button"
          class="btn btn--primary"
          :disabled="progress.running"
          title="选一份销售表 Excel，自动识别里面有哪几天，只补这几天"
          @click="pickFile"
        >
          {{ progress.running ? '补导中…' : '补导销售表Excel' }}
        </button>
        <span class="ledger-actions__hint">{{ footerHint }}</span>
      </template>
      <span class="ledger-actions__spacer"></span>
      <template v-if="!coverage.empty">
        <button
          type="button"
          class="btn btn--text btn--sm"
          :disabled="exportState.running"
          @click="openExportDialog"
        >
          导出明细
        </button>
        <button type="button" class="btn btn--text btn--sm" @click="storageVisible = true">
          清理存储
        </button>
      </template>
      <input
        ref="fileInput"
        class="ledger-file"
        type="file"
        accept=".xlsx"
        @change="onFilePicked"
      />
    </footer>

    <div v-if="progress.running || exportState.running" class="ledger-progress">
      <div class="ledger-progress__bar" :style="{ width: `${activePercent}%` }"></div>
      <span class="ledger-progress__text">{{ activeMessage }}</span>
    </div>

    <SalesLedgerStorageDialog v-model="storageVisible" />

    <!-- 导出：先选月份范围，再在 Worker 里生成 xlsx -->
    <ElDialog
      v-model="exportDialogVisible"
      class="ui-dialog ledger-export-dialog"
      title="导出明细"
      width="460px"
      :close-on-click-modal="false"
    >
      <p class="ledger-note">
        列与明细湖一致（品名 / 颜色 / 单位 / 出库数量 / 做账日期 / 客户），按月分 sheet、行按日期升序。
      </p>
      <div class="ledger-export-toolbar">
        <span class="ledger-export-hint">选择月份（默认全部）</span>
        <button type="button" class="btn btn--text btn--sm" @click="selectAllExportMonths">全选</button>
        <button type="button" class="btn btn--text btn--sm" @click="clearExportMonths">清空</button>
      </div>
      <div class="ledger-export-months">
        <label v-for="row in monthRows" :key="row.month" class="ledger-export-month">
          <input
            type="checkbox"
            :checked="exportMonths.includes(row.month)"
            @change="toggleExportMonth(row.month)"
          />
          <span>{{ row.month }}（{{ (row.rowCount ?? 0).toLocaleString('zh-CN') }} 行）</span>
        </label>
      </div>
      <template #footer>
        <div class="ledger-export-footer">
          <span class="ledger-export-hint">
            已选 {{ exportMonths.length }} 个月 · {{ exportRowCount.toLocaleString('zh-CN') }} 行
          </span>
          <button type="button" class="btn btn--sm" @click="exportDialogVisible = false">取消</button>
          <button type="button" class="btn btn--sm btn--primary" @click="startExport">开始导出</button>
        </div>
      </template>
    </ElDialog>
  </section>
</template>

<style scoped>
.ledger-panel {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding-right: 2px;
}

/* —— 状态条（只读） —— */
.ledger-status {
  flex: 0 0 auto;
  padding: 9px 12px 10px;
  border: 1px solid var(--industrial-grid);
  border-left: 4px solid var(--industrial-primary);
  border-radius: 4px;
  background: var(--industrial-surface);
}

.ledger-status[data-tone='warn'] {
  border-left-color: var(--industrial-replenish);
  background: #fdf9f0;
}

.ledger-status[data-tone='ok'] {
  border-left-color: var(--industrial-normal);
  background: #f0f5f1;
}

.ledger-status[data-tone='empty'] {
  border-left-color: var(--industrial-grid-light);
}

.ledger-status__top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
}

.ledger-status__chip {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.2px;
  white-space: nowrap;
}

.ledger-status[data-tone='warn'] .ledger-status__chip {
  color: #8a6a24;
}

.ledger-status[data-tone='ok'] .ledger-status__chip {
  color: #4b6650;
}

.ledger-status[data-tone='empty'] .ledger-status__chip {
  color: var(--industrial-muted);
}

.ledger-status__dates {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  color: var(--industrial-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.ledger-status__dates b {
  color: var(--industrial-text);
  font-weight: 600;
}

.ledger-status__dates .dot {
  color: var(--industrial-grid-light);
}

.ledger-status__spacer {
  flex: 1 1 auto;
}

.ledger-status__pct {
  color: var(--industrial-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.ledger-status__pct b {
  color: var(--industrial-text);
  font-size: 14px;
  font-weight: 600;
}

.ledger-status__stats {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 22px;
  margin-top: 8px;
  color: var(--industrial-muted);
  font-size: 12px;
}

.ledger-status__stats b {
  margin-right: 4px;
  color: var(--industrial-text);
  font-size: 14px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.ledger-status__note {
  color: var(--industrial-primary);
  font-size: 12px;
}

/* 「湖内 16 个月 · 已存 N 行 · 参与计算 13 个月」：数字与月份都跟着变，等宽对齐 */
.ledger-status__window {
  font-variant-numeric: tabular-nums;
}

.ledger-status__meter {
  height: 6px;
  margin-top: 7px;
  overflow: hidden;
  border-radius: 3px;
  background: var(--industrial-unavailable);
}

.ledger-status__meter > i {
  display: block;
  height: 100%;
  background: var(--industrial-replenish);
  transition: width 0.25s ease;
}

.ledger-status[data-tone='ok'] .ledger-status__meter > i {
  background: var(--industrial-normal);
}

.ledger-status[data-tone='empty'] .ledger-status__meter > i {
  background: var(--industrial-grid-light);
}

/* 口径说明统一收进这个 ⓘ */
.ledger-info {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  border: 1px solid var(--industrial-grid);
  border-radius: 50%;
  color: var(--industrial-muted);
  font-size: 10px;
  font-style: normal;
  line-height: 1;
  cursor: help;
}

/* —— 一年覆盖卡片 —— */
.ledger-card {
  flex: 0 0 auto;
  border: 1px solid var(--industrial-grid);
  border-radius: 4px;
  background: var(--industrial-surface);
}

.ledger-card__head {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 34px;
  padding: 0 10px;
  border-bottom: 1px solid var(--industrial-grid-light);
}

.ledger-card__head h2 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
}

/* 卡片右上角：参与计算的精确区间（矩形框只能表达整月） */
.ledger-card__range {
  margin-left: auto;
  color: var(--industrial-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.ledger-card__body {
  padding: 8px 10px 9px;
}

.ledger-heat-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 14px;
  margin-top: 9px;
  color: var(--industrial-muted);
  font-size: 11px;
}

.ledger-heat-foot .lg {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}

.ledger-heat-foot .sw {
  width: 10px;
  height: 10px;
  border-radius: 2px;
}

.sw--data {
  background: #4d7d61;
}

.sw--ignored {
  background: #3f718d;
}

.sw--missing {
  border: 1px solid #8195a0;
  background: #fff;
}

/* 参与计算：10×10 虚线描边方块，对应日历上的矩形框 */
.sw--active {
  border: 1px dashed #5a6b78;
  background: transparent;
}

.sw--today {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  background: #eef2f5;
  border: 1px solid #5a6b78;
  color: #3f4e57;
  font-size: 9px;
  font-style: normal;
  font-weight: 700;
  line-height: 1;
}

.ledger-heat-foot .sep {
  color: var(--industrial-grid-light);
}

/* —— 底部操作 —— */
.ledger-actions {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 2px;
}

.ledger-actions__hint {
  color: var(--industrial-muted);
  font-size: 11.5px;
  line-height: 1.5;
}

.ledger-actions__spacer {
  flex: 1 1 auto;
}

.ledger-file {
  display: none;
}

.ledger-progress {
  position: relative;
  flex: 0 0 auto;
  height: 18px;
  overflow: hidden;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
  background: var(--industrial-page);
}

.ledger-progress__bar {
  height: 100%;
  background: var(--industrial-primary);
  transition: width 0.2s ease;
}

.ledger-progress__text {
  position: absolute;
  inset: 0;
  color: var(--industrial-text);
  font-size: 11px;
  line-height: 16px;
  text-align: center;
}
</style>

<!-- 弹窗会被 Element Plus 挂到 body，相关样式走全局类 -->
<style>
.ledger-export-dialog .ledger-note {
  margin: 0 0 8px;
  color: var(--industrial-muted);
  font-size: 11.5px;
  line-height: 1.6;
}

.ledger-export-dialog .ledger-export-hint {
  color: var(--industrial-muted);
  font-size: 11.5px;
  line-height: 1.5;
}

.ledger-export-dialog .ledger-export-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 2px 0 6px;
}

.ledger-export-dialog .ledger-export-months {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 4px 10px;
  max-height: 320px;
  padding: 8px 10px;
  overflow: auto;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
  background: var(--industrial-page);
}

.ledger-export-dialog .ledger-export-month {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 4px;
  border-radius: 2px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}

.ledger-export-dialog .ledger-export-month:hover {
  background: var(--row-hover);
}

.ledger-export-dialog .ledger-export-month input {
  margin: 0;
  cursor: pointer;
}

.ledger-export-dialog .ledger-export-footer {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ledger-export-dialog .ledger-export-footer .ledger-export-hint {
  flex: 1 1 auto;
}
</style>
