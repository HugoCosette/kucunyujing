<script setup>
import { computed, ref, watch } from 'vue'
import SlotBoardPager from '@/components/slot-board/SlotBoardPager.vue'
import {
  formatInt,
  formatPercent,
  formatQty,
  formatSlot,
  gradeToneClass,
  statusClass,
  statusLabel,
} from '@/slotBoard/format'

const props = defineProps({
  area: { type: Object, default: null },
})

const emit = defineEmits(['open-sku'])

const PAGE_SIZE = 50
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
const page = ref(1)
const warningRank = (row) =>
  row?.urgencyTone === 'red' ? 2 : row?.urgencyTone === 'yellow' ? 1 : 0

const sortedRows = computed(() => {
  const rows = props.area?.rows ?? []
  return [...rows].sort((first, second) => {
    const warnDiff = warningRank(second) - warningRank(first)
    if (warnDiff !== 0) return warnDiff
    const stockDiff = (Number(second.stockKg) || 0) - (Number(first.stockKg) || 0)
    if (stockDiff !== 0) return stockDiff
    return (
      collator.compare(first.product, second.product) ||
      collator.compare(first.color, second.color) ||
      String(first.skuId).localeCompare(String(second.skuId))
    )
  })
})

const safePage = computed(() =>
  Math.min(
    Math.max(1, page.value),
    Math.max(1, Math.ceil(sortedRows.value.length / PAGE_SIZE)),
  ),
)

const pageRows = computed(() => {
  const start = (safePage.value - 1) * PAGE_SIZE
  return sortedRows.value.slice(start, start + PAGE_SIZE)
})

watch(
  () => [props.area?.areaCode, sortedRows.value.length],
  () => {
    page.value = 1
  },
)

function openSku(row) {
  emit('open-sku', row.skuId)
}

function warningLabel(row) {
  if (row?.urgencyTone === 'red') return '紧急'
  if (row?.urgencyTone === 'yellow') return '常规'
  return ''
}

function warningClass(row) {
  return row?.urgencyTone === 'red' ? 'sb-badge--warn' : 'sb-badge--amber'
}
</script>

<template>
  <div v-if="!area" class="sb-empty">
    <div class="sb-empty__title">暂无区域数据</div>
    <div>请重新选择库位区域。</div>
  </div>

  <div v-else class="area-drawer">
    <div class="area-drawer__intro">
      <span v-if="area.aliases?.length" class="sb-badge">
        别名 {{ area.aliases.join('、') }}
      </span>
      <span class="sb-pill" :class="`sb-pill--${statusClass(area.status)}`">
        {{ statusLabel(area.status) }}
      </span>
    </div>

    <div class="sb-metric-grid sb-metric-grid--four area-drawer__metrics">
      <div class="sb-metric">
        <div class="sb-metric__label">区域容量</div>
        <div class="sb-metric__value">
          {{ formatInt(area.capacitySlots) }}<small>坑位</small>
        </div>
      </div>
      <div class="sb-metric">
        <div class="sb-metric__label">在仓已占</div>
        <div class="sb-metric__value">
          {{ formatSlot(area.usedSlots) }}<small>坑</small>
        </div>
        <div class="sb-metric__sub">
          {{ formatQty(area.stockKg) }} 公斤 · {{ formatInt(area.inRolls) }} 条
        </div>
      </div>
      <div class="sb-metric">
        <div class="sb-metric__label">在途预计</div>
        <div class="sb-metric__value">
          {{ formatSlot(area.needSlots) }}<small>坑</small>
        </div>
        <div class="sb-metric__sub">
          {{ formatQty(area.transitKg) }} 公斤 · {{ formatInt(area.trRolls) }} 条
        </div>
      </div>
      <div class="sb-metric">
        <div class="sb-metric__label">区域利用率</div>
        <div class="sb-metric__value">
          {{ formatPercent(area.utilization) }}
        </div>
        <div class="sb-metric__sub" :class="{ 'sb-neg': area.remaining < 0 }">
          总占 {{ formatSlot(area.totalSlots) }} 坑 ·
          {{ area.remaining >= 0 ? '剩余' : '超出' }}
          {{ formatSlot(Math.abs(area.remaining)) }} 坑
        </div>
      </div>
    </div>

    <div
      class="sb-bar area-drawer__bar"
      :class="`sb-bar--${statusClass(area.status)}`"
      title="在仓已占 / 在途预计 / 可用坑位"
    >
      <span
        class="sb-bar__used"
        :style="{
          width: `${Math.min(100, (area.usedSlots / Math.max(1, area.capacitySlots)) * 100)}%`,
        }"
      />
      <span
        class="sb-bar__need"
        :style="{
          width: `${Math.min(
            Math.max(0, 100 - (area.usedSlots / Math.max(1, area.capacitySlots)) * 100),
            (area.needSlots / Math.max(1, area.capacitySlots)) * 100,
          )}%`,
        }"
      />
    </div>

    <section class="sb-drawer-section">
      <div class="sb-drawer-section__head">
        <h4 class="sb-drawer-section__title">区域内 SKU</h4>
        <span class="sb-drawer-section__sub">
          共 {{ sortedRows.length.toLocaleString('zh-CN') }} 个
        </span>
      </div>

      <div v-if="!sortedRows.length" class="sb-empty">
        <div class="sb-empty__title">该区域暂无 SKU</div>
        <div>当前筛选条件下没有分到该区域的可见 SKU。</div>
      </div>

      <template v-else>
        <div class="sb-table-wrap area-drawer__table">
          <table class="sb-table">
            <colgroup>
              <col style="width: 124px" />
              <col style="width: 156px" />
              <col style="width: 44px" />
              <col style="width: 70px" />
              <col style="width: 46px" />
              <col style="width: 50px" />
              <col style="width: 68px" />
              <col style="width: 50px" />
              <col style="width: 44px" />
            </colgroup>
            <thead>
              <tr>
                <th>品名</th>
                <th>颜色</th>
                <th class="sb-center">分级</th>
                <th class="sb-num">在仓<small>公斤</small></th>
                <th class="sb-num">条数</th>
                <th class="sb-num">已占坑</th>
                <th class="sb-num">在途<small>公斤</small></th>
                <th class="sb-num">预计占</th>
                <th class="sb-center area-drawer__detail-col">详情</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in pageRows"
                :key="row.skuId"
                class="is-clickable"
                tabindex="0"
                role="button"
                :aria-label="`查看 ${row.product} ${row.color} 详情`"
                @click="openSku(row)"
                @keydown.enter.prevent="openSku(row)"
                @keydown.space.prevent="openSku(row)"
              >
                <td>
                  <strong class="area-drawer__product" :title="row.product">
                    {{ row.product }}
                  </strong>
                </td>
                <td>
                  <div class="area-drawer__color-cell">
                    <span class="area-drawer__color" :title="row.color">
                      {{ row.color }}
                    </span>
                    <span
                      v-if="warningLabel(row)"
                      class="sb-badge"
                      :class="warningClass(row)"
                    >
                      {{ warningLabel(row) }}
                    </span>
                    <span v-if="row.negativeStock" class="sb-badge sb-badge--warn">
                      负库存
                    </span>
                  </div>
                </td>
                <td class="sb-center">
                  <span class="sb-grade" :class="`sb-grade--${gradeToneClass(row.gradeKey)}`">
                    {{ row.gradeLabel || '—' }}
                  </span>
                </td>
                <td class="sb-num">{{ formatQty(row.stockKg) }}</td>
                <td
                  class="sb-num"
                  :class="{ 'sb-neg': row.stockRollsAnomaly }"
                  :title="
                    row.stockRollsAnomaly
                      ? '库存条数小于 0 或为 0 但仍有库存，占坑按 0 折算'
                      : '来自库存结存表的库存条数'
                  "
                >
                  {{ formatInt(row.inRolls) }}
                </td>
                <td class="sb-num">{{ formatSlot(row.usedSlots) }}</td>
                <td class="sb-num">{{ formatQty(row.transitKg) }}</td>
                <td class="sb-num">{{ formatSlot(row.needSlots) }}</td>
                <td class="sb-center area-drawer__detail-col">
                  <span class="sb-row-link">查看</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <SlotBoardPager
          v-model:page="page"
          :page-size="PAGE_SIZE"
          :total="sortedRows.length"
          class="area-drawer__pager"
        />
      </template>
    </section>
  </div>
</template>

<style scoped>
.area-drawer__intro {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  margin-bottom: 10px;
}

.area-drawer__intro .sb-badge {
  margin-right: auto;
}

.area-drawer__metrics {
  margin-bottom: 10px;
}

.area-drawer__bar {
  margin-bottom: 14px;
}

.area-drawer__table {
  max-height: 430px;
  border-bottom-left-radius: 0;
  border-bottom-right-radius: 0;
}

.area-drawer__table .sb-table {
  min-width: 652px;
  table-layout: fixed;
}

.area-drawer__table .sb-table th,
.area-drawer__table .sb-table td {
  padding: 0 7px;
  font-size: 11px;
}

.area-drawer__table .sb-table th {
  height: 29px;
  font-size: 10.5px;
}

.area-drawer__table .sb-table tbody tr.is-clickable:hover td:first-child {
  box-shadow: inset 2px 0 0 var(--sb-primary);
}

.area-drawer__table .sb-table .area-drawer__detail-col {
  width: 44px;
  padding-right: 4px;
  padding-left: 2px;
}

.area-drawer__pager {
  border: 1px solid var(--sb-line);
  border-top: 0;
  border-radius: 0 0 5px 5px;
}

.area-drawer__product {
  display: block;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  color: #2e3f49;
  font-size: 12px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.area-drawer__color-cell {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  overflow: hidden;
}

.area-drawer__color {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 90px;
  padding: 1px 5px;
  overflow: hidden;
  border-radius: 3px;
  background: #e9eef1;
  color: var(--sb-text-2);
  font-size: 10px;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.area-drawer__color-cell .sb-badge {
  flex: 0 0 auto;
}

@media (max-width: 640px) {
  .area-drawer__metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
