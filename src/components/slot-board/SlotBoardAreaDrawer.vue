<script setup>
import { computed, ref, watch } from 'vue'
import SlotBoardPager from '@/components/slot-board/SlotBoardPager.vue'
import {
  formatInt,
  formatPercent,
  formatQty,
  formatSignedQty,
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

const flowRolls = computed(() => {
  let inflowRolls = 0
  let outflowRolls = 0
  for (const row of props.area?.rows ?? []) {
    inflowRolls += Number(row.inflowRolls) || 0
    outflowRolls += Number(row.outflowRolls) || 0
  }
  return { inflowRolls, outflowRolls }
})

const uniqueProductCount = computed(() => {
  const set = new Set()
  for (const row of props.area?.rows ?? []) {
    const product = String(row.product ?? '').trim()
    if (product) set.add(product)
  }
  return set.size
})

const catStats = computed(() => {
  const map = new Map()
  for (const row of props.area?.rows ?? []) {
    const key = String(row.treeCategory ?? '').trim() || '未分类'
    if (!map.has(key)) map.set(key, { key, stockKg: 0, inRolls: 0 })
    const item = map.get(key)
    item.stockKg += Number(row.stockKg) || 0
    item.inRolls += Number(row.inRolls) || 0
  }
  return [...map.values()].sort((first, second) => second.stockKg - first.stockKg)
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

    <div class="area-drawer__metrics">
      <div class="sb-metric-grid sb-metric-grid--four">
        <div class="sb-metric">
          <div class="sb-metric__label">区域容量</div>
          <div class="sb-metric__value">
            {{ formatInt(area.capacitySlots) }}<small>坑位</small>
          </div>
          <div class="sb-metric__sub">
            {{ area.subWarehouseName || '—' }}
          </div>
        </div>
        <div class="sb-metric">
          <div class="sb-metric__label">在仓库存</div>
          <div class="sb-metric__value">
            {{ formatQty(area.stockKg) }}<small>公斤</small>
          </div>
          <div class="sb-metric__sub">在仓 {{ formatInt(area.inRolls) }} 条</div>
        </div>
        <div class="sb-metric">
          <div class="sb-metric__label">在途库存</div>
          <div class="sb-metric__value">
            {{ formatQty(area.transitKg) }}<small>公斤</small>
          </div>
          <div class="sb-metric__sub">在途 {{ formatInt(area.trRolls) }} 条</div>
        </div>
        <div class="sb-metric">
          <div class="sb-metric__label">明细行数</div>
          <div class="sb-metric__value">
            {{ formatInt(area.rows?.length ?? 0) }}<small>行</small>
          </div>
          <div class="sb-metric__sub">{{ formatInt(uniqueProductCount) }} 个品名</div>
        </div>
      </div>

      <div class="sb-metric-grid sb-metric-grid--four">
        <div class="sb-metric">
          <div class="sb-metric__label">在仓占坑位</div>
          <div class="sb-metric__value">
            {{ formatSlot(area.usedSlots) }}<small>个</small>
          </div>
          <div class="sb-metric__sub">
            占容量
            {{ formatPercent((area.usedSlots || 0) / Math.max(1, area.capacitySlots || 1)) }}
          </div>
        </div>
        <div class="sb-metric">
          <div class="sb-metric__label">在途占坑位</div>
          <div class="sb-metric__value">
            {{ formatSlot(area.needSlots) }}<small>个</small>
          </div>
          <div class="sb-metric__sub">在途入库后新增</div>
        </div>
        <div class="sb-metric">
          <div class="sb-metric__label">总占坑位</div>
          <div class="sb-metric__value">
            {{ formatSlot(area.totalSlots) }}<small>个</small>
          </div>
          <div class="sb-metric__sub">占容量 {{ formatPercent(area.utilization) }}</div>
        </div>
        <div class="sb-metric">
          <div class="sb-metric__label">剩余坑位</div>
          <div class="sb-metric__value" :class="{ 'sb-neg': area.remaining < 0 }">
            {{ formatSlot(area.remaining) }}<small>个</small>
          </div>
          <div class="sb-metric__sub">
            {{ area.remaining >= 0 ? '可用余量' : '已超出' }}
          </div>
        </div>
      </div>

      <div class="sb-metric-grid sb-metric-grid--four">
        <div class="sb-metric">
          <div class="sb-metric__label">利用率</div>
          <div class="sb-metric__value">{{ formatPercent(area.utilization) }}</div>
          <div class="sb-metric__sub">{{ statusLabel(area.status) }}</div>
        </div>
        <div class="sb-metric">
          <div class="sb-metric__label">流入库存</div>
          <div class="sb-metric__value">
            {{ formatInt(area.inflowKg) }}<small>公斤</small>
          </div>
          <div class="sb-metric__sub">流入 {{ formatInt(flowRolls.inflowRolls) }} 条</div>
        </div>
        <div class="sb-metric">
          <div class="sb-metric__label">流出库存</div>
          <div class="sb-metric__value">
            {{ formatInt(area.outflowKg) }}<small>公斤</small>
          </div>
          <div class="sb-metric__sub">流出 {{ formatInt(flowRolls.outflowRolls) }} 条</div>
        </div>
        <div class="sb-metric">
          <div class="sb-metric__label">库存变动</div>
          <div
            class="sb-metric__value"
            :class="area.netKg > 0 ? 'sb-pos' : area.netKg < 0 ? 'sb-neg' : ''"
          >
            {{ formatSignedQty(area.netKg) }}<small>公斤</small>
          </div>
          <div class="sb-metric__sub">流入 − 流出</div>
        </div>
      </div>
    </div>

    <div
      class="sb-bar area-drawer__bar"
      :class="`sb-bar--${statusClass(area.status)}`"
      title="在仓占坑 / 在途占坑 / 可用坑位"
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

    <section v-if="catStats.length" class="sb-drawer-section">
      <div class="sb-drawer-section__head">
        <h4 class="sb-drawer-section__title">品类分布</h4>
        <span class="sb-drawer-section__sub">按树形分类</span>
      </div>
      <div class="area-drawer__cats">
        <span v-for="cat in catStats" :key="cat.key" class="area-drawer__cat">
          {{ cat.key }} · 在仓 <b>{{ formatQty(cat.stockKg) }}</b> 公斤 /
          <b>{{ formatInt(cat.inRolls) }}</b> 条
        </span>
      </div>
    </section>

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
              <col style="width: 104px" />
              <col style="width: 116px" />
              <col style="width: 42px" />
              <col style="width: 64px" />
              <col style="width: 44px" />
              <col style="width: 60px" />
              <col style="width: 64px" />
              <col style="width: 60px" />
              <col style="width: 54px" />
              <col style="width: 54px" />
              <col style="width: 54px" />
              <col style="width: 40px" />
            </colgroup>
            <thead>
              <tr>
                <th>品名</th>
                <th>颜色</th>
                <th class="sb-center">分级</th>
                <th class="sb-num">在仓<small>公斤</small></th>
                <th class="sb-num">条数</th>
                <th class="sb-num">在仓占坑</th>
                <th class="sb-num">在途<small>公斤</small></th>
                <th class="sb-num">在途占坑</th>
                <th class="sb-num">流入</th>
                <th class="sb-num">流出</th>
                <th class="sb-num">变动</th>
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
                <td class="sb-num">{{ formatQty(row.inflowKg) }}</td>
                <td class="sb-num">{{ formatQty(row.outflowKg) }}</td>
                <td
                  class="sb-num"
                  :class="row.netKg > 0 ? 'sb-pos' : row.netKg < 0 ? 'sb-neg' : ''"
                >
                  {{ formatSignedQty(row.netKg) }}
                </td>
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
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 10px;
}

.area-drawer__cats {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.area-drawer__cat {
  padding: 3px 9px;
  border: 1px solid var(--sb-line-soft);
  border-radius: 999px;
  background: #f3f6f7;
  color: var(--sb-text-2);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}

.area-drawer__cat b {
  color: var(--sb-text);
  font-weight: 600;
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
  min-width: 780px;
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
  display: flex;
  justify-content: flex-end;
  width: 100%;
  padding: 7px 11px;
  border: 1px solid var(--sb-line);
  border-top: 0;
  border-radius: 0 0 5px 5px;
  background: var(--sb-soft);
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
