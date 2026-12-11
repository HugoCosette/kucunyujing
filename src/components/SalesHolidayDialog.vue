<script setup>
import { computed, ref, watch } from 'vue'
import { ElDialog, ElMessage } from 'element-plus'
import {
  DEFAULT_HOLIDAY_RANGES,
  readHolidayRanges,
  refreshSalesCoverage,
  writeHolidayRanges,
} from '@/data/salesCoverage'

// 节假日（自动忽略）：连续停产期间没有出库是正常的，不必逐天点蓝。
// 只压提醒，不改任何数字；某天只要湖里有数据，就优先算「有数据」。
const props = defineProps({
  modelValue: { type: Boolean, default: false },
})
const emit = defineEmits(['update:modelValue'])

const visible = computed({
  get: () => props.modelValue,
  set: (value) => emit('update:modelValue', value),
})

const ranges = ref([])
const loading = ref(false)
const draft = ref({ from: '', to: '', label: '' })

async function load() {
  loading.value = true
  try {
    ranges.value = await readHolidayRanges()
  } finally {
    loading.value = false
  }
}

watch(
  () => props.modelValue,
  (value) => {
    if (value) void load()
  },
  { immediate: true },
)

async function save(next) {
  try {
    ranges.value = await writeHolidayRanges(next)
    await refreshSalesCoverage()
    ElMessage.success('已保存，日历里的空白天按新清单重新着色')
  } catch (error) {
    ElMessage.error(`保存失败：${error?.message || error}`)
  }
}

async function addRange() {
  const from = String(draft.value.from ?? '').slice(0, 10)
  const to = String(draft.value.to ?? '').slice(0, 10) || from
  if (!from || !to) {
    ElMessage.warning('请选择起止日期')
    return
  }
  await save([...ranges.value, { from, to, label: draft.value.label.trim() || '节假日' }])
  draft.value = { from: '', to: '', label: '' }
}

async function removeRange(range) {
  await save(ranges.value.filter((item) => !(item.from === range.from && item.to === range.to)))
}

async function resetDefault() {
  await save(DEFAULT_HOLIDAY_RANGES)
}
</script>

<template>
  <ElDialog v-model="visible" title="节假日（自动忽略）" width="520px" append-to-body>
    <p class="holiday-note">
      连续停产（春节等）这些天没有出库是正常的：按「已忽略」着色，只压提醒，<b>不改任何数字</b>。
      某天只要湖里有数据，就优先按「有数据」算。
    </p>

    <div class="holiday-list">
      <p v-if="!ranges.length" class="holiday-empty">还没有配置。没配置时用默认的春节段。</p>
      <div v-for="range in ranges" :key="`${range.from}-${range.to}`" class="holiday-row">
        <span class="holiday-row__label">{{ range.label }}</span>
        <span class="holiday-row__range">{{ range.from }} ~ {{ range.to }}</span>
        <button type="button" class="btn btn--text btn--sm" @click="removeRange(range)">删除</button>
      </div>
    </div>

    <form class="holiday-form" @submit.prevent="addRange">
      <input v-model="draft.from" class="input holiday-date" type="date" aria-label="开始日期" />
      <span class="holiday-form__dash">至</span>
      <input v-model="draft.to" class="input holiday-date" type="date" aria-label="结束日期" />
      <input v-model="draft.label" class="input holiday-form__label" placeholder="说明，例如 春节停产" />
      <button type="submit" class="btn btn--sm btn--primary" :disabled="loading">添加</button>
    </form>

    <template #footer>
      <div class="holiday-footer">
        <button type="button" class="btn btn--text btn--sm" @click="resetDefault">恢复默认（春节）</button>
        <span class="holiday-footer__spacer" />
        <button type="button" class="btn btn--sm" @click="visible = false">完成</button>
      </div>
    </template>
  </ElDialog>
</template>

<style scoped>
.holiday-note {
  margin: 0 0 10px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--industrial-muted);
}

.holiday-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 12px;
}

.holiday-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
  font-size: 13px;
}

.holiday-row__label {
  font-weight: 600;
}

.holiday-row__range {
  flex: 1;
  color: var(--industrial-muted);
  font-variant-numeric: tabular-nums;
}

.holiday-empty {
  margin: 0;
  padding: 10px;
  border: 1px dashed var(--industrial-grid);
  border-radius: 3px;
  color: var(--industrial-muted);
  font-size: 12.5px;
}

.holiday-form {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-top: 10px;
  border-top: 1px solid var(--industrial-grid-light);
}

.holiday-date {
  width: 140px;
}

.holiday-form__dash {
  color: var(--industrial-muted);
  font-size: 12.5px;
}

.holiday-form__label {
  flex: 1;
  min-width: 130px;
}

.holiday-footer {
  display: flex;
  align-items: center;
  gap: 8px;
}

.holiday-footer__spacer {
  flex: 1;
}
</style>
