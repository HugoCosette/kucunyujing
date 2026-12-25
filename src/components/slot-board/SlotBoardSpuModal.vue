<script setup>
import { computed } from 'vue'
import { summarizeRows } from '@/slotBoard/engine'
import {
  formatDateRange,
  formatFirstIn,
  formatInt,
  formatPercent,
  formatQty,
  formatShortDate,
  formatSignedInt,
  formatSignedQty,
  formatSignedSlot,
  formatSlot,
  statusClass,
  statusLabel,
} from '@/slotBoard/format'

const props = defineProps({
  open: { type: Boolean, default: false },
  product: { type: String, default: '' },
  color: { type: String, default: '' },
  rows: { type: Array, default: () => [] },
  colorRow: { type: Object, default: null },
  batches: { type: Array, default: () => [] },
  areaStats: { type: Array, default: () => [] },
  totalCapacity: { type: Number, default: 0 },
  rollsPerSlot: { type: Number, default: 0 },
  scopeLabel: { type: String, default: '总览' },
  dateFrom: { type: String, default: '' },
  dateTo: { type: String, default: '' },
  dataDate: { type: String, default: '' },
  returnRecordsReal: { type: Boolean, default: false },
  stockRollsReal: { type: Boolean, default: false },
  inboundFlowReal: { type: Boolean, default: false },
  outboundFlowReal: { type: Boolean, default: false },
  batchDetail: { type: Boolean, default: false },
})

const emit = defineEmits(['close', 'select-color', 'back-spu'])

function batchStatusClass(status) {
  if (status === '残次') return 'sb-pill--over'
  if (status === '锁定') return 'sb-pill--tight'
  return 'sb-pill--ok'
}

const isColorView = computed(() =>
  Boolean(props.open && props.color && props.colorRow),
)

const summary = computed(() => summarizeRows(props.rows, 0))

const firstRow = computed(() => props.rows[0] ?? null)
const spuGradeLabel = computed(() => firstRow.value?.gradeLabel || '未分级')
const spuScoreText = computed(() => firstRow.value?.scoreText || '—')

const spuGapKg = computed(() =>
  props.rows.reduce((sum, row) => sum + (Number(row.gapKg) || 0), 0),
)
const spuNormalKg = computed(() =>
  props.rows.reduce((sum, row) => {
    const normal = Number(row.normalStock)
    return sum + (Number.isFinite(normal) && normal > 0 ? normal : 0)
  }, 0),
)
const spuGapRate = computed(() =>
  spuNormalKg.value > 0 ? spuGapKg.value / spuNormalKg.value : 0,
)

const flowRangeText = computed(() => formatDateRange(props.dateFrom, props.dateTo))
const dataDayText = computed(
  () => formatShortDate(props.dataDate) || props.dataDate || '—',
)

function signedToneClass(value) {
  const number = Number(value) || 0
  if (number > 0) return 'spu-pos'
  if (number < 0) return 'spu-neg'
  return ''
}

const spuOverviewRows = computed(() => {
  const s = summary.value
  return [
    {
      label: '在仓',
      stock: formatQty(s.stockKg),
      rolls: formatInt(s.inRolls),
      slots: formatSlot(s.usedSlots),
      extra: '—',
    },
    {
      label: '在途',
      stock: formatQty(s.transitKg),
      rolls: formatInt(s.trRolls),
      slots: formatSlot(s.needSlots),
      extra: '—',
    },
    {
      label: '合计',
      total: true,
      stock: formatQty(s.totalStockKg),
      rolls: formatInt(s.totalRolls),
      slots: formatSlot(s.totalSlots),
      extra: formatQty(spuGapKg.value),
    },
  ]
})

function flowRowsOf(s) {
  return [
    {
      label: '流入',
      stock: formatQty(s.inflowKg),
      rolls: formatInt(s.inflowRolls),
      slots: formatSlot(s.inflowSlots),
    },
    {
      label: '流出',
      stock: formatQty(s.outflowKg),
      rolls: formatInt(s.outflowRolls),
      slots: formatSlot(s.outflowSlots),
    },
    {
      label: '变动',
      total: true,
      stock: formatSignedQty(s.netKg),
      rolls: formatSignedInt(s.deltaRolls),
      slots: formatSignedSlot(s.deltaSlots),
      stockTone: signedToneClass(s.netKg),
      rollsTone: signedToneClass(s.deltaRolls),
      slotsTone: signedToneClass(s.deltaSlots),
    },
  ]
}

const spuFlowRows = computed(() => flowRowsOf(summary.value))

const spuOverviewHelp = computed(
  () =>
    `总占 = 在仓占坑 + 在途占坑；占坑按全仓反推估算（${props.rollsPerSlot} 条 / 坑）；当前缺口 = 各颜色缺口合计，缺口率 = 缺口 ÷ 正常库存。`,
)
const flowHelp = computed(
  () =>
    `变动 = 流入 − 流出；统计区间按回货 / 出库日期；流入${
      props.inboundFlowReal ? '来自回货表' : '为模拟'
    }，流出${
      props.outboundFlowReal ? '来自销售明细湖' : '为模拟'
    }；区间只影响流入 / 流出 / 变动。`,
)

const spuSubtitle = computed(
  () =>
    `SPU 分级 ${spuGradeLabel.value} · 评分 ${spuScoreText.value} · ${formatInt(
      props.rows.length,
    )} 个颜色 · 当前缺口 ${formatQty(spuGapKg.value)} 公斤（缺口率 ${formatPercent(
      spuGapRate.value,
    )}） · 库存变动 ${formatSignedQty(summary.value.netKg)} 公斤`,
)

function areaStatFor(code) {
  return (props.areaStats ?? []).find((area) => area.areaCode === code) ?? null
}

const spuDistRows = computed(() => {
  const grouped = new Map()
  for (const row of props.rows ?? []) {
    const code = row.areaCode || '—'
    if (!grouped.has(code)) {
      grouped.set(code, { code, used: 0, need: 0, stockKg: 0, transitKg: 0 })
    }
    const item = grouped.get(code)
    item.used += Number(row.usedSlots) || 0
    item.need += Number(row.needSlots) || 0
    item.stockKg += Number(row.stockKg) || 0
    item.transitKg += Number(row.transitKg) || 0
  }
  return [...grouped.values()].map((item) => {
    const stat = areaStatFor(item.code)
    const cap = Number(stat?.capacitySlots) || 0
    const total = item.used + item.need
    const scale = Math.max(cap, total, 1)
    return {
      ...item,
      total,
      cap,
      usedPct: (item.used / scale) * 100,
      needPct: (item.need / scale) * 100,
      capPct: (cap / scale) * 100,
      utilization: cap > 0 ? total / cap : 0,
      areaStatus: stat?.status ?? null,
      areaStatusLabel: stat?.status ? statusLabel(stat.status) : '',
    }
  })
})

const spuAdvice = computed(() => {
  const s = summary.value
  const gap = spuGapKg.value
  const rate = spuGapRate.value
  const involved = []
  for (const row of props.rows ?? []) {
    if (row.areaCode && !involved.includes(row.areaCode)) involved.push(row.areaCode)
  }
  const flowTail = `当前涉及库位 ${
    involved.join(' / ') || '—'
  }；本期需入库 ${formatQty(s.inflowKg)} 公斤，可出库 ${formatQty(
    s.outflowKg,
  )} 公斤，库存变动 ${formatSignedQty(s.netKg)} 公斤。`

  if (gap <= 0) {
    return `【${props.scopeLabel}】在仓 ${formatQty(s.stockKg)} 公斤 + 在途 ${formatQty(
      s.transitKg,
    )} 公斤，合计 ${formatQty(s.totalStockKg)} 公斤，已覆盖需安排量，无缺口，维持现有库位分布即可；${flowTail}`
  }

  let primaryRow = null
  for (const row of props.rows ?? []) {
    if (
      !primaryRow ||
      (Number(row.transitKg) || 0) > (Number(primaryRow.transitKg) || 0)
    ) {
      primaryRow = row
    }
  }
  const primary = primaryRow?.areaCode || involved[0] || '—'
  const primaryStat = areaStatFor(primary)
  let text = `【${props.scopeLabel}】缺口 ${formatQty(gap)} 公斤（缺口率 ${formatPercent(
    rate,
  )}），建议优先安排在途 ${primary} 库位`
  if (primaryStat && Number(primaryStat.remaining) <= 0) {
    text += `（该区已超仓，超出 ${formatSlot(-Number(primaryStat.remaining))} 坑位）`
  }
  const candidates = (props.areaStats ?? [])
    .filter((area) => area.areaCode !== primary && Number(area.remaining) > 0)
    .sort((first, second) => {
      const sameFirst =
        first.subWarehouseName === primaryStat?.subWarehouseName ? 1 : 0
      const sameSecond =
        second.subWarehouseName === primaryStat?.subWarehouseName ? 1 : 0
      if (sameFirst !== sameSecond) return sameSecond - sameFirst
      return Number(second.remaining) - Number(first.remaining)
    })
  const second = candidates[0]
  if (second) {
    text += `，其余进 ${second.areaCode}（该区剩余 ${formatSlot(
      second.remaining,
    )} 坑位，利用率 ${formatPercent(second.utilization)}）`
  } else {
    text += '，其余暂无可用余量库位，需先腾挪或临时外仓'
  }
  return `${text}；${flowTail}`
})

/* ---------- 颜色批次 / 货位弹窗（原 demo 颜色下钻） ---------- */

const colorAreaStat = computed(() => areaStatFor(props.colorRow?.areaCode))

const batchSummary = computed(() => {
  let qtyKg = 0
  let rolls = 0
  for (const batch of props.batches ?? []) {
    qtyKg += Number(batch.qtyKg) || 0
    rolls += Number(batch.rolls) || 0
  }
  return { count: props.batches?.length ?? 0, qtyKg, rolls }
})

const skuSummary = computed(() =>
  props.colorRow ? summarizeRows([props.colorRow], 0) : null,
)

const skuOverviewRows = computed(() => {
  const s = skuSummary.value
  if (!s) return []
  return [
    {
      label: '在仓',
      stock: formatQty(s.stockKg),
      rolls: formatInt(s.inRolls),
      slots: formatSlot(s.usedSlots),
      extra: '—',
    },
    {
      label: '在途',
      stock: formatQty(s.transitKg),
      rolls: formatInt(s.trRolls),
      slots: formatSlot(s.needSlots),
      extra: '—',
    },
    {
      label: '合计',
      total: true,
      stock: formatQty(s.totalStockKg),
      rolls: formatInt(s.totalRolls),
      slots: formatSlot(s.totalSlots),
      extra: formatSignedQty(s.netKg),
      extraTone: signedToneClass(s.netKg),
    },
  ]
})

const skuFlowRows = computed(() =>
  skuSummary.value ? flowRowsOf(skuSummary.value) : [],
)

const skuAreaRow = computed(() => {
  const row = props.colorRow
  const stat = colorAreaStat.value
  if (!row || !stat) return null
  const remaining = Number(stat.remaining) || 0
  return {
    areaCode: row.areaCode || '—',
    statusLabel: statusLabel(stat.status),
    statusKey: statusClass(stat.status),
    utilization: formatPercent(stat.utilization),
    remainingRate: formatPercent(stat.remainingRate),
    used: formatSlot(stat.usedSlots),
    need: formatSlot(stat.needSlots),
    total: formatSlot(stat.totalSlots),
    remaining: formatSlot(remaining),
    remainingNeg: remaining < 0,
    capacity: formatInt(stat.capacitySlots),
  }
})

const skuOverviewHelp = computed(
  () =>
    `在仓 + 在途 = 合计；占坑按全仓反推估算（${props.rollsPerSlot} 条 / 坑）；本期变动 = 流入 − 流出。`,
)
const skuAreaHelp = computed(
  () =>
    `描述所属区域整体，不是本 SKU 的状态；利用率 = 区域总占 ÷ 区域容量，剩余率 = 区域剩余 ÷ 区域容量。`,
)

const colorSubtitle = computed(() => {
  const row = props.colorRow
  if (!row) return ''
  return [
    `SPU 分级 ${row.gradeLabel || spuGradeLabel.value}`,
    row.modeLabel ? `备货模式 ${row.modeLabel}` : '',
    `评分 ${row.scoreText || '—'}`,
    `所属区域 ${row.areaCode || '—'}`,
    `在仓 ${formatQty(row.stockKg)} 公斤`,
    `在途 ${formatQty(row.transitKg)} 公斤`,
  ]
    .filter(Boolean)
    .join(' · ')
})

const modalTitle = computed(() =>
  isColorView.value ? `${props.product} · ${props.color}` : props.product,
)

const simulatedSlotRows = computed(() => {
  if (props.returnRecordsReal) return []
  const stat = colorAreaStat.value
  const capacity = Number(stat?.capacitySlots) || 0
  const perSlot = Math.max(1, Number(props.rollsPerSlot) || 1)
  const grouped = new Map()
  for (const batch of props.batches ?? []) {
    const slot = batch.slot || '未分配'
    if (!grouped.has(slot)) {
      grouped.set(slot, { slot, qtyKg: 0, rolls: 0 })
    }
    const item = grouped.get(slot)
    item.qtyKg += Number(batch.qtyKg) || 0
    item.rolls += Number(batch.rolls) || 0
  }
  return [...grouped.values()].map((item) => ({
    ...item,
    usedSlots: Math.ceil(item.rolls / perSlot),
    capacity,
    utilization: Number(stat?.utilization) || 0,
    warehouseName: props.colorRow?.warehouseName || '—',
    subWarehouseName: props.colorRow?.subWarehouseName || '—',
  }))
})

const colorNote = computed(() => {
  const row = props.colorRow
  if (!row) return ''
  if (props.returnRecordsReal) {
    return `历史回货记录来自回货表，按品名 + 颜色匹配，是历史流水，不代表当前在库批次，也不扣减库存；当前库存、条数、占坑与区域占用沿用看板口径；货架 / 仓位暂无真实来源，当前货位分配仅到区域或按模拟展示，不写回库存、订单或操作历史。`
  }
  return `当前没有真实回货记录，批次与货位为确定性模拟，不写回库存、订单或操作历史；批次数量合计恒等于该颜色在仓库存 ${formatQty(
    row.stockKg,
  )} 公斤；批号、仓位、盘盈号、卷号、状态均可复现（规则见口径说明）。真实货位需等每日快照精确到库位。`
})
</script>

<template>
  <Teleport to="body">
    <Transition name="spu-modal">
      <div v-if="open" class="spu-modal-layer">
        <div class="spu-modal-mask" @click="emit('close')" />
        <section
          class="spu-modal"
          :class="{ 'spu-modal--wide': isColorView }"
          role="dialog"
          aria-modal="true"
          :aria-label="modalTitle || '品名明细'"
        >
          <header class="spu-modal-head">
            <button
              v-if="isColorView"
              type="button"
              class="spu-back-btn"
              @click="emit('back-spu')"
            >
              ← 返回品名明细
            </button>
            <div class="spu-modal-heading">
              <div class="spu-modal-title-line">
                <h3>{{ modalTitle }}</h3>
              </div>
              <p>{{ isColorView ? colorSubtitle : spuSubtitle }}</p>
            </div>
            <button
              type="button"
              class="sb-icon-btn"
              aria-label="关闭弹窗"
              @click="emit('close')"
            >
              ×
            </button>
          </header>

          <div class="spu-modal-body">
            <template v-if="!isColorView">
              <div class="spu-kpi-row">
                <section class="spu-kpi-card">
                  <div class="spu-section-head spu-kpi-head">
                    <h4>
                      库存总览
                      <span class="spu-help" :title="spuOverviewHelp">?</span>
                    </h4>
                    <span class="spu-section-sub">
                      当前分级：{{ scopeLabel }} · 按品名聚合全部颜色 · 占坑为全部颜色相加 · 缺口率
                      {{ formatPercent(spuGapRate) }}
                    </span>
                  </div>
                  <div class="spu-kpi-table-wrap">
                    <table class="spu-kpi-table" aria-label="SPU 库存总览">
                      <thead>
                        <tr>
                          <th class="spu-kpi-table__rowhead" />
                          <th>库存<small>公斤</small></th>
                          <th>条数<small>条</small></th>
                          <th>占坑<small>个</small></th>
                          <th title="当前缺口 = 各颜色缺口合计">缺口<small>公斤</small></th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr
                          v-for="row in spuOverviewRows"
                          :key="row.label"
                          :class="{ 'is-total': row.total }"
                        >
                          <th class="spu-kpi-table__rowhead" scope="row">{{ row.label }}</th>
                          <td>{{ row.stock }}</td>
                          <td>{{ row.rolls }}</td>
                          <td>{{ row.slots }}</td>
                          <td>{{ row.extra }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </section>

                <section class="spu-kpi-card">
                  <div class="spu-section-head spu-kpi-head">
                    <h4>
                      库存变动
                      <span class="spu-help" :title="flowHelp">?</span>
                    </h4>
                    <span class="spu-kpi-range">{{ flowRangeText }}</span>
                    <span class="spu-section-sub">变动 = 流入 − 流出</span>
                  </div>
                  <div class="spu-kpi-table-wrap">
                    <table class="spu-kpi-table" aria-label="SPU 库存变动">
                      <thead>
                        <tr>
                          <th class="spu-kpi-table__rowhead" />
                          <th>库存<small>公斤</small></th>
                          <th>条数<small>条</small></th>
                          <th>坑位<small>个</small></th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr
                          v-for="row in spuFlowRows"
                          :key="row.label"
                          :class="{ 'is-total': row.total }"
                        >
                          <th class="spu-kpi-table__rowhead" scope="row">{{ row.label }}</th>
                          <td :class="row.stockTone">{{ row.stock }}</td>
                          <td :class="row.rollsTone">{{ row.rolls }}</td>
                          <td :class="row.slotsTone">{{ row.slots }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>

              <section class="spu-section">
                <div class="spu-section-head">
                  <h4>颜色 SKU 明细</h4>
                  <span class="spu-section-sub">
                    同一品名下各颜色的库存、坑位与进出库 · 点颜色进入 SKU（品名 + 颜色）明细
                  </span>
                </div>
                <div class="spu-table-wrap">
                  <table class="spu-table spu-color-table">
                    <thead>
                      <tr>
                        <th class="l">颜色</th>
                        <th class="c">模式</th>
                        <th class="c">库位</th>
                        <th>在仓库存<small>(公斤)</small></th>
                        <th>在仓条数</th>
                        <th>已占</th>
                        <th>在途库存<small>(公斤)</small></th>
                        <th>在途条数</th>
                        <th>预计占</th>
                        <th>流入</th>
                        <th>流出</th>
                        <th>库存变动</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr
                        v-for="row in rows"
                        :key="row.skuId"
                        class="is-clickable"
                        tabindex="0"
                        role="button"
                        :aria-label="`查看 ${row.product} ${row.color} SKU 明细`"
                        @click="emit('select-color', row.color)"
                        @keydown.enter.prevent="emit('select-color', row.color)"
                        @keydown.space.prevent="emit('select-color', row.color)"
                      >
                        <td class="l">
                          <span class="spu-color-link">{{ row.color }}</span>
                        </td>
                        <td class="c">
                          <span>{{ row.modeLabel || '—' }}</span>
                        </td>
                        <td class="c">
                          <span class="spu-area-chip">
                            {{ row.areaCode || '—' }}
                          </span>
                        </td>
                        <td>{{ formatQty(row.stockKg) }}</td>
                        <td>{{ formatInt(row.inRolls) }}</td>
                        <td>{{ formatSlot(row.usedSlots) }}</td>
                        <td>{{ formatQty(row.transitKg) }}</td>
                        <td>{{ formatInt(row.trRolls) }}</td>
                        <td>{{ formatSlot(row.needSlots) }}</td>
                        <td>{{ formatQty(row.inflowKg) }}</td>
                        <td>{{ formatQty(row.outflowKg) }}</td>
                        <td :class="signedToneClass(row.netKg)">
                          {{ formatSignedQty(row.netKg) }}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </section>

              <section class="spu-section">
                <div class="spu-section-head">
                  <h4>库位分布</h4>
                  <span class="spu-section-sub">
                    该品名占用在哪些库位区域 · 区域状态为区域整体参考
                  </span>
                </div>
                <div v-if="!spuDistRows.length" class="spu-empty">
                  当前范围暂无库位分布
                </div>
                <div v-else class="spu-dist-list">
                  <div
                    v-for="area in spuDistRows"
                    :key="area.code"
                    class="spu-dist-row"
                  >
                    <div class="spu-dist-code">{{ area.code }}</div>
                    <div class="spu-dist-bar">
                      <span
                        class="spu-dist-bar__used"
                        :style="{ width: `${area.usedPct.toFixed(2)}%` }"
                      />
                      <span
                        class="spu-dist-bar__need"
                        :style="{
                          left: `${area.usedPct.toFixed(2)}%`,
                          width: `${area.needPct.toFixed(2)}%`,
                        }"
                      />
                      <span
                        v-if="area.capPct < 100"
                        class="spu-dist-bar__cap"
                        :style="{ left: `${area.capPct.toFixed(2)}%` }"
                      />
                    </div>
                    <div class="spu-dist-val">
                      已占 <b>{{ formatSlot(area.used) }}</b> + 预计占
                      <b>{{ formatSlot(area.need) }}</b> =
                      <b>{{ formatSlot(area.total) }}</b> / 容量
                      {{ formatInt(area.cap) }}
                      <span v-if="area.areaStatusLabel" class="spu-dist-area-status">
                        · 区域整体 {{ area.areaStatusLabel }}
                      </span>
                    </div>
                  </div>
                </div>
              </section>

              <section class="spu-section">
                <div class="spu-section-head">
                  <h4>备货建议</h4>
                  <span class="spu-section-sub">
                    缺口参考 · 统计区间 {{ flowRangeText }}
                  </span>
                </div>
                <div class="spu-advice">
                  <span class="spu-advice-tag">建议</span>
                  <span>{{ spuAdvice }}</span>
                </div>
              </section>
            </template>

            <template v-else>
              <div class="spu-kpi-row spu-kpi-row--three">
                <section class="spu-kpi-card">
                  <div class="spu-section-head spu-kpi-head">
                    <h4>
                      SKU 概览
                      <span class="spu-help" :title="skuOverviewHelp">?</span>
                    </h4>
                    <span class="spu-section-sub">
                      品名 + 颜色 · SPU 分级
                      {{ colorRow?.gradeLabel || spuGradeLabel }} · 评分
                      {{ colorRow?.scoreText || spuScoreText }} · 数据日
                      {{ dataDayText }}
                    </span>
                  </div>
                  <div class="spu-kpi-table-wrap">
                    <table class="spu-kpi-table" aria-label="SKU 库存总览">
                      <thead>
                        <tr>
                          <th class="spu-kpi-table__rowhead" />
                          <th>库存<small>公斤</small></th>
                          <th>条数<small>条</small></th>
                          <th>占坑<small>个</small></th>
                          <th title="本期变动 = 流入 − 流出">本期变动<small>公斤</small></th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr
                          v-for="row in skuOverviewRows"
                          :key="row.label"
                          :class="{ 'is-total': row.total }"
                        >
                          <th class="spu-kpi-table__rowhead" scope="row">{{ row.label }}</th>
                          <td>{{ row.stock }}</td>
                          <td>{{ row.rolls }}</td>
                          <td>{{ row.slots }}</td>
                          <td :class="row.extraTone">{{ row.extra }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </section>

                <section class="spu-kpi-card">
                  <div class="spu-section-head spu-kpi-head">
                    <h4>
                      所属区域整体情况
                      <span class="spu-help" :title="skuAreaHelp">?</span>
                    </h4>
                    <span class="spu-section-sub">
                      <template v-if="colorRow?.warehouseName || colorRow?.subWarehouseName">
                        {{ colorRow?.warehouseName }} · {{ colorRow?.subWarehouseName }} ·
                      </template>
                      描述所属区域整体，不是本 SKU 的状态
                    </span>
                  </div>
                  <div v-if="!skuAreaRow" class="spu-empty">
                    当前 SKU 暂无所属区域信息
                  </div>
                  <template v-else>
                    <div class="spu-kpi-table-wrap">
                      <table
                        class="spu-kpi-table spu-kpi-table--area"
                        aria-label="所属区域整体情况"
                      >
                        <thead>
                          <tr>
                            <th class="spu-kpi-table__rowhead" />
                            <th>状态</th>
                            <th>利用率</th>
                            <th>剩余率</th>
                            <th>总占<small>个</small></th>
                            <th>剩余<small>个</small></th>
                            <th>容量<small>个</small></th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            <th class="spu-kpi-table__rowhead" scope="row">
                              {{ skuAreaRow.areaCode }}
                            </th>
                            <td>
                              <span
                                class="spu-kpi-status"
                                :class="`spu-kpi-status--${skuAreaRow.statusKey}`"
                              >
                                {{ skuAreaRow.statusLabel }}
                              </span>
                            </td>
                            <td>{{ skuAreaRow.utilization }}</td>
                            <td>{{ skuAreaRow.remainingRate }}</td>
                            <td>{{ skuAreaRow.total }}</td>
                            <td :class="{ 'spu-neg': skuAreaRow.remainingNeg }">
                              {{ skuAreaRow.remaining }}
                            </td>
                            <td>{{ skuAreaRow.capacity }}</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                    <div class="spu-area-caption">
                      在仓占坑 {{ skuAreaRow.used }} + 在途占坑 {{ skuAreaRow.need }} = 总占
                      {{ skuAreaRow.total }}
                    </div>
                    <div class="spu-area-note">
                      以上利用率、剩余与状态描述的是
                      <b>{{ colorRow?.areaCode || '所属区域' }}</b>
                      区域整体，不是本 SKU 的状态；SKU 不单独生成空间状态。
                    </div>
                  </template>
                </section>

                <section class="spu-kpi-card">
                  <div class="spu-section-head spu-kpi-head">
                    <h4>
                      本期流量
                      <span class="spu-help" :title="flowHelp">?</span>
                    </h4>
                    <span class="spu-kpi-range">{{ flowRangeText }}</span>
                    <span class="spu-section-sub">变动 = 流入 − 流出</span>
                  </div>
                  <div class="spu-kpi-table-wrap">
                    <table class="spu-kpi-table" aria-label="SKU 本期流量">
                      <thead>
                        <tr>
                          <th class="spu-kpi-table__rowhead" />
                          <th>库存<small>公斤</small></th>
                          <th>条数<small>条</small></th>
                          <th>坑位<small>个</small></th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr
                          v-for="row in skuFlowRows"
                          :key="row.label"
                          :class="{ 'is-total': row.total }"
                        >
                          <th class="spu-kpi-table__rowhead" scope="row">{{ row.label }}</th>
                          <td :class="row.stockTone">{{ row.stock }}</td>
                          <td :class="row.rollsTone">{{ row.rolls }}</td>
                          <td :class="row.slotsTone">{{ row.slots }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>

              <template v-if="returnRecordsReal">
                <section class="spu-section">
                  <div class="spu-section-head">
                    <h4>历史回货记录 <span class="spu-head-tag">回货表</span></h4>
                    <span class="spu-section-sub">
                      共 {{ formatInt(batchSummary.count) }} 条 · 历史合计
                      {{ formatQty(batchSummary.qtyKg) }} 公斤 · 历史流水，不代表当前在库批次
                    </span>
                  </div>
                  <div v-if="!batches.length" class="spu-empty">
                    该颜色暂无匹配的回货记录
                  </div>
                  <div v-else class="spu-table-wrap">
                    <table class="spu-table">
                      <thead>
                        <tr>
                          <th class="l">回货日期 / 下单</th>
                          <th class="l">生产卡号 / 缸号</th>
                          <th>数量<small>(公斤)</small></th>
                          <th class="l">染厂 / 供应商</th>
                          <th class="l">跟单人 / 货期</th>
                          <th class="l">备注</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr
                          v-for="batch in batches"
                          :key="batch.recordKey || batch.id"
                        >
                          <td class="l">
                            <div class="spu-cell-strong">
                              {{ batch.returnDate || '—' }}
                            </div>
                            <div class="spu-cell-sub">
                              下单 {{ batch.orderDate || '—' }} ·
                              {{ formatInt(batch.durationDays) }} 天
                            </div>
                          </td>
                          <td class="l">
                            <div class="spu-cell-strong" :title="batch.cardNo">
                              {{ batch.cardNo || '—' }}
                            </div>
                            <div class="spu-cell-sub" :title="batch.tankNo">
                              缸号 {{ batch.tankNo || '—' }}
                            </div>
                          </td>
                          <td>
                            <strong>{{ formatQty(batch.qtyKg) }}</strong>
                          </td>
                          <td class="l">
                            <div class="spu-cell-strong" :title="batch.factory">
                              {{ batch.factory || '—' }}
                            </div>
                            <div class="spu-cell-sub" :title="batch.supplier">
                              {{ batch.supplier || '—' }}
                            </div>
                          </td>
                          <td class="l">
                            <div class="spu-cell-sub" :title="batch.follower">
                              {{ batch.follower || '—' }}
                            </div>
                            <div class="spu-cell-sub">货期 {{ batch.grade || '—' }}</div>
                          </td>
                          <td class="l">
                            <div
                              v-if="batch.note"
                              class="spu-cell-note"
                              :title="batch.note"
                            >
                              {{ batch.note }}
                            </div>
                            <span v-else class="sb-muted">—</span>
                          </td>
                        </tr>
                      </tbody>
                      <tfoot>
                        <tr>
                          <td class="l">合计（{{ formatInt(batchSummary.count) }} 条）</td>
                          <td class="l">—</td>
                          <td>{{ formatQty(batchSummary.qtyKg) }}</td>
                          <td class="l" colspan="3">历史回货记录，不扣减库存</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </section>

                <section class="spu-section">
                  <div class="spu-section-head">
                    <h4>当前货位分配 <span class="spu-head-tag">区域级</span></h4>
                    <span class="spu-section-sub">
                      当前数据只分配到区域，暂无真实货架 / 仓位；区域分配为预览模拟口径
                    </span>
                  </div>
                  <div v-if="!colorAreaStat" class="spu-empty">暂无库位信息</div>
                  <div v-else class="spu-table-wrap">
                    <table class="spu-table">
                      <thead>
                        <tr>
                          <th class="l">所属区域</th>
                          <th class="l">库存仓</th>
                          <th class="l">分仓</th>
                          <th>在仓库存<small>(公斤)</small></th>
                          <th>在仓条数</th>
                          <th>占用坑位</th>
                          <th>区域容量</th>
                          <th>区域利用率</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td class="l">
                            <span class="spu-area-chip">
                              {{ colorRow?.areaCode || '—' }}
                            </span>
                          </td>
                          <td class="l">{{ colorRow?.warehouseName || '—' }}</td>
                          <td class="l">{{ colorRow?.subWarehouseName || '—' }}</td>
                          <td>{{ formatQty(colorRow?.stockKg) }}</td>
                          <td>{{ formatInt(colorRow?.inRolls) }}</td>
                          <td>{{ formatSlot(colorRow?.usedSlots) }}</td>
                          <td>{{ formatInt(colorAreaStat.capacitySlots) }}</td>
                          <td>{{ formatPercent(colorAreaStat.utilization) }}</td>
                        </tr>
                      </tbody>
                      <tfoot>
                        <tr>
                          <td class="l" colspan="3">合计（1 个区域）</td>
                          <td>{{ formatQty(colorRow?.stockKg) }}</td>
                          <td>{{ formatInt(colorRow?.inRolls) }}</td>
                          <td>{{ formatSlot(colorRow?.usedSlots) }}</td>
                          <td>—</td>
                          <td>—</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </section>
              </template>

              <template v-else>
                <section class="spu-section">
                  <div class="spu-section-head">
                    <h4>批次明细 <span class="spu-head-tag">预览模拟</span></h4>
                    <span class="spu-section-sub">
                      批号 / 数量 / 状态 / 首次入库 / 盘盈号 / 卷号 / 所属仓位（确定性模拟，不代表现场批次）
                    </span>
                  </div>
                  <div v-if="!batches.length" class="spu-empty">
                    当前无在仓库存，暂无批次
                  </div>
                  <div v-else class="spu-table-wrap">
                    <table class="spu-table">
                      <thead>
                        <tr>
                          <th class="l">批号</th>
                          <th>数量<small>(公斤)</small></th>
                          <th class="c">单位</th>
                          <th class="c">状态</th>
                          <th class="l">批次首次入库时间</th>
                          <th class="l">盘盈号</th>
                          <th class="l">卷号</th>
                          <th class="l">所属仓位</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="batch in batches" :key="batch.batchNo">
                          <td class="l">
                            <div class="spu-cell-strong" :title="batch.batchNo">
                              {{ batch.batchNo }}
                            </div>
                          </td>
                          <td>{{ formatQty(batch.qtyKg) }}</td>
                          <td class="c">公斤</td>
                          <td class="c">
                            <span
                              class="sb-pill"
                              :class="batchStatusClass(batch.status)"
                            >
                              {{ batch.status || '在库' }}
                            </span>
                          </td>
                          <td class="l">{{ formatFirstIn(batch.firstIn) }}</td>
                          <td class="l">{{ batch.lotNo || '—' }}</td>
                          <td class="l">{{ batch.rollNo || '—' }}</td>
                          <td class="l">{{ batch.slot || '—' }}</td>
                        </tr>
                      </tbody>
                      <tfoot>
                        <tr>
                          <td class="l">合计（{{ formatInt(batchSummary.count) }} 批）</td>
                          <td>{{ formatQty(batchSummary.qtyKg) }}</td>
                          <td class="c">公斤</td>
                          <td colspan="5">—</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </section>

                <section class="spu-section">
                  <div class="spu-section-head">
                    <h4>当前货位分配 <span class="spu-head-tag">预览模拟</span></h4>
                    <span class="spu-section-sub">
                      该品名 + 颜色占用的分仓与区域容量（暂无真实货架 / 仓位，按批次仓位预览模拟）
                    </span>
                  </div>
                  <div v-if="!simulatedSlotRows.length" class="spu-empty">
                    暂无货位信息
                  </div>
                  <div v-else class="spu-table-wrap">
                    <table class="spu-table">
                      <thead>
                        <tr>
                          <th class="l">所属仓位</th>
                          <th class="l">分仓</th>
                          <th>数量<small>(公斤)</small></th>
                          <th>条数</th>
                          <th>占用坑位</th>
                          <th>区域容量</th>
                          <th>区域利用率</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="slot in simulatedSlotRows" :key="slot.slot">
                          <td class="l">{{ slot.slot }}</td>
                          <td class="l">{{ slot.subWarehouseName }}</td>
                          <td>{{ formatQty(slot.qtyKg) }}</td>
                          <td>{{ formatInt(slot.rolls) }}</td>
                          <td>{{ formatInt(slot.usedSlots) }}</td>
                          <td>{{ formatInt(slot.capacity) }}</td>
                          <td>{{ formatPercent(slot.utilization) }}</td>
                        </tr>
                      </tbody>
                      <tfoot>
                        <tr>
                          <td class="l" colspan="2">
                            合计（{{ formatInt(simulatedSlotRows.length) }} 仓位）
                          </td>
                          <td>{{ formatQty(batchSummary.qtyKg) }}</td>
                          <td>{{ formatInt(batchSummary.rolls) }}</td>
                          <td>{{ formatInt(colorRow?.usedSlots) }}</td>
                          <td>—</td>
                          <td>—</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </section>
              </template>

              <section class="spu-section">
                <div class="spu-section-head">
                  <h4>口径说明</h4>
                </div>
                <div class="spu-note">{{ colorNote }}</div>
              </section>
            </template>
          </div>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.spu-modal-layer {
  position: fixed;
  inset: 0;
  z-index: 3300;
}

.spu-modal-layer.spu-modal-enter-active,
.spu-modal-layer.spu-modal-leave-active {
  transition: opacity 0.18s ease;
}

.spu-modal-layer.spu-modal-enter-active .spu-modal,
.spu-modal-layer.spu-modal-leave-active .spu-modal {
  transition: transform 0.18s ease, opacity 0.18s ease;
}

.spu-modal-layer.spu-modal-enter-from,
.spu-modal-layer.spu-modal-leave-to {
  opacity: 0;
}

.spu-modal-layer.spu-modal-enter-from .spu-modal,
.spu-modal-layer.spu-modal-leave-to .spu-modal {
  transform: translate(-50%, -48%);
}

.spu-modal-mask {
  position: absolute;
  inset: 0;
  background: rgba(34, 49, 58, 0.4);
}

.spu-modal {
  position: absolute;
  top: 50%;
  left: 50%;
  display: flex;
  flex-direction: column;
  width: min(1120px, calc(100vw - 64px));
  max-height: calc(100vh - 56px);
  min-height: 360px;
  overflow: hidden;
  border: 1px solid #96a8b2;
  border-radius: 8px;
  background: #fff;
  box-shadow: 0 26px 60px -24px rgba(28, 49, 61, 0.55);
  transform: translate(-50%, -50%);
}

.spu-modal.spu-modal--wide {
  width: min(1400px, calc(100vw - 40px));
}

.spu-modal-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 8px 10px;
  flex: 0 0 auto;
  min-height: 62px;
  padding: 11px 16px;
  border-bottom: 1px solid var(--sb-line, #aab6be);
  background: #edf3f5;
}

.spu-modal-heading {
  flex: 1 1 320px;
  min-width: 0;
}

.spu-modal-title-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.spu-modal-title-line h3 {
  margin: 0;
  color: #2d4452;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.3;
}

.spu-modal-heading p {
  margin: 4px 0 0;
  color: var(--sb-muted, #65737c);
  font-size: 11.5px;
  line-height: 1.55;
}

.spu-back-btn {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  height: 26px;
  padding: 0 9px;
  border: 1px solid #bcc9d0;
  border-radius: 4px;
  background: #fff;
  color: var(--sb-primary-dark, #315e77);
  font-size: 11.5px;
  cursor: pointer;
}

.spu-back-btn:hover {
  border-color: var(--sb-primary, #3f718d);
  background: #f8fbfc;
}

.spu-modal-head .sb-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 29px;
  height: 29px;
  padding: 0;
  border: 1px solid #bcc9d0;
  border-radius: 5px;
  background: #fff;
  color: #49606d;
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}

.spu-modal-head .sb-icon-btn:hover {
  border-color: var(--sb-primary, #3f718d);
  background: #f8fbfc;
  color: var(--sb-primary-dark, #315e77);
}

.spu-status {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.spu-status--ok {
  background: #e3f2e8;
  color: var(--sb-ok);
}

.spu-status--tight {
  background: #fbf0dc;
  color: var(--sb-warn);
}

.spu-status--over {
  background: #fbe5e4;
  color: var(--sb-over);
}

.spu-modal-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 4px 16px 20px;
  background: #fff;
}

.spu-section {
  padding-top: 14px;
}

.spu-section + .spu-section {
  margin-top: 4px;
  border-top: 1px solid #e3eaee;
}

.spu-section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  margin-bottom: 8px;
}

.spu-section-head h4 {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  margin: 0;
  color: #334b59;
  font-size: 13px;
  font-weight: 700;
}

.spu-section-head h4::before {
  content: "";
  width: 3px;
  height: 13px;
  border-radius: 2px;
  background: var(--sb-primary);
}

.spu-section-sub {
  color: var(--sb-muted);
  font-size: 11px;
  line-height: 1.5;
}

.spu-head-tag {
  margin-left: 2px;
  padding: 1px 5px;
  border: 1px solid #c5d5df;
  border-radius: 3px;
  background: #f2f7fa;
  color: #3c5c70;
  font-size: 10px;
  font-weight: 500;
}

.spu-help {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 15px;
  height: 15px;
  border: 1px solid var(--sb-line, #aab6be);
  border-radius: 50%;
  color: var(--sb-muted, #65737c);
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  cursor: help;
  user-select: none;
}

.spu-kpi-range {
  margin-left: auto;
  color: var(--sb-muted, #65737c);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.spu-kpi-row {
  display: grid;
  grid-template-columns: repeat(2, max-content);
  justify-content: start;
  align-items: stretch;
  gap: 10px;
  margin-top: 10px;
  margin-bottom: 4px;
}

.spu-kpi-row--three {
  grid-template-columns: repeat(3, max-content);
}

.spu-kpi-card {
  display: flex;
  flex-direction: column;
  width: max-content;
  max-width: 100%;
  min-width: 0;
  padding: 10px 10px 12px;
  border: 1px solid #cfd8dd;
  border-radius: 6px;
  background: #fff;
}

.spu-kpi-head {
  align-items: center;
  gap: 3px 8px;
  margin-bottom: 6px;
}

.spu-kpi-head h4 {
  font-size: 15px;
}

.spu-kpi-head .spu-section-sub {
  flex: 1 0 100%;
  font-size: 11px;
  line-height: 1.45;
}

.spu-kpi-row + .spu-section {
  border-top: 1px solid #e3eaee;
}

.spu-kpi-table-wrap {
  overflow-x: auto;
}

.spu-kpi-table {
  width: auto;
  max-width: 100%;
  border-collapse: collapse;
  table-layout: auto;
}

.spu-kpi-table th,
.spu-kpi-table td {
  text-align: left;
}

.spu-kpi-table thead th {
  padding: 0 9px 7px;
  border-bottom: 1px solid var(--sb-line, #aab6be);
  color: var(--sb-text-2, #55656f);
  font-size: 16px;
  font-weight: 600;
  line-height: 1.3;
  white-space: nowrap;
}

.spu-kpi-table thead th:first-child {
  padding-left: 0;
}

.spu-kpi-table thead th + th,
.spu-kpi-table tbody td {
  border-left: 1px solid var(--sb-line-light, #c8d1d6);
}

.spu-kpi-table thead th small {
  margin-left: 4px;
  color: var(--sb-muted, #65737c);
  font-size: 1em;
  font-weight: 500;
}

.spu-kpi-table th.spu-kpi-table__rowhead {
  padding: 0 11px 7px 0;
  color: var(--sb-muted, #65737c);
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  white-space: nowrap;
}

.spu-kpi-table tbody th.spu-kpi-table__rowhead {
  padding: 9px 11px 9px 0;
  border-bottom: 1px solid var(--sb-line-soft, #dfe6ea);
  color: var(--sb-text-2, #55656f);
}

.spu-kpi-table tbody td {
  padding: 9px 9px;
  border-bottom: 1px solid var(--sb-line-soft, #dfe6ea);
  color: var(--sb-text, #2f3b43);
  font-size: clamp(24px, 2.1vw, 30px);
  font-weight: 700;
  line-height: 1.1;
  letter-spacing: -0.4px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.spu-kpi-table tbody tr:last-child td,
.spu-kpi-table tbody tr:last-child th {
  border-bottom: 0;
}

.spu-kpi-table tr.is-total th,
.spu-kpi-table tr.is-total td {
  padding-top: 11px;
  border-top: 1px solid var(--sb-line, #aab6be);
  border-bottom: 0;
  color: var(--sb-primary-dark, #315e77);
}

.spu-kpi-table tr.is-total th.spu-kpi-table__rowhead {
  color: #2e4654;
  font-weight: 600;
}

.spu-kpi-table tbody td.spu-pos {
  color: var(--sb-ok, #557a68);
}

.spu-kpi-table tbody td.spu-neg {
  color: var(--sb-over, #b64c45);
}

.spu-kpi-table--area tbody th.spu-kpi-table__rowhead {
  color: #2d4452;
  font-size: 18px;
  font-weight: 700;
}

.spu-area-caption {
  margin-top: 6px;
  color: var(--sb-muted, #65737c);
  font-size: 11px;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.spu-kpi-status {
  font-size: 18px;
  font-weight: 700;
}

.spu-kpi-status--ok {
  color: var(--sb-ok, #557a68);
}

.spu-kpi-status--tight {
  color: var(--sb-warn, #a66f25);
}

.spu-kpi-status--over {
  color: var(--sb-over, #b64c45);
}

.spu-table-wrap {
  overflow-x: auto;
  border: 1px solid #cfd8dd;
  border-radius: 4px;
}

.spu-table {
  width: 100%;
  border-collapse: collapse;
  background: #fff;
  color: var(--sb-text-2);
  font-size: 11.5px;
}

.spu-color-table {
  min-width: 860px;
}

.spu-table th,
.spu-table td {
  padding: 6px 8px;
  border-bottom: 1px solid #e3eaee;
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.spu-table th {
  background: #e8eff2;
  color: #3a515f;
  font-weight: 600;
  text-align: right;
}

.spu-table th.l,
.spu-table td.l {
  text-align: left;
}

.spu-table th.c,
.spu-table td.c {
  text-align: center;
}

.spu-table th small {
  margin-left: 2px;
  color: #617480;
  font-size: 10px;
  font-weight: 400;
}

.spu-table tbody tr:last-child td {
  border-bottom: 0;
}

.spu-table tbody tr.is-clickable {
  cursor: pointer;
}

.spu-table tbody tr.is-clickable:hover td,
.spu-table tbody tr.is-clickable:focus td {
  background: #eef6fb;
}

.spu-table tbody tr.is-clickable:focus {
  outline: none;
}

.spu-table tfoot td {
  border-top: 1px solid #cfd8dd;
  border-bottom: 0;
  background: #f1f7fa;
  color: #25486f;
  font-weight: 600;
}

.spu-color-link {
  color: var(--sb-primary-dark, #315e77);
  font-weight: 600;
}

.spu-table tbody tr.is-clickable:hover .spu-color-link {
  text-decoration: underline;
}

.spu-area-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  height: 20px;
  padding: 0 6px;
  border: 1px solid #c5d5df;
  border-radius: 3px;
  background: #eef5f9;
  color: #335d75;
  font-size: 11px;
  font-weight: 600;
}

.spu-cell-strong {
  color: #2e424f;
  font-weight: 600;
}

.spu-cell-sub {
  margin-top: 2px;
  overflow: hidden;
  color: var(--sb-muted);
  font-size: 10px;
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.spu-cell-note {
  max-width: 220px;
  overflow: hidden;
  color: var(--sb-text-2);
  font-size: 10.5px;
  line-height: 1.5;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.spu-dist-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.spu-dist-row {
  display: grid;
  grid-template-columns: 42px minmax(140px, 1fr) auto;
  align-items: center;
  gap: 10px;
}

.spu-dist-code {
  color: #314a58;
  font-size: 12px;
  font-weight: 700;
}

.spu-dist-bar {
  position: relative;
  height: 14px;
  overflow: hidden;
  border: 1px solid #d6e0e5;
  border-radius: 3px;
  background: #e8eef1;
}

.spu-dist-bar__used {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  background: #4f8aa8;
}

.spu-dist-bar__need {
  position: absolute;
  top: 0;
  bottom: 0;
  background: #e8b56b;
}

.spu-dist-bar__cap {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  background: #263f4d;
  transform: translateX(-1px);
}

.spu-dist-val {
  color: var(--sb-text-2);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.spu-dist-val b {
  color: #2f4b5c;
}

.spu-dist-area-status {
  margin-left: 4px;
  color: var(--sb-muted);
  font-size: 10.5px;
}

.spu-area-note {
  margin-top: 7px;
  padding: 8px 10px;
  border: 1px solid #d6e0e5;
  border-radius: 4px;
  background: #f8fafb;
  color: var(--sb-muted);
  font-size: 11px;
  line-height: 1.6;
}

.spu-area-note b {
  color: #2f4b5c;
}

.spu-advice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid #cad8df;
  border-left: 3px solid var(--sb-primary);
  border-radius: 4px;
  background: #f4f8fa;
  color: var(--sb-text-2);
  font-size: 12px;
  line-height: 1.7;
}

.spu-advice-tag {
  flex: 0 0 auto;
  margin-top: 2px;
  padding: 1px 6px;
  border-radius: 3px;
  background: var(--sb-primary);
  color: #fff;
  font-size: 10.5px;
  font-weight: 600;
}

.spu-note {
  padding: 9px 11px;
  border: 1px solid #cad8df;
  border-left: 3px solid var(--sb-primary);
  border-radius: 4px;
  background: #f4f8fa;
  color: var(--sb-text-2);
  font-size: 11.5px;
  line-height: 1.7;
}

.spu-empty {
  padding: 18px 12px;
  border: 1px dashed #cfd8dd;
  border-radius: 4px;
  background: #f8fafb;
  color: var(--sb-muted);
  font-size: 12px;
  text-align: center;
}

.spu-pos {
  color: var(--sb-ok, #557a68);
}

.spu-neg {
  color: var(--sb-over, #b64c45);
}

@media (max-width: 1350px) {
  .spu-kpi-row--three {
    grid-template-columns: repeat(2, max-content);
  }
}

@media (max-width: 1060px) {
  .spu-kpi-row--three {
    grid-template-columns: max-content;
  }
}

@media (max-width: 900px) {
  .spu-kpi-row {
    grid-template-columns: max-content;
  }
}

@media (max-width: 760px) {
  .spu-modal,
  .spu-modal.spu-modal--wide {
    width: calc(100vw - 20px);
    max-height: calc(100vh - 20px);
  }

  .spu-modal-body {
    padding: 4px 12px 16px;
  }

  .spu-kpi-row,
  .spu-kpi-row--three {
    grid-template-columns: minmax(0, 1fr);
  }

  .spu-kpi-card {
    width: 100%;
  }

  .spu-dist-row {
    grid-template-columns: 36px minmax(0, 1fr);
  }

  .spu-dist-val {
    grid-column: 1 / -1;
    padding-left: 46px;
  }
}
</style>
