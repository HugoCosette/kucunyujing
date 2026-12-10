<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import { ElDialog, ElMessage } from 'element-plus'
import { refreshSalesCoverage, salesCoverage } from '@/data/salesCoverage'
import {
  importMissingSalesLedgerDays,
  loadSeedMeta,
  restoreSalesLedgerSeed,
} from '@/data/salesLedgerSeed'
import { debugMode, setDebugMode } from '@/data/debugMode'
import { addDaysToDateKey, localDateKey } from '@/utils/dayRange'
import {
  clearSalesLedger,
  monthOfDay,
  removeSalesLedgerMonth,
} from '@/data/salesLedger'
import { rebuildLedgerFromSources } from '@/data/seedLedger'

// 存储管理：月分片表 + 删单月 + 清空 + 补入更早历史 + 调试模式。
// 低频运维动作都收在这里，主页面不占版面。
// 破坏性动作就地两段确认：第一次点变成「确认…」，再点才执行。

const props = defineProps({
  modelValue: { type: Boolean, default: false },
})
const emit = defineEmits(['update:modelValue', 'cleared'])

const coverage = salesCoverage
const busy = ref(false)
const confirming = ref('')
const seed = ref(null)

onMounted(async () => {
  seed.value = await loadSeedMeta()
})

const seedSummary = computed(() => {
  const one = seed.value
  if (!one) return ''
  return `内置历史 ${one.from} ~ ${one.to} · ${Number(one.rowCount).toLocaleString('zh-CN')} 行 / ${one.months} 个月 · 含 ${one.ignoreDays} 天忽略`
})

const rows = computed(() => {
  const ignoredByMonth = new Map()
  for (const day of coverage.value.ignoreDays) {
    const month = monthOfDay(day)
    ignoredByMonth.set(month, (ignoredByMonth.get(month) ?? 0) + 1)
  }
  return coverage.value.entries.map((entry) => ({
    ...entry,
    dayCount: entry.days?.length ?? 0,
    ignoredCount: ignoredByMonth.get(entry.month) ?? 0,
  }))
})

const totals = computed(() =>
  rows.value.reduce(
    (sum, row) => ({
      rows: sum.rows + (row.rowCount ?? 0),
      days: sum.days + (row.dayCount ?? 0),
      bytes: sum.bytes + (row.bytes ?? 0),
    }),
    { rows: 0, days: 0, bytes: 0 },
  ),
)

function formatBytes(size) {
  const value = Number(size)
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let index = 0
  let rest = value
  while (rest >= 1024 && index < units.length - 1) {
    rest /= 1024
    index += 1
  }
  return `${rest >= 10 || index === 0 ? Math.round(rest) : rest.toFixed(1)} ${units[index]}`
}

function formatTime(iso) {
  const text = String(iso ?? '')
  return text ? text.slice(0, 16).replace('T', ' ') : '—'
}

async function run(action, message) {
  busy.value = true
  try {
    await action()
    await refreshSalesCoverage()
    if (message) ElMessage.success(message)
  } catch (error) {
    console.warn('明细湖操作失败', error)
    ElMessage.error('操作失败：本机数据可能被其它标签页占用，刷新后再试')
  } finally {
    busy.value = false
  }
}

function requestRemoveMonth(month) {
  if (confirming.value === `month:${month}`) {
    confirming.value = ''
    void run(() => removeSalesLedgerMonth(month), `已删除 ${month} 的分片`)
    return
  }
  confirming.value = `month:${month}`
}

function requestClear() {
  if (confirming.value === 'clear') {
    confirming.value = ''
    void run(async () => {
      // 只清真实分片（云端同步清），种子层一行不动。
      await clearSalesLedger()
      // 立刻用种子把湖重建出来：重算要有原料可回放，湖空着重算会直接拒绝。
      await rebuildLedgerFromSources([])
      emit('update:modelValue', false)
      // 让上层按内置明细重算一次，列表也回到种子状态（只清湖不重算，列表还是旧的）。
      emit('cleared')
    }, '已清空销售明细湖，正在按内置明细重算')
    return
  }
  confirming.value = 'clear'
}

function requestRestore() {
  if (confirming.value === 'restore') {
    confirming.value = ''
    void run(async () => {
      const result = await restoreSalesLedgerSeed()
      if (!result?.seeded) throw new Error(result?.error?.message || '恢复失败')
    }, '已恢复内置明细（含春节 14 天忽略）')
    return
  }
  confirming.value = 'restore'
}

// 补入更早的历史：只写湖里没有的天，已有天不动（老库从 13 个月扩到 16 个月用）
function requestFillEarlier() {
  if (confirming.value === 'fill') {
    confirming.value = ''
    void run(async () => {
      const result = await importMissingSalesLedgerDays()
      if (!result?.seeded) throw new Error(result?.error?.message || '补入失败')
      if (!result.addedRows) {
        ElMessage.info('没有需要补入的历史（湖里已有这些天）')
        return
      }
      ElMessage.success(
        `已补入 ${result.months} 个月 / ${Number(result.addedRows).toLocaleString('zh-CN')} 行（已有的天未改动）`,
      )
    }, '')
    return
  }
  confirming.value = 'fill'
}

// 调试模式：打开就是放行「数据日回退」，关掉时如果数据日还落后要把怎么恢复说清楚
function requestToggleDebug() {
  if (confirming.value === 'debug') {
    confirming.value = ''
    if (debugMode.value) {
      setDebugMode(false)
      const current = String(coverage.value.dataDate ?? '')
      const systemDay = localDateKey()
      if (current && current < addDaysToDateKey(systemDay, -1)) {
        const days = Math.round(
          (new Date(addDaysToDateKey(systemDay, -1)) - new Date(current)) / 86400000,
        )
        ElMessage.warning({
          message:
            `当前数据日 ${current}，比本机日期落后 ${days} 天：导入今天的表可恢复正常；或在「配置板块 → 数据与同步」切回上一份快照`,
          duration: 6000,
        })
      }
      ElMessage.success('调试模式已关闭')
    } else {
      setDebugMode(true)
      ElMessage.success('调试模式已开启：现在允许导入比现有数据日更早的表')
    }
    return
  }
  confirming.value = 'debug'
}

watch(
  () => props.modelValue,
  (visible) => {
    if (!visible) confirming.value = ''
  },
)
</script>

<template>
  <ElDialog
    :model-value="modelValue"
    class="ui-dialog ledger-storage-dialog"
    title="存储管理"
    width="800px"
    :close-on-click-modal="false"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="storage-note">
      {{ rows.length }} 个月 · {{ totals.rows.toLocaleString('zh-CN') }} 行 ·
      {{ formatBytes(totals.bytes) }}；删单月只影响之后的回放，页面数字要等下次重算才变
    </p>
    <p v-if="seedSummary" class="storage-note storage-note--seed">{{ seedSummary }}</p>
    <div class="storage-scroll">
      <table class="score-table">
        <colgroup>
          <col style="width: 88px" />
          <col style="width: 96px" />
          <col style="width: 64px" />
          <col />
          <col style="width: 76px" />
          <col style="width: 80px" />
          <col style="width: 128px" />
          <col style="width: 92px" />
        </colgroup>
        <thead>
          <tr>
            <th>月份</th>
            <th class="is-num">行数</th>
            <th class="is-num">天数</th>
            <th>区间</th>
            <th class="is-num">已忽略</th>
            <th class="is-num">体积</th>
            <th>写入时间</th>
            <th class="is-actions"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.month">
            <td class="score-table__mono">{{ row.month }}</td>
            <td class="is-num">{{ row.rowCount.toLocaleString('zh-CN') }}</td>
            <td class="is-num">{{ row.dayCount }}</td>
            <td class="score-table__mono">{{ row.minDay }} ~ {{ row.maxDay }}</td>
            <td class="is-num" :class="{ 'score-table__dim': !row.ignoredCount }">
              {{ row.ignoredCount || '—' }}
            </td>
            <td class="is-num">{{ formatBytes(row.bytes) }}</td>
            <td class="score-table__dim">{{ formatTime(row.updatedAt) }}</td>
            <td class="is-actions">
              <button
                type="button"
                class="btn btn--text btn--sm ledger-confirm"
                :class="{ 'is-confirming': confirming === `month:${row.month}` }"
                :disabled="busy"
                @click="requestRemoveMonth(row.month)"
              >
                {{ confirming === `month:${row.month}` ? '确认删除' : '删除' }}
              </button>
            </td>
          </tr>
          <tr v-if="!rows.length">
            <td colspan="8" class="storage-empty">还没有分片</td>
          </tr>
        </tbody>
        <tfoot v-if="rows.length">
          <tr>
            <td>合计</td>
            <td class="is-num">{{ totals.rows.toLocaleString('zh-CN') }}</td>
            <td class="is-num">{{ totals.days }}</td>
            <td class="score-table__dim">—</td>
            <td class="is-num">—</td>
            <td class="is-num">{{ formatBytes(totals.bytes) }}</td>
            <td colspan="2"></td>
          </tr>
        </tfoot>
      </table>
    </div>
    <section class="storage-debug" :class="{ 'is-on': debugMode }">
      <div class="storage-debug__main">
        <strong>调试模式（危险）</strong>
        <p v-if="debugMode">已开启 · 数据日可回退</p>
        <p v-else>
          允许导入比现有数据日更早的数据（数据湖与业务日会一起回退）。仅用于测试重放，正常业务请保持关闭。
        </p>
      </div>
      <button
        type="button"
        class="btn btn--sm"
        :class="{ 'is-confirming': confirming === 'debug' }"
        :disabled="busy"
        @click="requestToggleDebug"
      >
        {{
          confirming === 'debug'
            ? debugMode
              ? '确认关闭调试模式'
              : '确认开启调试模式'
            : debugMode
              ? '关闭调试模式'
              : '开启调试模式'
        }}
      </button>
    </section>
    <template #footer>
      <div class="storage-footer">
        <button
          type="button"
          class="btn btn--sm btn--danger"
          :class="{ 'is-confirming': confirming === 'clear' }"
          :disabled="busy || coverage.empty"
          @click="requestClear"
        >
          {{ confirming === 'clear' ? '确认清空（影响所有人）' : '清空明细湖（回到内置）' }}
        </button>
        <span class="storage-footer__hint">只清导入的明细（云端同步清），内置历史不动；清完按内置历史重算列表</span>
        <button
          type="button"
          class="btn btn--sm"
          :class="{ 'is-confirming': confirming === 'fill' }"
          :disabled="busy || !seed"
          title="只把内置历史里有、湖里没有的天写进去；已有天一行都不动（老库从 13 个月扩到 16 个月用）"
          @click="requestFillEarlier"
        >
          {{ confirming === 'fill' ? '确认补入更早的历史' : '补入更早的历史' }}
        </button>
        <button
          type="button"
          class="btn btn--sm"
          :class="{ 'is-confirming': confirming === 'restore' }"
          :disabled="busy || !seed"
          title="丢掉导入过的明细，湖回到内置历史（所有人都会回到 2025-09 ~ 2026-12-02）"
          @click="requestRestore"
        >
          {{ confirming === 'restore' ? '确认恢复内置明细' : '恢复内置明细' }}
        </button>
        <button type="button" class="btn btn--sm" @click="emit('update:modelValue', false)">关闭</button>
      </div>
    </template>
  </ElDialog>
</template>

<style scoped>
.storage-note {
  margin: 0 0 8px;
  color: var(--industrial-muted);
  font-size: 11.5px;
  line-height: 1.6;
  font-variant-numeric: tabular-nums;
}

.storage-scroll {
  max-height: 46vh;
  overflow: auto;
  border: 1px solid var(--industrial-grid);
  border-radius: 3px;
}

.storage-scroll .score-table {
  width: 100%;
}

.storage-scroll .score-table th,
.storage-scroll .score-table td {
  white-space: nowrap;
}

.storage-empty {
  padding: 18px 10px;
  color: var(--industrial-muted);
  font-size: 12px;
  text-align: center;
}

.storage-footer {
  display: flex;
  align-items: center;
  gap: 10px;
}

.storage-footer__hint {
  flex: 1 1 auto;
  color: var(--industrial-muted);
  font-size: 11.5px;
  text-align: left;
}

.ledger-confirm.is-confirming {
  border-color: var(--industrial-danger);
  color: var(--industrial-danger);
}

/* 调试模式（危险）：关闭态是普通提示条，开启后整段变黄底，提醒人别忘关 */
.storage-debug {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 10px;
  padding: 8px 10px;
  border: 1px solid var(--industrial-grid-light);
  border-left: 3px solid var(--industrial-grid);
  border-radius: 3px;
  background: var(--industrial-surface);
}

.storage-debug.is-on {
  border-color: #e3d3ad;
  border-left-color: #b8860b;
  background: #fdf9f0;
}

.storage-debug__main {
  flex: 1 1 auto;
  min-width: 0;
}

.storage-debug__main strong {
  display: block;
  font-size: 12px;
  font-weight: 600;
}

.storage-debug__main p {
  margin: 3px 0 0;
  color: var(--industrial-muted);
  font-size: 11.5px;
  line-height: 1.5;
}

.storage-debug.is-on .storage-debug__main p {
  color: #8a6a24;
  font-weight: 600;
}
</style>
