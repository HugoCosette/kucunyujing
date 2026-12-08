<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

// 销售日历：月 × 日。日号写在列头，格子里只剩颜色（有数据 / 已忽略 / 缺 / 窗口外），
// 只有三个锚点日才在格内写字：今＝系统日、数＝数据日、业＝业务日（一格一个字，优先级 今 > 业 > 数）。
// 它就是「缺口」的唯一操作面：
//   有数据 = 深绿（不可点）
//   已忽略 = 蓝（点一下恢复提醒）
//   缺     = 白 + 描边（过去的天没有行就是缺，不分在不在最近一年；点一下忽略）
//   还没到 = 浅灰（今天及以后，不可点）
// hover 时整行整列同时高亮（十字定位），读数由父组件显示在卡片标题右侧；
// 支持按住拖动整段切换（春节那种连续几十天不用点几十下）。
// 性能：约 500 个格子一次渲染，事件挂在容器上做委托，hover 只在换格时更新。

const props = defineProps({
  days: { type: Array, default: () => [] },
  disabled: { type: Boolean, default: false },
  // 系统日：窗口只到昨天，今天落在窗外，这一格写「今」
  today: { type: String, default: '' },
  // 参与计算的整月（'YYYY-MM'）：矩形虚线框只圈这些行，框内仍可能有只存档的日子
  activeMonths: { type: Array, default: () => [] },
  // 数据日：晚于它的天（排期已安排、明细还没有）在 tooltip 里单独说明
  dataDate: { type: String, default: '' },
  // 业务日（= 数据日 + 1）：全系统算账用的那天，格内写「业」
  businessDay: { type: String, default: '' },
})
const emit = defineEmits(['select', 'hover'])

// 三个锚点日：只讲「它决定了什么」，不讲内部推导（排期下单日期的最大值之类）
const ROLE_INFO = {
  今: { name: '系统日（今天）', desc: '销售数据最多只能导到这一天' },
  数: { name: '数据日', desc: '当前面板显示的就是这一天的数据' },
  业: { name: '业务日', desc: '在途、下单都按这一天算' },
}

// 一格只写一个字（优先级 今 > 业 > 数），提示里把同一天的多个身份都列出来
function roleMarks(day) {
  const marks = []
  if (props.today && day === props.today) marks.push('今')
  if (props.businessDay && day === props.businessDay) marks.push('业')
  if (props.dataDate && day === props.dataDate) marks.push('数')
  return marks
}

function markOf(day) {
  return roleMarks(day)[0] ?? ''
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
        // 只有锚点日才有字（今 / 业 / 数），其余格子只靠颜色表达
        mark: markOf(day),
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
    row.year = row.month.slice(0, 4)
    row.monthLabel = row.month.slice(5)
    row.frame = framed[index]
    row.frameStart = index === first
    row.frameEnd = index === last
  })
  // 年份合并：同一年只在第一行写一次（rowspan），避免每行重复 2025 / 2026
  out.forEach((row, index) => {
    row.yearStart = index === 0 || out[index - 1].year !== row.year
    if (!row.yearStart) return
    let span = 1
    while (index + span < out.length && out[index + span].year === row.year) span += 1
    row.yearSpan = span
  })
  return out
})

const drag = ref(null)
const preview = ref(null)
// 十字定位：{ day, date, month, state, role, active, x, y }，只在换格时更新，避免每个 pointermove 都重渲染
const hover = ref(null)

// hover 提示的内容：日期 + 身份徽标 + 「这天是什么」+ 「你能做什么」
const tip = computed(() => {
  const one = hover.value
  if (!one) return null
  const day = one.day
  const marks = roleMarks(day)
  const roles = marks.map((mark) => ({ mark, ...ROLE_INFO[mark] })).filter((item) => item.name)
  const actions = []
  const notes = []
  // 「方法」是并列的两种处理方式，带序号；actions 是单条提示，不编号
  const methods = []
  let state = ''

  if (props.today && day > props.today) {
    state = '未来日'
    actions.push('不能导入未来的数据')
  } else if (day === props.today) {
    // 今天的含义由「今」这条身份说明讲清楚，不再重复状态
  } else if (one.state === 'data') {
    state = '这天已导入销售明细'
  } else if (one.state === 'ignored') {
    state = '这天已忽略，不计缺口'
    actions.push('点这一格恢复提醒')
  } else if (one.state === 'missing') {
    state = '这天的销售数据尚未导入'
    // 早于参与计算窗口的天：补导也收不进去（引擎只收启用窗口内的行），只留「忽略」这条正路。
    // 晚于数据日的天（排期已到、明细未到）仍是 active=false，但补导能收，不能误判成「早于窗口」。
    const beforeWindow = one.active === false && (!props.dataDate || day < props.dataDate)
    if (beforeWindow) notes.push('早于最近一年，不计缺口')
    else methods.push('左下角「补导销售表」可导入')
    methods.push('点击本格可忽略')
  } else if (one.state === 'none') {
    state = '还没导入过销售明细'
  } else {
    state = '这天还没到'
    notes.push('销售数据最多导到昨天，这天本来是空的')
  }

  return { day, roles, state, actions, methods, notes }
})

// 提示卡宽度随文字走，高度只能实测：上下翻面按上一次渲染的真实高度算，不然长文案会超出窗口底部
const tipEl = ref(null)
const tipSize = ref({ width: 240, height: 80 })
watch(tip, async () => {
  await nextTick()
  const el = tipEl.value
  if (el) tipSize.value = { width: el.offsetWidth, height: el.offsetHeight }
})

// 贴着鼠标显示；靠近右 / 下边缘时翻到另一侧
const tipStyle = computed(() => {
  const one = hover.value
  if (!one || !tip.value) return null
  const { width, height } = tipSize.value
  const left = Math.max(8, Math.min(one.x + 14, (window.innerWidth || 0) - width - 8))
  const top =
    one.y + 16 + height > (window.innerHeight || 0) ? one.y - height - 10 : one.y + 16
  return { left: `${left}px`, top: `${Math.max(8, top)}px` }
})

function clearHover() {
  if (!hover.value) return
  hover.value = null
  emit('hover', null)
}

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
  const cell = event.target.closest?.('[data-day]')
  if (!cell) {
    clearHover()
    return
  }
  const day = cell.dataset.day
  if (hover.value?.day !== day) {
    hover.value = {
      day,
      date: Number(day.slice(8, 10)),
      month: day.slice(0, 7),
      state: stateOf.value.get(day)?.state ?? 'void',
      role: markOf(day),
      active: stateOf.value.get(day)?.active !== false,
      x: event.clientX,
      y: event.clientY,
    }
    emit('hover', hover.value)
  }
  if (!drag.value) return
  if (!toggleable(stateOf.value.get(day)?.state)) return
  drag.value.last = day
  preview.value = scopeOf(drag.value.start, drag.value.last)
}

function onPointerLeave() {
  clearHover()
  finishDrag()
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
  <div class="heat-wrap">
    <!-- 用真表格：列宽由 table-layout: fixed + colgroup 定死，缩放 / 换字体时列头与格子都对齐 -->
    <table
      class="heat"
      :class="{ 'is-disabled': disabled }"
      @pointerdown="onPointerDown"
      @pointerover="onPointerOver"
      @pointerleave="onPointerLeave"
    >
    <colgroup>
      <col class="heat__year-col" />
      <col class="heat__month-col" />
      <col v-for="n in 31" :key="n" />
    </colgroup>
    <thead>
      <tr>
        <th class="heat__year heat__year--head" scope="col"></th>
        <th class="heat__month heat__month--head" scope="col"></th>
        <th
          v-for="n in 31"
          :key="n"
          scope="col"
          class="heat__col"
          :class="{ 'is-hover': hover && hover.date === n }"
        >
          {{ n }}
        </th>
      </tr>
    </thead>
    <tbody>
      <tr
        v-for="row in rows"
        :key="row.month"
        :class="{
          'is-frame': row.frame,
          'is-frame-start': row.frameStart,
          'is-frame-end': row.frameEnd,
        }"
      >
        <th
          v-if="row.yearStart"
          scope="rowgroup"
          class="heat__year"
          :rowspan="row.yearSpan"
          :class="{ 'is-hover': hover && hover.month.slice(0, 4) === row.year }"
        >
          {{ row.year }}
        </th>
        <th
          scope="row"
          class="heat__month"
          :class="{ 'is-active': row.frame, 'is-hover': hover && hover.month === row.month }"
        >
          {{ row.monthLabel }}
        </th>
        <td v-for="cell in row.cells" :key="cell.key" class="heat__slot">
          <i
            class="heat__cell"
            :class="{
              'is-picked': !cell.blank && preview && preview.has(cell.day),
              'is-today': !cell.blank && cell.day === today,
              'is-marker': !cell.blank && !!cell.mark,
              'is-archived': !cell.blank && !cell.active,
              'is-row-hover': !cell.blank && hover && hover.month === row.month,
              'is-col-hover': !cell.blank && hover && hover.date === cell.date,
            }"
            :data-state="cell.blank ? 'blank' : cell.state"
            :data-day="cell.blank ? null : cell.day"
            >{{ cell.blank ? '' : cell.mark }}</i
          >
        </td>
      </tr>
    </tbody>
    </table>

    <!-- hover 提示：日期 + 身份徽标 + 「这天是什么」+ 「你能做什么」；拖选时隐藏 -->
    <div v-if="tip && !drag" ref="tipEl" class="heat__tip" :style="tipStyle">
      <div class="heat__tip-head">
        <span class="heat__tip-day">{{ tip.day }}</span>
        <span v-for="role in tip.roles" :key="role.mark" class="heat__tip-badge">
          {{ role.mark }}
        </span>
      </div>
      <div v-for="role in tip.roles" :key="role.mark" class="heat__tip-role">
        <b>{{ role.name }}</b>
        <span>{{ role.desc }}</span>
      </div>
      <div v-if="tip.state" class="heat__tip-state">
        <i class="heat__tip-dot" :data-state="hover.state"></i>
        <span>{{ tip.state }}</span>
      </div>
      <div v-for="note in tip.notes" :key="note" class="heat__tip-note">{{ note }}</div>
      <div v-if="tip.methods.length" class="heat__tip-methods">
        <span class="heat__tip-label">方法</span>
        <div v-for="(method, index) in tip.methods" :key="method" class="heat__tip-method">
          <span class="heat__tip-index">{{ index + 1 }}</span>
          <span>{{ method }}</span>
        </div>
      </div>
      <div v-for="action in tip.actions" :key="action" class="heat__tip-action">{{ action }}</div>
    </div>
  </div>
</template>

<style scoped>
.heat-wrap {
  min-width: 0;
}

/* —— hover 提示：宽度随文字收放，最长 300px —— */
.heat__tip {
  position: fixed;
  z-index: 60;
  box-sizing: border-box;
  width: max-content;
  max-width: min(300px, 70vw);
  padding: 7px 9px 8px;
  border: 1px solid var(--industrial-grid);
  border-radius: 4px;
  background: #fff;
  box-shadow: 0 6px 18px rgba(31, 45, 55, 0.16);
  color: var(--industrial-text);
  font-size: 11px;
  line-height: 1.55;
  pointer-events: none;
}

.heat__tip-head {
  display: flex;
  align-items: center;
  gap: 5px;
}

.heat__tip-day {
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.heat__tip-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 3px;
  background: #3f4e57;
  color: #fff;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
}

.heat__tip-role {
  color: var(--industrial-muted);
}

.heat__tip-head + .heat__tip-role {
  margin-top: 4px;
  padding-top: 4px;
  border-top: 1px solid var(--industrial-grid-light);
}

.heat__tip-role + .heat__tip-role {
  margin-top: 2px;
}

.heat__tip-role b {
  margin-right: 4px;
  color: var(--industrial-text);
  font-weight: 600;
}

.heat__tip-state {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 4px;
  color: var(--industrial-text);
}

.heat__tip-dot {
  flex: 0 0 auto;
  width: 10px;
  height: 10px;
  border: 1px solid transparent;
  border-radius: 2px;
}

.heat__tip-dot[data-state='data'] {
  background: #4d7d61;
}

.heat__tip-dot[data-state='ignored'] {
  background: #3f718d;
}

.heat__tip-dot[data-state='missing'] {
  border-color: #8195a0;
  background: #fff;
}

.heat__tip-dot[data-state='void'] {
  border-color: #dfe6ea;
  background: #f4f6f8;
}

.heat__tip-dot[data-state='none'] {
  border-color: var(--industrial-grid-light);
  background: #fff;
}

.heat__tip-action {
  margin-top: 3px;
  color: var(--industrial-text);
}

.heat__tip-action::before {
  content: '→ ';
  color: var(--industrial-muted);
}

.heat__tip-note {
  margin-top: 2px;
  color: var(--industrial-muted);
}

.heat__tip-methods {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 5px;
}

.heat__tip-label {
  color: var(--industrial-muted);
}

.heat__tip-method {
  display: flex;
  align-items: baseline;
  gap: 5px;
  color: var(--industrial-text);
}

/* 序号做成小方块，和正文的字重区分开，读起来像两条并列选项 */
.heat__tip-index {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 13px;
  height: 13px;
  border-radius: 2px;
  background: var(--industrial-grid-light);
  color: var(--industrial-muted);
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1;
  transform: translateY(1px);
}

.heat {
  width: 100%;
  border-collapse: separate;
  border-spacing: 1px;
  table-layout: fixed;
  font-variant-numeric: tabular-nums;
  user-select: none;
  -webkit-user-select: none;
}

/* 年份列 + 月份列定死，其余 31 列等分 —— 列头与格子共用同一套列宽，缩放也不会错位 */
.heat__year-col {
  width: 34px;
}

.heat__month-col {
  width: 24px;
}

/* 年份只在每年第一行写一次（rowspan），顶对齐在第一行，读起来像小标题 */
.heat__year {
  padding: 1px 4px 0 0;
  color: #3f4e57;
  font-size: 10.5px;
  font-weight: 600;
  text-align: right;
  vertical-align: top;
  white-space: nowrap;
}

.heat__year.is-hover {
  color: var(--industrial-primary);
}

.heat__month {
  padding: 0 6px 0 0;
  color: var(--industrial-muted);
  font-size: 11px;
  font-weight: 400;
  text-align: right;
  white-space: nowrap;
}

/* 参与计算的月份：月份标签加重，配合右侧虚线框 */
.heat__month.is-active {
  color: #3f4e57;
  font-weight: 600;
}

/* hover 的月份：标签加重，与整行高亮一起读成「哪一行」 */
.heat__month.is-hover {
  color: var(--industrial-text);
  font-weight: 600;
}

/* 列头：日号；日历区滚动时吸顶 */
.heat__col {
  position: sticky;
  top: 0;
  z-index: 2;
  height: 13px;
  padding: 0;
  background: var(--industrial-surface);
  color: var(--industrial-muted);
  font-size: 9.5px;
  font-weight: 400;
  text-align: center;
}

.heat__col.is-hover {
  color: var(--industrial-text);
  font-weight: 700;
}

.heat__month--head,
.heat__year--head {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--industrial-surface);
}

/* 矩形虚线框：圈住启用窗口涉及的整月行（框内仍允许有只存档的日子）。
   每个槽位预留 1px 透明边框，着色时不挤动布局 */
.heat tr.is-frame > td:first-of-type {
  border-left: 1px dashed #5a6b78;
}

.heat tr.is-frame > td:last-of-type {
  border-right: 1px dashed #5a6b78;
}

.heat tr.is-frame-start > td {
  border-top: 1px dashed #5a6b78;
}

.heat tr.is-frame-end > td {
  border-bottom: 1px dashed #5a6b78;
}

/* 槽位只负责定位与框线；真正的色块是里面的 i，宽度跟列走、高度按宽度收成方块（封顶 20px） */
.heat__slot {
  padding: 0;
  border: 1px solid transparent;
  vertical-align: middle;
}

.heat__cell {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  aspect-ratio: 1 / 1;
  max-height: 20px;
  border: 1px solid transparent;
  border-radius: 2px;
  font-size: 10px;
  font-style: normal;
  font-variant-numeric: tabular-nums;
}

/* 十字定位：整行整列压深（叠 16% 黑），压深而不是提亮 ——
   提亮会和「只存档」的淡绿撞在一起，看着像被禁用 */
.heat__cell.is-row-hover,
.heat__cell.is-col-hover {
  box-shadow: inset 0 0 0 999px rgba(0, 0, 0, 0.22);
}

/* 行列交叉的那一格单独描边，等于「鼠标现在在这一格」 */
.heat__cell.is-row-hover.is-col-hover {
  outline: 1px solid #5a6b78;
  outline-offset: -1px;
}

/* 锚点日（今 / 数 / 业）：格内唯一的文字 */
.heat__cell.is-marker {
  font-size: 10px;
  font-weight: 700;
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

/* 还没到（今天及以后）：浅灰填充 + 浅描边，不可点。
   过去的天哪怕早于最近一年，也走「缺」的白框 —— 口径不进颜色，否则真缺的一天会被看成「这天不存在」 */
.heat__cell[data-state='void'] {
  border-color: #dfe6ea;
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

/* 只存档、不参与计算的天：颜色语义不变，整体压淡（不新增第五种颜色）；
   只压有颜色的格子 —— 白格 / 灰格本来就没有信息量，再叠透明度只会连框一起压没；
   带锚点字的格子改用同色系浅底，否则「业」这类字会被一起压到看不清 */
.heat__cell.is-archived[data-state='data']:not(.is-marker),
.heat__cell.is-archived[data-state='ignored']:not(.is-marker) {
  opacity: 0.45;
}

.heat__cell.is-archived.is-marker[data-state='data'] {
  background: #afc5b8;
  color: #3f4e57;
}

.heat__cell.is-archived.is-marker[data-state='ignored'] {
  background: #9fb6c3;
  color: #2f5468;
}

.heat__cell.is-archived.is-marker[data-state='missing'] {
  border-color: #c9d3da;
  background: #f7f9fa;
  color: #3f4e57;
}

.heat__cell.is-picked {
  outline: 2px solid var(--industrial-primary);
  outline-offset: -2px;
}
</style>
