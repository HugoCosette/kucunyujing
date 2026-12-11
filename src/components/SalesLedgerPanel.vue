<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElDialog, ElMessage } from 'element-plus'
import { useRouter } from 'vue-router'
import { businessDate } from '@/utils/businessClock'
import { useSalesLedgerBackfill } from '@/composables/useSalesLedgerBackfill'
import { MAIN_PANEL } from '@/data/panels'
import { isServerMode } from '@/data/repo'
import { refreshSalesCoverage, salesCoverage } from '@/data/salesCoverage'
import { addSalesLedgerIgnore, removeSalesLedgerIgnore } from '@/data/salesLedger'
import { loadSeedMeta } from '@/data/salesLedgerSeed'
import { debugMode } from '@/data/debugMode'
import SalesLedgerHeat from '@/components/SalesLedgerHeat.vue'
import SalesLedgerStorageDialog from '@/components/SalesLedgerStorageDialog.vue'
import SalesHolidayDialog from '@/components/SalesHolidayDialog.vue'

// 销售明细湖子面板：一块只读状态条 + 一张「销售日历」+ 一个补导入口。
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
const holidayVisible = ref(false)

// 日历 hover 读数：格子里没有日号了，靠这一行把「哪一天 · 什么情况」读出来
const hovered = ref(null)
const hoverText = computed(() => {
  const one = hovered.value
  if (!one) return '点格子可忽略 / 恢复'
  const role = { 今: '今天', 数: '数据日', 业: '业务日' }[one.role]
  if (role) return `${one.day} · ${role}`
  if (coverage.value.systemDay && one.day > coverage.value.systemDay) return `${one.day} · 未来日`
  const state =
    { data: '已导入', ignored: '已忽略 · 点恢复', missing: '尚未导入 · 点忽略' }[one.state] ??
    '没有数据'
  return `${one.day} · ${state}`
})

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

// 状态条只留「缺几天 + 覆盖率 + 业务日」，其余口径都塞进这一个 ⓘ 的 title
const infoText = computed(() => {
  const one = coverage.value
  const lines = [
    `覆盖窗口 ${one.windowStart} ~ ${one.windowEnd}（今天往前一年到昨天，窗口外不算缺）`,
    `业务日 ${businessDay.value || '—'} ＝ 导入数据日 + 1，全系统计算以它为准；数据日 ${one.dataDate || '—'}，晚于它的天视为排期已到、明细未到`,
  ]
  if (!one.empty) {
    lines.push(
      `参与计算 ${one.activeFrom} ~ ${one.activeTo}（虚线框内 ${one.activeMonths} 个月）；湖内存 ${one.months} 个月 / ${one.rowCount.toLocaleString('zh-CN')} 行，框外只存档、不参与计算`,
    )
    lines.push(
      `有数据 ${one.dataDayCount} 天 · 已忽略 ${one.ignoreDays.length} 天（忽略只压提醒，不改任何数字）`,
    )
  }
  if (isSeedOnly.value) {
    lines.push(`内置历史明细截至 ${seedInfo.value.to}，正常导入一次即可按自己的数据出报表`)
  }
  return lines.join('\n')
})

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
    <!-- 状态：一行说清「缺几天」，窗口 / 月份 / 行数等口径收进 ⓘ -->
    <section class="ledger-status" :data-tone="tone">
      <span class="ledger-status__chip">{{ chip }}</span>
      <template v-if="!coverage.empty">
        <span class="ledger-status__meter" aria-hidden="true">
          <i :style="{ width: `${percent}%` }"></i>
        </span>
        <span class="ledger-status__pct">{{ percent }}%</span>
      </template>
      <i class="ledger-info" :title="infoText">i</i>
    </section>

    <!-- 销售日历：日历就是操作面 -->
    <section class="ledger-card">
      <header class="ledger-card__head">
        <h2>销售日历</h2>
        <span v-if="businessDay" class="ledger-card__day">业务日 <b>{{ businessDay }}</b></span>
        <span v-if="debugMode" class="ledger-debug-badge">调试模式 · 允许数据日回退</span>
        <div v-if="!coverage.empty" class="ledger-legend">
          <span class="lg"><i class="sw sw--data"></i>有数据</span>
          <span class="lg"><i class="sw sw--missing"></i>缺</span>
          <span class="lg"><i class="sw sw--ignored"></i>已忽略</span>
          <span class="ledger-legend__hint">{{ hoverText }}</span>
        </div>
      </header>
      <div class="ledger-card__body">
        <SalesLedgerHeat
          :days="coverage.dayStatus"
          :today="coverage.systemDay"
          :active-months="coverage.activeMonthKeys"
          :data-date="coverage.dataDate"
          :business-day="businessDay"
          :disabled="busy || progress.running"
          @select="handleSelect"
          @hover="hovered = $event"
        />
      </div>
    </section>

    <!-- 底部：一个主操作 + 两个低频入口 -->
    <footer class="ledger-actions">
      <template v-if="coverage.empty">
        <button
          v-if="!isServerMode"
          type="button"
          class="btn btn--primary"
          @click="goImport"
        >
          去需求表导入
        </button>
        <button
          v-else
          type="button"
          class="btn btn--primary"
          disabled
          title="明细湖改由服务端保管，导入接入后这里会显示服务端已有的日期"
        >
          去需求表导入
        </button>
        <span class="ledger-actions__hint">
          {{
            isServerMode
              ? '服务端还没有销售明细数据（导入接入后会显示在这里）；本机单机版的数据仍在浏览器里，没有被清掉'
              : '先正常导入一次，明细湖才开始累积'
          }}
        </span>
      </template>
      <template v-else>
        <button
          type="button"
          class="btn btn--primary"
          :disabled="progress.running"
          title="选一份销售表 Excel，自动识别里面有哪几天，只补这几天；白格补上就变绿"
          @click="pickFile"
        >
          {{ progress.running ? '补导中…' : '补导销售表' }}
        </button>
        <span v-if="coverage.ok" class="ledger-actions__hint">明细已完整</span>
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
        <button type="button" class="btn btn--text btn--sm" @click="holidayVisible = true">
          节假日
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
    <SalesHolidayDialog v-model="holidayVisible" />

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
  /* 正常情况下由日历区内部滚动；窗口矮到连卡片最小高度都放不下时才退回到整页滚动 */
  overflow: auto;
  overscroll-behavior: contain;
  padding-right: 2px;
}

/* —— 状态条（只读，一行） —— */
.ledger-status {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  padding: 6px 12px;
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

.ledger-status__chip {
  font-size: 13px;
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

.ledger-status__pct {
  color: var(--industrial-text);
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* 覆盖率条撑满这一行剩余宽度（日历本身就是进度条，只剩这一处需要量化） */
.ledger-status__meter {
  flex: 1 1 80px;
  min-width: 80px;
  height: 6px;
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

/* 口径说明统一收进这个 ⓘ，靠右 */
.ledger-info {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  margin-left: auto;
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

/* —— 销售日历卡片 —— */
.ledger-card {
  display: flex;
  flex: 0 1 auto;
  flex-direction: column;
  min-height: 120px;
  overflow: hidden;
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

/* 业务日紧跟标题：日历的「今天 / 窗口」都以它为准 */
.ledger-card__day {
  color: var(--industrial-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.ledger-card__day b {
  color: var(--industrial-text);
  font-weight: 600;
}

/* 卡片右上角图例：把「图怎么读」放在图上，不再单独占一行 */
.ledger-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
  margin-left: auto;
  color: var(--industrial-muted);
  font-size: 11px;
}

.ledger-legend .lg {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}

.ledger-legend .sw {
  width: 10px;
  height: 10px;
  border-radius: 2px;
}

/* hover 时这里换成「2026-03-14 · 数据日 · 有数据」，固定最小宽度避免图例左右跳动 */
.ledger-legend__hint {
  min-width: 152px;
  padding-left: 12px;
  border-left: 1px solid var(--industrial-grid-light);
  text-align: right;
  white-space: nowrap;
}

.ledger-card__body {
  flex: 1 1 auto;
  min-height: 0;
  padding: 8px 10px;
  overflow: auto;
  overscroll-behavior: contain;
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
