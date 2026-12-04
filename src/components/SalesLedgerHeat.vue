<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

// 一年覆盖日历：13 行（月）× 31 列（日），格子里直接写日号。
// 它就是「缺口」的唯一操作面：
//   有数据 = 深绿（不可点）
//   已忽略 = 蓝（点一下恢复提醒）
//   缺     = 白 + 描边（点一下忽略这天）
//   窗口外 = 浅灰（今天及以后、以及窗口起点之前，不可点）
// 今天不另用颜色（绿/蓝/白/红在这张图里都已有确定含义），直接把日号换成「今」+ 石墨描边。
// 支持按住拖动整段切换（春节那种连续几十天不用点几十下）。
// 性能：365 个格子一次渲染，事件挂在容器上做委托，不逐格绑监听。

const props = defineProps({
  days: { type: Array, default: () => [] },
  disabled: { type: Boolean, default: false },
  // 系统日：窗口只到昨天，今天落在窗外，这一格把日号换成「今」
  today: { type: String, default: '' },
  // 参与计算的整月（'YYYY-MM'）：矩形虚线框只圈这些行，框内仍可能有只存档的日子
  activeMonths: { type: Array, default: () => [] },
  // 数据日：晚于它的天（排期已安排、明细还没有）在 tooltip 里单独说明
  dataDate: { type: String, default: '' },
})
const emit = defineEmits(['select'])

const TITLES = {
  data: ' · 有数据',
  ignored: ' · 已忽略，点击恢复',
  missing: ' · 缺，点击忽略',
}

function titleOf(day, state, active) {
  if (day === props.today) return `${day} · 今天（数据明天导入后才会出现在这里）`
  const base = `${day}${TITLES[state] ?? ' · 窗口外'}`
  if (props.dataDate && day > props.dataDate) return `${base} · 晚于数据日`
  return active ? base : `${base} · 仅存档，不参与计算`
}

const order = computed(() => new Map(props.days.map((item, index) => [item.day, index])))
const stateOf = computed(
  () => new Map(props.days.map((item) => [item.day, { state: item.state, active: item.active !== false }])),
)
const activeMonthSet = computed(() => new Set(props.activeMonths))

const rows = computed(() => {
  const byMonth = new Map()
  for (const item of props.days) {
    const month = item.day.slice(0, 7)
    if (!byMonth.has(month)) byMonth.set(month, new Map())
    byMonth.get(month).set(Number(item.day.slice(8, 10)), item)
  }
  const out = []
  for (const [month, states] of byMonth) {
    const [year, mon] = month.split('-').map(Number)
    const total = new Date(Date.UTC(year, mon, 0)).getUTCDate()
    const cells = []
    for (let date = 1; date <= 31; date += 1) {
      if (date > total) {
        cells.push({ key: `${month}#${date}`, blank: true })
        continue
      }
      const day = `${month}-${String(date).padStart(2, '0')}`
      const item = states.get(date)
      cells.push({
        key: day,
        day,
        date,
        // 今天用「今」代替日号：位置本身已经表达了是几号
        text: day === props.today ? '今' : String(date),
        state: item?.state ?? 'void',
        active: item?.active !== false,
      })
    }
    out.push({ month, cells })
  }
  // 矩形虚线框按「整月行」画：首行封顶、末行封底，左右竖线每行都画，天然闭合。
  const framed = out.map((row) => activeMonthSet.value.has(row.month))
  const first = framed.indexOf(true)
  const last = framed.lastIndexOf(true)
  out.forEach((row, index) => {
    row.frame = framed[index]
    row.frameStart = index === first
    row.frameEnd = index === last
  })
  return out
})

const drag = ref(null)
const preview = ref(null)

function toggleable(state) {
  return state === 'missing' || state === 'ignored'
}

function scopeOf(fromDay, toDay) {
  const a = order.value.get(fromDay)
  const b = order.value.get(toDay)
  if (a === undefined || b === undefined) return null
  const [from, to] = a <= b ? [a, b] : [b, a]
  return new Set(props.days.slice(from, to + 1).map((item) => item.day))
}

function onPointerDown(event) {
  if (props.disabled) return
  const cell = event.target.closest?.('[data-day]')
  if (!cell) return
  const day = cell.dataset.day
  const state = stateOf.value.get(day)?.state
  if (!toggleable(state)) return
  event.preventDefault()
  drag.value = { start: day, last: day, target: state === 'missing' ? 'ignored' : 'missing' }
  preview.value = new Set([day])
}

function onPointerOver(event) {
  if (!drag.value) return
  const cell = event.target.closest?.('[data-day]')
  if (!cell) return
  if (!toggleable(stateOf.value.get(cell.dataset.day)?.state)) return
  drag.value.last = cell.dataset.day
  preview.value = scopeOf(drag.value.start, drag.value.last)
}

function finishDrag() {
  if (!drag.value) return
  const { start, last, target } = drag.value
  const scope = scopeOf(start, last)
  drag.value = null
  preview.value = null
  if (!scope) return
  const days = []
  for (const day of scope) {
    const state = stateOf.value.get(day)?.state
    if (toggleable(state) && state !== target) days.push(day)
  }
  if (days.length) emit('select', { days, state: target })
}

onMounted(() => window.addEventListener('pointerup', finishDrag))
onBeforeUnmount(() => window.removeEventListener('pointerup', finishDrag))
</script>

<template>
  <div
    class="heat"
    :class="{ 'is-disabled': disabled }"
    @pointerdown="onPointerDown"
    @pointerover="onPointerOver"
    @pointerleave="finishDrag"
  >
    <template v-for="row in rows" :key="row.month">
      <span class="heat__month" :class="{ 'is-active': row.frame }">{{ row.month }}</span>
      <span
        class="heat__cells"
        :class="{
          'is-frame': row.frame,
          'is-frame-start': row.frameStart,
          'is-frame-end': row.frameEnd,
        }"
      >
        <i
          v-for="cell in row.cells"
          :key="cell.key"
          class="heat__cell"
          :class="{
            'is-picked': !cell.blank && preview && preview.has(cell.day),
            'is-today': !cell.blank && cell.day === today,
            'is-archived': !cell.blank && !cell.active,
          }"
          :data-state="cell.blank ? 'blank' : cell.state"
          :data-day="cell.blank ? null : cell.day"
          :title="cell.blank ? null : titleOf(cell.day, cell.state, cell.active)"
          >{{ cell.blank ? '' : cell.text }}</i
        >
      </span>
    </template>
  </div>
</template>

<style scoped>
.heat {
  display: grid;
  grid-template-columns: 52px minmax(0, 1fr);
  gap: 3px 8px;
  align-items: center;
  user-select: none;
  -webkit-user-select: none;
}

.heat__month {
  color: var(--industrial-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-align: right;
  white-space: nowrap;
}

/* 参与计算的月份：月份标签加重，配合右侧虚线框 */
.heat__month.is-active {
  color: #3f4e57;
  font-weight: 600;
}

.heat__cells {
  display: grid;
  grid-template-columns: repeat(31, minmax(0, 1fr));
  gap: 2px;
}

/* 矩形虚线框：圈住启用窗口涉及的整月行（框内仍允许有只存档的日子） */
.heat__cells.is-frame {
  border-right: 1px dashed #5a6b78;
  border-left: 1px dashed #5a6b78;
}

.heat__cells.is-frame-start {
  border-top: 1px dashed #5a6b78;
}

.heat__cells.is-frame-end {
  border-bottom: 1px dashed #5a6b78;
}

.heat__cell {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 23px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 2px;
  font-size: 10.5px;
  font-style: normal;
  font-variant-numeric: tabular-nums;
}

.heat__cell[data-state='blank'] {
  visibility: hidden;
}

/* 有数据：深绿，不响应点击 */
.heat__cell[data-state='data'] {
  background: #4d7d61;
  color: #eef3ef;
}

/* 已忽略：蓝，点一下恢复提醒 */
.heat__cell[data-state='ignored'] {
  background: #3f718d;
  color: #eaf1f6;
  cursor: pointer;
}

.heat__cell[data-state='ignored']:hover {
  background: #35617a;
}

/* 缺：白底，点一下忽略 */
.heat__cell[data-state='missing'] {
  border-color: #8195a0;
  background: #fff;
  color: #3f4e57;
  font-weight: 600;
  cursor: pointer;
}

.heat__cell[data-state='missing']:hover {
  border-color: var(--industrial-danger);
  color: var(--industrial-danger);
}

/* 未导入：整年白格，不可操作 */
.heat__cell[data-state='none'] {
  border-color: var(--industrial-grid-light);
  background: #fff;
  color: #c2cbd1;
}

/* 窗口外（今天及以后 / 窗口起点之前）：浅灰，不可点，也不计入缺口 */
.heat__cell[data-state='void'] {
  background: #f4f6f8;
  color: #b7c0c7;
}

/* 今天：不占彩色语义，日号换成「今」+ 石墨描边，一眼是「日历上的今天」而不是「有数据」 */
.heat__cell.is-today {
  background: #eef2f5;
  border-color: #5a6b78;
  color: #3f4e57;
  font-weight: 700;
  letter-spacing: 0;
}

.heat.is-disabled .heat__cell {
  cursor: default;
}

/* 只存档、不参与计算的天：颜色语义不变，整体压淡（不新增第五种颜色） */
.heat__cell.is-archived:not(.is-today) {
  opacity: 0.45;
}

.heat__cell.is-picked {
  outline: 2px solid var(--industrial-primary);
  outline-offset: -2px;
}
</style>
