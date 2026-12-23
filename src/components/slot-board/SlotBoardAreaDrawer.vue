<script setup>
import { computed, ref, watch } from 'vue'
import SlotBoardPager from '@/components/slot-board/SlotBoardPager.vue'
import { filterSpuRows, groupSpuRows } from '@/slotBoard/engine'
import {
  formatInt,
  formatPercent,
  formatQty,
  formatSignedInt,
  formatSignedQty,
  formatSlot,
  gradeToneClass,
  statusClass,
  statusLabel,
} from '@/slotBoard/format'

const props = defineProps({
  area: { type: Object, default: null },
  scope: { type: String, default: 'area' },
})

const emit = defineEmits(['open-spu', 'open-area'])

const scopeName = computed(() => (props.scope === 'subwarehouse' ? '分仓' : '区域'))
const groupAreas = computed(() => props.area?.areas ?? [])

const PAGE_SIZE = 50
const page = ref(1)

// 区域抽屉只展示 SPU（按品名聚合本区全部颜色），点行进入 SPU 弹窗；SKU 明细从 SPU 弹窗进入。
const spuRows = computed(() =>
  filterSpuRows(groupSpuRows(props.area?.rows ?? []), {}),
)

const flowRolls = computed(() => {
  let inflowRolls = 0
  let outflowRolls = 0
  for (const row of props.area?.rows ?? []) {
    inflowRolls += Number(row.inflowRolls) || 0
    outflowRolls += Number(row.outflowRolls) || 0
  }
  return { inflowRolls, outflowRolls, deltaRolls: inflowRolls - outflowRolls }
})

const safePage = computed(() =>
  Math.min(
    Math.max(1, page.value),
    Math.max(1, Math.ceil(spuRows.value.length / PAGE_SIZE)),
  ),
)

const pageRows = computed(() => {
  const start = (safePage.value - 1) * PAGE_SIZE
  return spuRows.value.slice(start, start + PAGE_SIZE)
})

watch(
  () => [props.area?.areaKey || props.area?.areaCode, spuRows.value.length],
  () => {
    page.value = 1
  },
)

function openSpu(row) {
  if (!row?.product) return
  emit('open-spu', row.product)
}

function warningLabel(row) {
  if (!row?.warningCount) return ''
  return `预警 ${row.warningCount}`
}

function warningClass(row) {
  return row?.warningRank === 2 ? 'sb-badge--warn' : 'sb-badge--amber'
}
</script>

<template>
  <div v-if="!area" class="sb-empty">
    <div class="sb-empty__title">暂无{{ scopeName }}数据</div>
    <div>请重新选择库位{{ scopeName }}。</div>
  </div>

  <div v-else class="area-drawer">
    <section class="sb-drawer-section">
      <div class="sb-drawer-section__head">
        <h4 class="sb-drawer-section__title">{{ scopeName }}概览</h4>
      </div>
      <div class="sb-card area-summary">
        <div class="area-summary__hero">
          <div class="area-summary__hero-top">
            <strong class="area-summary__util">{{ formatPercent(area.utilization) }}</strong>
            <span
              class="area-summary__status"
              :class="`area-summary__status--${statusClass(area.status)}`"
            >
              {{ statusLabel(area.status) }}
            </span>
          </div>
          <div class="area-summary__caption">
            总占 {{ formatSlot(area.totalSlots) }} / {{ formatInt(area.capacitySlots) }} 坑 ·
            {{
              area.remaining >= 0
                ? `剩余 ${formatSlot(area.remaining)} 坑`
                : `超出 ${formatSlot(Math.abs(area.remaining))} 坑`
            }}
          </div>
          <div
            class="sb-bar area-summary__bar"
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
          <div class="area-summary__legend">
            <span><i class="area-dot area-dot--used" />在仓占坑 {{ formatSlot(area.usedSlots) }}</span>
            <span><i class="area-dot area-dot--need" />在途占坑 {{ formatSlot(area.needSlots) }}</span>
          </div>
        </div>

        <div v-if="scope === 'subwarehouse'" class="area-sub-tiles">
          <div class="area-sub-tile">
            <span>在仓占坑</span>
            <strong>{{ formatSlot(area.usedSlots) }}<small>坑</small></strong>
          </div>
          <div class="area-sub-tile">
            <span>在途占坑</span>
            <strong>{{ formatSlot(area.needSlots) }}<small>坑</small></strong>
          </div>
          <div class="area-sub-tile">
            <span>总占坑</span>
            <strong>{{ formatSlot(area.totalSlots) }}<small>坑</small></strong>
          </div>
          <div class="area-sub-tile">
            <span>分仓容量</span>
            <strong>{{ formatInt(area.capacitySlots) }}<small>坑</small></strong>
          </div>
        </div>

        <div v-else class="area-summary__tables">
          <table class="area-kpi-table" :aria-label="`${scopeName}库存与占坑`">
            <thead>
              <tr>
                <th class="area-kpi-table__rowhead" />
                <th>库存<small>(公斤)</small></th>
                <th>条数</th>
                <th>占坑</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th class="area-kpi-table__rowhead" scope="row">在仓</th>
                <td>{{ formatQty(area.stockKg) }}</td>
                <td>{{ formatInt(area.inRolls) }}</td>
                <td>{{ formatSlot(area.usedSlots) }}</td>
              </tr>
              <tr>
                <th class="area-kpi-table__rowhead" scope="row">在途</th>
                <td>{{ formatQty(area.transitKg) }}</td>
                <td>{{ formatInt(area.trRolls) }}</td>
                <td>{{ formatSlot(area.needSlots) }}</td>
              </tr>
              <tr class="is-total">
                <th class="area-kpi-table__rowhead" scope="row">合计</th>
                <td>{{ formatQty(area.totalStockKg) }}</td>
                <td>{{ formatInt(area.totalRolls) }}</td>
                <td>{{ formatSlot(area.totalSlots) }}</td>
              </tr>
            </tbody>
          </table>

          <table class="area-kpi-table" :aria-label="`${scopeName}流量`">
            <thead>
              <tr>
                <th class="area-kpi-table__rowhead" />
                <th>库存<small>(公斤)</small></th>
                <th>条数</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th class="area-kpi-table__rowhead" scope="row">流入</th>
                <td>{{ formatInt(area.inflowKg) }}</td>
                <td>{{ formatInt(flowRolls.inflowRolls) }}</td>
              </tr>
              <tr>
                <th class="area-kpi-table__rowhead" scope="row">流出</th>
                <td>{{ formatInt(area.outflowKg) }}</td>
                <td>{{ formatInt(flowRolls.outflowRolls) }}</td>
              </tr>
              <tr class="is-total">
                <th class="area-kpi-table__rowhead" scope="row">变动</th>
                <td :class="area.netKg > 0 ? 'sb-pos' : area.netKg < 0 ? 'sb-neg' : ''">
                  {{ formatSignedQty(area.netKg) }}
                </td>
                <td
                  :class="
                    flowRolls.deltaRolls > 0
                      ? 'sb-pos'
                      : flowRolls.deltaRolls < 0
                        ? 'sb-neg'
                        : ''
                  "
                >
                  {{ formatSignedInt(flowRolls.deltaRolls) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <section v-if="scope === 'subwarehouse'" class="sb-drawer-section">
      <div class="sb-drawer-section__head">
        <h4 class="sb-drawer-section__title">下属区域</h4>
        <span class="sb-drawer-section__sub">
          {{ formatInt(groupAreas.length) }} 个区域 · 点击区域行查看区域明细
        </span>
      </div>

      <div v-if="!groupAreas.length" class="sb-empty">
        <div class="sb-empty__title">该分仓暂无下属区域</div>
        <div>当前筛选条件下没有可展示的区域。</div>
      </div>

      <div v-else class="sb-table-wrap area-sub-wrap">
        <table class="sb-table area-sub-table" aria-label="分仓下属区域">
          <colgroup>
            <col style="width: 11%" />
            <col style="width: 13%" />
            <col style="width: 14%" />
            <col style="width: 14%" />
            <col style="width: 20%" />
            <col style="width: 14%" />
            <col style="width: 14%" />
          </colgroup>
          <thead>
            <tr>
              <th class="sb-center">区域</th>
              <th class="sb-num">容量</th>
              <th class="sb-num">在仓占坑</th>
              <th class="sb-num">在途占坑</th>
              <th class="sb-num">总占 / 剩余</th>
              <th class="sb-center">利用率</th>
              <th class="sb-center">状态</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="subArea in groupAreas"
              :key="subArea.areaKey || subArea.areaCode"
              class="is-clickable area-sub-row"
              tabindex="0"
              role="button"
              :aria-label="`查看区域 ${subArea.areaCode} 明细`"
              @click="emit('open-area', subArea.areaCode)"
              @keydown.enter.prevent="emit('open-area', subArea.areaCode)"
              @keydown.space.prevent="emit('open-area', subArea.areaCode)"
            >
              <td class="sb-center">
                <strong class="area-sub-code">{{ subArea.areaCode }}</strong>
              </td>
              <td class="sb-num">{{ formatInt(subArea.capacitySlots) }}</td>
              <td class="sb-num">{{ formatSlot(subArea.usedSlots) }}</td>
              <td class="sb-num">{{ formatSlot(subArea.needSlots) }}</td>
              <td class="sb-num">
                {{ formatSlot(subArea.totalSlots) }} /
                <span :class="{ 'sb-neg': subArea.remaining < 0 }">
                  {{ formatSlot(subArea.remaining) }}
                </span>
              </td>
              <td class="sb-center">
                <strong
                  class="area-sub-util"
                  :class="`area-sub-util--${statusClass(subArea.status)}`"
                >
                  {{ formatPercent(subArea.utilization) }}
                </strong>
              </td>
              <td class="sb-center">
                <span
                  class="area-summary__status"
                  :class="`area-summary__status--${statusClass(subArea.status)}`"
                >
                  {{ statusLabel(subArea.status) }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section v-if="scope !== 'subwarehouse'" class="sb-drawer-section">
      <div class="sb-drawer-section__head">
        <h4 class="sb-drawer-section__title">本区 SPU 清单</h4>
        <span class="sb-drawer-section__sub">
          {{ formatInt(spuRows.length) }} 个 SPU · 点行查看 SPU 明细（跨全部区域聚合）
        </span>
      </div>

      <div v-if="!spuRows.length" class="sb-empty">
        <div class="sb-empty__title">该区域暂无 SPU</div>
        <div>当前筛选条件下没有分到该区域的可见 SPU。</div>
      </div>

      <template v-else>
        <div class="sb-table-wrap area-drawer__table">
          <table class="sb-table area-spu-table">
            <colgroup>
              <col style="width: 29%" />
              <col style="width: 8%" />
              <col style="width: 12%" />
              <col style="width: 8%" />
              <col style="width: 12%" />
              <col style="width: 10%" />
              <col style="width: 10%" />
              <col style="width: 11%" />
            </colgroup>
            <thead>
              <tr>
                <th>品名 (SPU)</th>
                <th class="sb-center">分级</th>
                <th class="sb-num">在仓<small>(公斤)</small></th>
                <th class="sb-num">条数</th>
                <th class="sb-num">在途<small>(公斤)</small></th>
                <th class="sb-num">总占坑</th>
                <th class="sb-num">本期变动</th>
                <th class="sb-center">下钻</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in pageRows"
                :key="row.product"
                class="is-clickable"
                tabindex="0"
                role="button"
                :aria-label="`查看 ${row.product} SPU 明细`"
                @click="openSpu(row)"
                @keydown.enter.prevent="openSpu(row)"
                @keydown.space.prevent="openSpu(row)"
              >
                <td class="area-spu-name">
                  <strong class="area-drawer__product" :title="row.product">
                    {{ row.product }}
                  </strong>
                  <span
                    v-if="warningLabel(row) || row.negativeStock"
                    class="area-drawer__subline"
                  >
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
                  </span>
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
                      ? '存在条数异常的 SKU，占坑按 0 折算'
                      : '来自库存结存表的库存条数'
                  "
                >
                  {{ formatInt(row.inRolls) }}
                </td>
                <td class="sb-num">{{ formatQty(row.transitKg) }}</td>
                <td
                  class="sb-num"
                  :title="`在仓占坑 ${formatSlot(row.usedSlots)} + 在途占坑 ${formatSlot(row.needSlots)}`"
                >
                  {{
                    formatSlot(
                      (Number(row.usedSlots) || 0) + (Number(row.needSlots) || 0),
                    )
                  }}
                </td>
                <td
                  class="sb-num"
                  :class="row.netKg > 0 ? 'sb-pos' : row.netKg < 0 ? 'sb-neg' : ''"
                >
                  {{ formatSignedQty(row.netKg) }}
                </td>
                <td class="sb-center">
                  <span class="area-sku-go">查看 SPU →</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <SlotBoardPager
          v-model:page="page"
          :page-size="PAGE_SIZE"
          :total="spuRows.length"
          class="area-drawer__pager"
        />
      </template>
    </section>
  </div>
</template>

<style scoped>
.area-summary {
  display: grid;
  grid-template-columns: 196px minmax(0, 1fr);
  gap: 14px;
  align-items: stretch;
  padding: 12px 14px;
}

.area-summary__hero {
  display: flex;
  flex-direction: column;
  justify-content: center;
  min-width: 0;
  padding-right: 14px;
  border-right: 1px solid var(--sb-line-soft);
}

.area-summary__hero-top {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.area-summary__util {
  color: var(--sb-text);
  font-size: 30px;
  font-weight: 700;
  line-height: 1.05;
  letter-spacing: -0.6px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.area-summary__status {
  font-size: 12px;
  font-weight: 600;
}

.area-summary__status--ok {
  color: var(--sb-ok);
}

.area-summary__status--tight {
  color: var(--sb-warn);
}

.area-summary__status--over {
  color: var(--sb-over);
}

.area-summary__caption {
  margin-top: 4px;
  color: var(--sb-muted);
  font-size: 11px;
  line-height: 1.4;
}

.area-summary__bar {
  margin-top: 8px;
}

.area-summary__legend {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  margin-top: 6px;
  color: var(--sb-muted);
  font-size: 10.5px;
}

.area-summary__legend span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.area-dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
}

.area-dot--used {
  background: var(--sb-primary);
}

.area-dot--need {
  background: var(--sb-expected);
}

.area-summary__tables {
  display: grid;
  grid-template-columns: minmax(0, 1.12fr) minmax(0, 0.88fr);
  gap: 14px;
  align-items: center;
  min-width: 0;
}

.area-kpi-table {
  width: 100%;
  border-collapse: collapse;
  table-layout: auto;
}

.area-kpi-table th {
  padding: 0 0 4px;
  border-bottom: 1px solid var(--sb-line-soft);
  color: var(--sb-muted);
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.3;
  text-align: center;
  white-space: nowrap;
}

.area-kpi-table th small {
  margin-left: 1px;
  color: var(--sb-muted);
  font-size: 9.5px;
  font-weight: 400;
}

.area-kpi-table td,
.area-kpi-table tbody th {
  padding: 4px 0;
  border-bottom: 1px solid var(--sb-line-soft);
  color: var(--sb-text);
  font-size: 13px;
  font-weight: 700;
  line-height: 1.25;
  text-align: center;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.area-kpi-table tbody th {
  color: var(--sb-muted);
  font-size: 10.5px;
  font-weight: 500;
}

.area-kpi-table__rowhead {
  width: 38px;
}

.area-kpi-table tbody tr:last-child td,
.area-kpi-table tbody tr:last-child th {
  border-bottom: 0;
}

.area-kpi-table tr.is-total td,
.area-kpi-table tr.is-total th {
  padding-top: 5px;
  border-top: 1px solid var(--sb-line);
  color: var(--sb-primary-dark);
}

.area-kpi-table tr.is-total th {
  color: #2e4654;
  font-weight: 600;
}

.area-sub-tiles {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  align-content: center;
  min-width: 0;
}

.area-sub-tile {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--sb-line-light);
  border-radius: 4px;
  background: #f8fafb;
}

.area-sub-tile span {
  color: var(--sb-muted);
  font-size: 10.5px;
  line-height: 1.3;
}

.area-sub-tile strong {
  color: var(--sb-text);
  font-size: 16px;
  font-weight: 700;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.area-sub-tile small {
  margin-left: 2px;
  color: var(--sb-muted);
  font-size: 10px;
  font-weight: 500;
}

.area-sub-wrap {
  border-color: var(--sb-line-light);
}

.area-sub-table {
  min-width: 0;
  table-layout: fixed;
}

.area-sub-table th {
  height: 28px;
  font-size: 10.5px;
}

.area-sub-table td {
  height: 36px;
  font-size: 11.5px;
}

.area-sub-code {
  color: #314a58;
  font-size: 12.5px;
}

.area-sub-util {
  font-size: 11.5px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.area-sub-util--ok {
  color: var(--sb-ok);
}

.area-sub-util--tight {
  color: var(--sb-warn);
}

.area-sub-util--over {
  color: var(--sb-over);
}

.area-sku-go {
  color: var(--sb-primary-dark);
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}

.area-drawer__table {
  max-height: 430px;
  border-bottom-left-radius: 0;
  border-bottom-right-radius: 0;
}

.area-drawer__table .sb-table {
  min-width: 0;
  table-layout: fixed;
}

.area-drawer__table .sb-table th,
.area-drawer__table .sb-table td {
  padding: 0 5px;
  font-size: 11px;
}

.area-drawer__table .sb-table th {
  height: 29px;
  font-size: 10.5px;
}

.area-drawer__table .sb-table tbody td {
  height: 40px;
}

.area-drawer__table .sb-table tbody tr.is-clickable:hover td:first-child {
  box-shadow: inset 2px 0 0 var(--sb-primary);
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
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.area-drawer__subline {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  min-width: 0;
  margin-top: 2px;
  overflow: hidden;
}

.area-drawer__color {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  padding: 1px 4px;
  overflow: hidden;
  border-radius: 3px;
  background: #e9eef1;
  color: var(--sb-text-2);
  font-size: 9.5px;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.area-drawer__subline .sb-badge {
  flex: 0 0 auto;
}

@media (max-width: 640px) {
  .area-summary {
    grid-template-columns: 1fr;
  }

  .area-summary__hero {
    padding-right: 0;
    padding-bottom: 10px;
    border-right: 0;
    border-bottom: 1px solid var(--sb-line-soft);
  }

  .area-summary__tables {
    grid-template-columns: 1fr;
  }

  .area-sub-tiles {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
