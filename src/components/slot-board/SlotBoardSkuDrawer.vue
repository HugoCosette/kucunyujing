<script setup>
import { computed } from 'vue'
import {
  formatDateRange,
  formatFirstIn,
  formatInt,
  formatPercent,
  formatQty,
  formatShortDate,
  formatSignedQty,
  formatSlot,
  gradeToneClass,
  statusLabel,
} from '@/slotBoard/format'

const props = defineProps({
  row: { type: Object, default: null },
  batches: { type: Array, default: () => [] },
  areaStat: { type: Object, default: null },
  dateFrom: { type: String, default: '' },
  dateTo: { type: String, default: '' },
  dataDate: { type: String, default: '' },
  rollsPerSlot: { type: Number, default: 5 },
  batchDetail: { type: Boolean, default: false },
})

const emit = defineEmits(['open-area'])

const totalSlots = computed(
  () => (Number(props.row?.usedSlots) || 0) + (Number(props.row?.needSlots) || 0),
)

const areaRemaining = computed(() => {
  if (!props.areaStat) return null
  const value = Number(props.areaStat.remaining)
  return Number.isFinite(value) ? value : null
})

const currentStatus = computed(() => {
  const row = props.row
  if (!row) return ''
  if (!row.strategyAvailable) {
    const status = row.urgencyText || ''
    const statusKey = status.replace(/模式$/, '')
    const modeKey = String(row.modeLabel || '').replace(/模式$/, '')
    return statusKey && statusKey !== modeKey ? status : ''
  }
  return row.urgencyText || ''
})

const currentPillClass = computed(() => {
  const row = props.row
  if (!row || !row.strategyAvailable) return ''
  if (row.urgencyTone === 'red') return 'sb-pill--over'
  if (row.urgencyTone === 'yellow') return 'sb-pill--tight'
  if (row.urgencyTone === 'green') return 'sb-pill--ok'
  if (row.urgencyTone === 'purple') return 'sb-pill--purple'
  return ''
})

const projectedStockKg = computed(() => {
  const row = props.row
  if (!row || !row.strategyAvailable) return null
  const normal = Number(row.normalStock)
  const shortage = Number(row.shortage)
  if (!Number.isFinite(normal) || !Number.isFinite(shortage)) return null
  return normal - shortage
})

const suggestedText = computed(() => {
  const row = props.row
  if (!row || !row.strategyAvailable) return '—'
  return `${formatQty(row.suggestedPlannedKg)} 公斤`
})

const normalText = computed(() => {
  const row = props.row
  if (!row || !row.strategyAvailable || !Number.isFinite(Number(row.normalStock))) {
    return '—'
  }
  return `${formatQty(row.normalStock)} 公斤`
})

const projectedText = computed(() => {
  if (projectedStockKg.value === null) return ''
  return `预计 ${formatQty(projectedStockKg.value)} 公斤`
})

const scoreText = computed(() => props.row?.scoreText || '—')
const scoreSub = computed(() => {
  const label = props.row?.scoreLabel || ''
  return label && label !== scoreText.value ? label : ''
})

const flowRangeText = computed(() => formatDateRange(props.dateFrom, props.dateTo))
const dataDayText = computed(
  () => formatShortDate(props.dataDate) || props.dataDate || '—',
)

const batchSummary = computed(() => {
  let qtyKg = 0
  let rolls = 0
  for (const batch of props.batches ?? []) {
    qtyKg += Number(batch.qtyKg) || 0
    rolls += Number(batch.rolls) || 0
  }
  return {
    count: props.batches?.length ?? 0,
    qtyKg,
    rolls,
  }
})

function batchMarks(batch) {
  return [batch?.lotNo, batch?.rollNo, batch?.memo].filter(Boolean)
}

function batchStatusClass(status) {
  if (status === '残次') return 'sb-pill--over'
  if (status === '锁定') return 'sb-pill--tight'
  return 'sb-pill--ok'
}

function openArea() {
  if (props.row?.areaCode) emit('open-area', props.row.areaCode)
}
</script>

<template>
  <div v-if="!row" class="sb-empty">
    <div class="sb-empty__title">暂无 SKU 数据</div>
    <div>该行可能已经不在当前预览数据中。</div>
  </div>

  <div v-else class="sku-detail">
    <div class="sku-tags">
      <span
        class="sb-grade"
        :class="`sb-grade--${gradeToneClass(row.gradeKey)}`"
        title="SPU 分级"
      >
        {{ row.gradeLabel || '未分级' }}
      </span>
      <span v-if="row.modeLabel" class="sb-badge" title="备货模式">{{ row.modeLabel }}</span>
      <span v-if="currentStatus" class="sb-pill" :class="currentPillClass">
        {{ currentStatus }}
      </span>
      <span
        v-if="row.negativeStock"
        class="sb-badge sb-badge--warn"
        title="源库存为负数，坑位按 0 计算"
      >
        源库存为负
      </span>
      <span
        class="sku-tags__meta"
        title="库存、在途和备货结果来自现有系统；库位、条数、流量和批次为模拟"
      >
        数据日 {{ dataDayText }} · 模拟
      </span>
    </div>

    <section class="sku-section">
      <div class="sku-section__head">
        <h3>库存与库位</h3>
        <button
          v-if="row.areaCode"
          type="button"
          class="sb-link-btn"
          @click="openArea"
        >
          区域明细 →
        </button>
      </div>

      <div class="sku-stats">
        <div class="sku-stat">
          <span class="sku-stat__label">在仓库存</span>
          <strong class="sku-stat__value">
            {{ formatQty(row.stockKg) }} <small>公斤</small>
          </strong>
          <span class="sku-stat__sub">
            {{ formatInt(row.inRolls) }} 条 · 占 {{ formatSlot(row.usedSlots) }} 坑
          </span>
        </div>
        <div class="sku-stat">
          <span class="sku-stat__label">在途库存</span>
          <strong class="sku-stat__value">
            {{ formatQty(row.transitKg) }} <small>公斤</small>
          </strong>
          <span class="sku-stat__sub">
            {{ formatInt(row.trRolls) }} 条 · 预计 {{ formatSlot(row.needSlots) }} 坑
          </span>
        </div>
        <div class="sku-stat">
          <span class="sku-stat__label">总占坑位</span>
          <strong class="sku-stat__value">
            {{ formatSlot(totalSlots) }} <small>坑</small>
          </strong>
          <span class="sku-stat__sub">{{ rollsPerSlot }} 条 / 坑</span>
        </div>
        <div class="sku-stat">
          <span class="sku-stat__label">区域余量</span>
          <strong
            class="sku-stat__value"
            :class="{ 'sb-neg': areaRemaining !== null && areaRemaining < 0 }"
          >
            <template v-if="areaRemaining === null">—</template>
            <template v-else-if="areaRemaining >= 0">
              {{ formatSlot(areaRemaining) }} <small>坑</small>
            </template>
            <template v-else>
              超出 {{ formatSlot(Math.abs(areaRemaining)) }} <small>坑</small>
            </template>
          </strong>
          <span class="sku-stat__sub">
            {{ row.areaCode || '—' }} · {{ areaStat ? statusLabel(areaStat.status) : '—' }}
          </span>
        </div>
      </div>

      <div class="sku-location">
        <span>
          {{ row.warehouseName || '—' }} ·
          {{ row.floorName || row.subWarehouseName || '—' }}
        </span>
        <span v-if="areaStat">
          区域利用率 <b>{{ formatPercent(areaStat.utilization) }}</b>
        </span>
      </div>
    </section>

    <div class="sku-split">
      <section class="sku-section">
        <div class="sku-section__head">
          <h3>本期流量</h3>
          <span class="sku-section__meta">{{ flowRangeText }}</span>
        </div>
        <div class="sku-triple">
          <div class="sku-triple__item">
            <span>流入</span>
            <strong>{{ formatInt(row.inflowKg) }} <small>公斤</small></strong>
          </div>
          <div class="sku-triple__item">
            <span>流出</span>
            <strong>{{ formatInt(row.outflowKg) }} <small>公斤</small></strong>
          </div>
          <div class="sku-triple__item">
            <span>净变动</span>
            <strong
              :class="row.netKg > 0 ? 'sb-pos' : row.netKg < 0 ? 'sb-neg' : ''"
            >
              {{ formatSignedQty(row.netKg) }} <small>公斤</small>
            </strong>
          </div>
        </div>
      </section>

      <section class="sku-section">
        <div class="sku-section__head">
          <h3>备货参考</h3>
        </div>
        <div class="sku-triple">
          <div
            class="sku-triple__item"
            title="补到正常库存的差额，由现有系统计算"
          >
            <span>建议需安排</span>
            <strong>{{ suggestedText }}</strong>
          </div>
          <div
            class="sku-triple__item"
            title="正常库存是建议目标值；是否需要补货由现有系统预警灯判定"
          >
            <span>正常库存</span>
            <strong>{{ normalText }}</strong>
            <small v-if="projectedText">{{ projectedText }}</small>
          </div>
          <div class="sku-triple__item">
            <span>综合评分</span>
            <strong>{{ scoreText }}</strong>
            <small v-if="scoreSub">{{ scoreSub }}</small>
          </div>
        </div>
      </section>
    </div>

    <section v-if="batchDetail" class="sku-section">
      <div class="sku-section__head">
        <h3>批次明细</h3>
        <span v-if="batches.length" class="sku-section__meta">
          共 {{ batchSummary.count }} 批 · {{ formatQty(batchSummary.qtyKg) }} 公斤 /
          {{ formatInt(batchSummary.rolls) }} 条
        </span>
      </div>

      <div v-if="!batches.length" class="sku-batch-empty">
        当前无在仓库存，暂无批次
      </div>

      <div v-else class="sku-batch-wrap">
        <table class="sku-batch-table">
          <colgroup>
            <col style="width: 28%" />
            <col style="width: 10%" />
            <col style="width: 14%" />
            <col style="width: 14%" />
            <col style="width: 18%" />
            <col style="width: 16%" />
          </colgroup>
          <thead>
            <tr>
              <th>批号 / 规格</th>
              <th class="center">状态</th>
              <th class="num">数量 / 条数</th>
              <th>货架 / 仓位</th>
              <th>首次入库</th>
              <th>标记</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="batch in batches" :key="batch.batchNo">
              <td>
                <div class="sku-batch-no" :title="batch.batchNo">{{ batch.batchNo }}</div>
                <div v-if="batch.specPack" class="sku-batch-spec" :title="batch.specPack">
                  {{ batch.specPack }}
                </div>
              </td>
              <td class="center">
                <span class="sb-pill" :class="batchStatusClass(batch.status)">
                  {{ batch.status }}
                </span>
              </td>
              <td class="num">
                <strong>{{ formatQty(batch.qtyKg) }} <small>公斤</small></strong>
                <span class="sku-batch-rolls">{{ formatInt(batch.rolls) }} 条</span>
              </td>
              <td>{{ batch.slot || '—' }}</td>
              <td class="nowrap">{{ formatFirstIn(batch.firstIn) }}</td>
              <td>
                <div v-if="batchMarks(batch).length" class="sku-batch-marks">
                  <span v-for="mark in batchMarks(batch)" :key="mark">{{ mark }}</span>
                </div>
                <span v-else class="sb-muted">—</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<style scoped>
.sku-detail {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.sku-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 0 2px;
}

.sku-tags__meta {
  margin-left: auto;
  color: var(--sb-muted);
  font-size: 11px;
  white-space: nowrap;
}

.sku-section {
  padding: 13px 14px;
  border: 1px solid var(--sb-line);
  border-radius: 10px;
  background: var(--sb-surface);
}

.sku-section__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
}

.sku-section__head h3 {
  margin: 0;
  color: var(--sb-text);
  font-size: 13px;
  font-weight: 700;
}

.sku-section__meta {
  color: var(--sb-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sku-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
}

.sku-stat {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 0 12px;
  border-left: 1px solid var(--sb-line);
}

.sku-stat:first-child {
  padding-left: 0;
  border-left: 0;
}

.sku-stat__label {
  color: var(--sb-muted);
  font-size: 11px;
}

.sku-stat__value {
  color: var(--sb-text);
  font-size: 19px;
  font-weight: 700;
  line-height: 1.25;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sku-stat__value small {
  margin-left: 2px;
  color: var(--sb-muted);
  font-size: 10.5px;
  font-weight: 400;
}

.sku-stat__sub {
  overflow: hidden;
  color: var(--sb-muted);
  font-size: 10.5px;
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sku-location {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 14px;
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px solid var(--sb-line);
  color: var(--sb-muted);
  font-size: 11.5px;
}

.sku-location b {
  color: var(--sb-text);
  font-weight: 600;
}

.sku-split {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px;
}

.sku-triple {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.sku-triple__item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.sku-triple__item > span {
  color: var(--sb-muted);
  font-size: 10.5px;
}

.sku-triple__item strong {
  overflow: hidden;
  color: var(--sb-text);
  font-size: 15px;
  font-weight: 700;
  line-height: 1.3;
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sku-triple__item strong small {
  margin-left: 2px;
  color: var(--sb-muted);
  font-size: 10px;
  font-weight: 400;
}

.sku-triple__item > small {
  overflow: hidden;
  color: var(--sb-muted);
  font-size: 10px;
  line-height: 1.35;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sku-batch-wrap {
  overflow: auto;
  max-height: 320px;
  border: 1px solid var(--sb-line);
  border-radius: 8px;
}

.sku-batch-table {
  width: 100%;
  min-width: 640px;
  border-collapse: collapse;
  table-layout: fixed;
  color: var(--sb-text);
  font-size: 11px;
}

.sku-batch-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 7px 8px;
  border-bottom: 1px solid var(--sb-line);
  background: #f2f7fd;
  color: #6b8097;
  font-size: 10.5px;
  font-weight: 600;
  text-align: left;
  white-space: nowrap;
}

.sku-batch-table td {
  padding: 8px;
  border-bottom: 1px solid #e9f0f8;
  vertical-align: top;
  line-height: 1.4;
}

.sku-batch-table tbody tr:last-child td {
  border-bottom: 0;
}

.sku-batch-table .center {
  text-align: center;
}

.sku-batch-table .num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.sku-batch-table .num strong {
  display: block;
  font-size: 11.5px;
  white-space: nowrap;
}

.sku-batch-table .num strong small {
  color: var(--sb-muted);
  font-size: 10px;
  font-weight: 400;
}

.sku-batch-table .nowrap {
  white-space: nowrap;
}

.sku-batch-no {
  overflow: hidden;
  color: var(--sb-text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10px;
  line-height: 1.45;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sku-batch-spec {
  overflow: hidden;
  margin-top: 2px;
  color: var(--sb-muted);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sku-batch-rolls {
  display: block;
  margin-top: 1px;
  color: var(--sb-muted);
  font-size: 10px;
  white-space: nowrap;
}

.sku-batch-marks {
  display: flex;
  flex-direction: column;
  gap: 2px;
  color: #4e6781;
  font-size: 10px;
  line-height: 1.35;
}

.sku-batch-marks span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sku-batch-empty {
  padding: 14px 0 2px;
  color: var(--sb-muted);
  font-size: 12px;
  text-align: center;
}

@media (max-width: 640px) {
  .sku-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    row-gap: 12px;
  }

  .sku-stat:nth-child(odd) {
    padding-left: 0;
    border-left: 0;
  }

  .sku-split {
    grid-template-columns: 1fr;
  }
}
</style>
