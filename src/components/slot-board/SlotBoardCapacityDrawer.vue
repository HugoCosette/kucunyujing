<script setup>
import { computed } from 'vue'
import { statusFor } from '@/slotBoard/engine'
import {
  formatInt,
  formatPercent,
  formatSlot,
  statusClass,
  statusLabel,
} from '@/slotBoard/format'

const props = defineProps({
  areas: { type: Array, default: () => [] },
  scopeText: { type: String, default: '' },
})

const emit = defineEmits(['open-area'])

const totals = computed(() => {
  let capacitySlots = 0
  let stockKg = 0
  let inRolls = 0
  let usedSlots = 0
  let transitKg = 0
  let trRolls = 0
  let needSlots = 0
  for (const area of props.areas) {
    capacitySlots += Number(area.capacitySlots) || 0
    stockKg += Number(area.stockKg) || 0
    inRolls += Number(area.inRolls) || 0
    usedSlots += Number(area.usedSlots) || 0
    transitKg += Number(area.transitKg) || 0
    trRolls += Number(area.trRolls) || 0
    needSlots += Number(area.needSlots) || 0
  }
  const totalSlots = usedSlots + needSlots
  return {
    areaCount: props.areas.length,
    capacitySlots,
    stockKg,
    inRolls,
    usedSlots,
    transitKg,
    trRolls,
    needSlots,
    totalSlots,
    remaining: capacitySlots - totalSlots,
    utilization: capacitySlots > 0 ? totalSlots / capacitySlots : 0,
  }
})

const totalStatus = computed(() => statusFor(totals.value.utilization))

function openArea(areaCode) {
  emit('open-area', areaCode)
}
</script>

<template>
  <div class="capacity-drawer">
    <div v-if="!areas.length" class="sb-empty">
      <div class="sb-empty__title">暂无区域规划</div>
      <div>当前库存仓还没有可用的区域容量配置。</div>
    </div>

    <template v-else>
      <div class="capacity-drawer__head">
        <span class="sb-card-sub">{{ scopeText }}</span>
        <span class="sb-pill" :class="`sb-pill--${statusClass(totalStatus)}`">
          总体{{ statusLabel(totalStatus) }}
        </span>
      </div>

      <div class="sb-metric-grid sb-metric-grid--four capacity-drawer__metrics">
        <div class="sb-metric">
          <div class="sb-metric__label">总容量</div>
          <div class="sb-metric__value">
            {{ formatInt(totals.capacitySlots) }}<small>坑位</small>
          </div>
          <div class="sb-metric__sub">{{ totals.areaCount }} 个区域</div>
        </div>
        <div class="sb-metric">
          <div class="sb-metric__label">在仓已占</div>
          <div class="sb-metric__value">
            {{ formatSlot(totals.usedSlots) }}<small>坑</small>
          </div>
          <div class="sb-metric__sub">{{ formatInt(totals.inRolls) }} 条 · {{ formatInt(totals.stockKg) }} 公斤</div>
        </div>
        <div class="sb-metric">
          <div class="sb-metric__label">在途预计</div>
          <div class="sb-metric__value">
            {{ formatSlot(totals.needSlots) }}<small>坑</small>
          </div>
          <div class="sb-metric__sub">{{ formatInt(totals.trRolls) }} 条 · {{ formatInt(totals.transitKg) }} 公斤</div>
        </div>
        <div class="sb-metric">
          <div class="sb-metric__label">总占 / 利用率</div>
          <div class="sb-metric__value" :class="{ 'sb-neg': totals.remaining < 0 }">
            {{ formatSlot(totals.totalSlots) }}<small>坑</small>
          </div>
          <div class="sb-metric__sub">
            利用率 {{ formatPercent(totals.utilization) }} ·
            {{ totals.remaining >= 0 ? `剩余 ${formatSlot(totals.remaining)}` : `超出 ${formatSlot(Math.abs(totals.remaining))}` }}
          </div>
        </div>
      </div>

      <div class="sb-bar capacity-drawer__bar" :class="`sb-bar--${statusClass(totalStatus)}`">
        <span
          class="sb-bar__used"
          :style="{
            width: `${Math.min(100, (totals.usedSlots / Math.max(1, totals.capacitySlots)) * 100)}%`,
          }"
        />
        <span
          class="sb-bar__need"
          :style="{
            width: `${Math.min(
              Math.max(
                0,
                100 - (totals.usedSlots / Math.max(1, totals.capacitySlots)) * 100,
              ),
              (totals.needSlots / Math.max(1, totals.capacitySlots)) * 100,
            )}%`,
          }"
        />
      </div>

      <div class="sb-table-wrap capacity-drawer__table">
        <table class="sb-table">
          <thead>
            <tr>
              <th>分仓 / 楼层</th>
              <th>区域</th>
              <th class="sb-num">容量<small>坑位</small></th>
              <th class="sb-num">在仓已占</th>
              <th class="sb-num">在途预计</th>
              <th class="sb-num">总占</th>
              <th class="sb-num">剩余</th>
              <th class="sb-num">利用率</th>
              <th class="sb-center">状态</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="area in areas"
              :key="area.areaKey || area.areaCode"
              class="is-clickable"
              tabindex="0"
              role="button"
              :aria-label="`查看 ${area.areaCode} 区域明细`"
              @click="openArea(area.areaCode)"
              @keydown.enter.prevent="openArea(area.areaCode)"
              @keydown.space.prevent="openArea(area.areaCode)"
            >
              <td>{{ area.floorName || area.subWarehouseName || '—' }}</td>
              <td>
                <strong>{{ area.areaCode }}</strong>
                <span v-if="area.aliases?.length" class="sb-muted capacity-drawer__alias">
                  别名 {{ area.aliases.join('、') }}
                </span>
              </td>
              <td class="sb-num">{{ formatInt(area.capacitySlots) }}</td>
              <td class="sb-num">{{ formatSlot(area.usedSlots) }}</td>
              <td class="sb-num">{{ formatSlot(area.needSlots) }}</td>
              <td class="sb-num"><strong>{{ formatSlot(area.totalSlots) }}</strong></td>
              <td class="sb-num" :class="{ 'sb-neg': area.remaining < 0 }">
                {{ formatSlot(area.remaining) }}
              </td>
              <td class="sb-num" :class="`capacity-drawer__util--${statusClass(area.status)}`">
                {{ formatPercent(area.utilization) }}
              </td>
              <td class="sb-center">
                <span class="sb-pill" :class="`sb-pill--${statusClass(area.status)}`">
                  {{ statusLabel(area.status) }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <p class="capacity-drawer__note">
        点击区域查看 SKU 占用；容量为模拟配置。
      </p>
    </template>
  </div>
</template>

<style scoped>
.capacity-drawer__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
}

.capacity-drawer__metrics {
  margin-bottom: 10px;
}

.capacity-drawer__bar {
  margin-bottom: 12px;
}

.capacity-drawer__table {
  max-height: calc(100vh - 390px);
  min-height: 180px;
}

.capacity-drawer__table .sb-table th,
.capacity-drawer__table .sb-table td {
  padding: 0 6px;
  font-size: 11px;
}

.capacity-drawer__table .sb-table th {
  height: 29px;
  font-size: 10.5px;
}

.capacity-drawer__alias {
  margin-left: 5px;
  font-size: 11px;
}

.capacity-drawer__util--tight {
  color: var(--sb-warn);
  font-weight: 700;
}

.capacity-drawer__util--over {
  color: var(--sb-over);
  font-weight: 700;
}

.capacity-drawer__note {
  margin: 10px 0 0;
  color: var(--sb-muted);
  font-size: 10.5px;
  line-height: 1.6;
}

@media (max-width: 640px) {
  .capacity-drawer__metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
