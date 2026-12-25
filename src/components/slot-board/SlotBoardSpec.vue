<script setup>
import { computed, ref } from 'vue'
import { formatDateRange, formatInt, formatPercent, formatRuleValue } from '@/slotBoard/format'

const props = defineProps({
  meta: { type: Object, default: null },
  capabilities: { type: Object, default: () => ({}) },
  areaPlan: { type: Array, default: () => [] },
  totalCapacity: { type: Number, default: 0 },
  rollsPerSlot: { type: Number, default: 5 },
  rollKgRules: { type: Array, default: () => [] },
  gradeTiers: { type: Array, default: () => [] },
})

const SECTIONS = [
  { id: 'spec-source', title: '1. 数据来源与日期' },
  { id: 'spec-sim', title: '2. 现有与模拟' },
  { id: 'spec-formula', title: '3. 仓容与条数公式' },
  { id: 'spec-flow', title: '4. 流量与日期区间' },
  { id: 'spec-stock', title: '5. 分级 / 预警 / 评分' },
  { id: 'spec-batch', title: '6. 回货记录' },
  { id: 'spec-scope', title: '7. 筛选范围' },
  { id: 'spec-capacity', title: '8. 区域容量表' },
  { id: 'spec-after', title: '9. 正式接入后的变化' },
]

const contentRef = ref(null)
const activeSection = ref(SECTIONS[0].id)

const thresholds = computed(() => ({
  warn: Number(props.meta?.thresholds?.warn) || 0.9,
  over: Number(props.meta?.thresholds?.over) || 1,
}))

const thresholdText = computed(
  () =>
    `紧张 ≥ ${formatPercent(thresholds.value.warn, 0)} · 超仓 > ${formatPercent(
      thresholds.value.over,
      0,
    )}`,
)

const rangeText = computed(() =>
  props.meta
    ? `${props.meta.rangeStart || '—'} 至 ${props.meta.rangeEnd || '—'}`
    : '—',
)

const simulation = computed(() => props.meta?.simulation ?? {})
const stockRollsReal = computed(() =>
  ['imported', 'reference', 'mixed'].includes(props.capabilities?.stockRolls),
)
const stockRollsSourceText = computed(() => {
  if (props.capabilities?.stockRolls === 'imported') return '库存结存表（工作区）'
  if (props.capabilities?.stockRolls === 'reference') return '库存结存表（12-09）'
  if (props.capabilities?.stockRolls === 'mixed') return '实际条数 + 部分估算'
  return '模拟估算'
})
const outboundFlowReal = computed(() => props.capabilities?.outboundFlows === 'ledger')
const inboundFlowReal = computed(() => props.capabilities?.inboundFlows === 'return-ledger')
const returnRecordsReal = computed(
  () => props.capabilities?.returnRecords === 'return-ledger',
)

const ruleSummary = computed(() => {
  if (!props.rollKgRules.length) return '未配置每条公斤数规则'
  return props.rollKgRules.map(formatRuleValue).join('；')
})

const gradeSummary = computed(() =>
  props.gradeTiers.length
    ? props.gradeTiers.map((tier) => tier.label).join(' / ')
    : '按现有系统配置',
)

const subWarehouseTotals = computed(() => {
  const groups = new Map()
  for (const area of props.areaPlan) {
    const key = area.subWarehouseId || area.subWarehouseName || '其他'
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        name: area.subWarehouseName || '其他分仓',
        cap: 0,
        areaCount: 0,
      })
    }
    const group = groups.get(key)
    group.cap += Number(area.capacitySlots) || 0
    group.areaCount += 1
  }
  return [...groups.values()]
})

function scrollToSection(id) {
  const container = contentRef.value
  if (!container) return
  const target = container.querySelector(`#${id}`)
  if (!target) return
  const top = target.offsetTop - container.offsetTop - 8
  activeSection.value = id
  container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
}

function handleScroll() {
  const container = contentRef.value
  if (!container) return
  const marker = container.scrollTop + container.offsetTop + 24
  let current = SECTIONS[0].id
  for (const section of SECTIONS) {
    const target = container.querySelector(`#${section.id}`)
    if (target && target.offsetTop <= marker) current = section.id
  }
  activeSection.value = current
}
</script>

<template>
  <div class="spec-layout">
    <nav class="spec-nav" aria-label="口径说明目录">
      <button
        v-for="section in SECTIONS"
        :key="section.id"
        type="button"
        class="spec-nav__item"
        :class="{ 'is-active': activeSection === section.id }"
        @click="scrollToSection(section.id)"
      >
        {{ section.title }}
      </button>
    </nav>

    <div ref="contentRef" class="spec-content" @scroll.passive="handleScroll">
      <section id="spec-source" class="spec-section">
        <h4>1. 数据来源与日期</h4>
        <div class="spec-facts">
          <div><span>库存数据日</span><strong>{{ meta?.dataDate || '—' }}</strong></div>
          <div><span>现有系统源数据日</span><strong>{{ meta?.sourceDataDate || '未导入' }}</strong></div>
          <div><span>业务日</span><strong>{{ meta?.businessDate || '—' }}</strong></div>
          <div><span>可见 SKU</span><strong>{{ formatInt(meta?.visibleRowCount) }} 行</strong></div>
          <div><span>跳过行</span><strong>{{ formatInt(meta?.skippedRows) }} 行</strong></div>
          <div><span>源库存为负</span><strong>{{ formatInt(meta?.negativeStockRows) }} 行</strong></div>
        </div>
        <p>
          本页基于现有工作区里的产品、库存、生产排期、销售表、订单和备货配置生成，截止到
          <b>{{ meta?.dataDate || '—' }}</b>，与现有系统的库存快照日对齐。
          库存公斤、在途、分级、预警、建议需安排和评分来自现有系统；库存条数优先取库存结存表，
          出库优先取销售明细湖，流入优先取回货表。没有对应真实数据时继续使用预览模拟值。
        </p>
        <p class="spec-callout">
          广州仓区域容量为临时配置，SKU 所属区域、货架和坑位折算用于页面预览；
          {{ inboundFlowReal ? '流入来自回货表' : '流入仍为模拟' }}，
          {{
            returnRecordsReal
              ? '回货记录来自回货表（历史流水，不代表当前在库批次）'
              : '批次仍为模拟'
          }}；
          这些结果不写回现有库存快照、在途、订单、配置或操作历史。
        </p>
      </section>

      <section id="spec-sim" class="spec-section">
        <h4>2. 哪些来自现有系统，哪些是模拟</h4>
        <table class="spec-table">
          <thead>
            <tr>
              <th>数据项</th>
              <th>当前来源</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>SKU、品名、颜色、树形分类、单位系数</td>
              <td><span class="sb-badge sb-badge--real">现有系统</span></td>
              <td>取当前工作区可见 SKU；沿用主面板屏蔽清单；手工新增 SKU 同样参与。</td>
            </tr>
            <tr>
              <td>在仓库存（公斤）</td>
              <td><span class="sb-badge sb-badge--real">现有系统</span></td>
              <td>按现有库存与公斤系数换算，负库存行按 0 参与坑位估算并标记异常。</td>
            </tr>
            <tr>
              <td>在途库存（公斤）</td>
              <td><span class="sb-badge sb-badge--real">现有系统</span></td>
              <td>沿用现有「生产中 + 今日已下单」口径。</td>
            </tr>
            <tr>
              <td>SPU 分级、预警状态、建议需安排、评分</td>
              <td><span class="sb-badge sb-badge--real">现有系统</span></td>
              <td>沿用当前备货方案、销售表和业务日；页面不另写一套分级 / 评分。</td>
            </tr>
            <tr>
              <td>广州仓 1 / 2 / 3 号仓、11 个区域与容量</td>
              <td><span class="sb-badge sb-badge--sim">临时配置</span></td>
              <td>容量合计 {{ formatInt(totalCapacity) }} 坑位，由启用的区域自动相加。</td>
            </tr>
            <tr>
              <td>SKU 所属区域</td>
              <td><span class="sb-badge sb-badge--sim">模拟</span></td>
              <td>每个 SKU 固定分配 1 个区域；按容量加权 + skuId 稳定散列，刷新不变。</td>
            </tr>
            <tr>
              <td>在仓库存条数</td>
              <td>
                <span
                  class="sb-badge"
                  :class="stockRollsReal ? 'sb-badge--real' : 'sb-badge--sim'"
                >
                  {{ stockRollsReal ? '库存结存表' : '模拟' }}
                </span>
              </td>
              <td>{{ stockRollsSourceText }}。负条数按 0 折算并标记异常；当前按模拟估算 {{ rollsPerSlot }} 条 / 坑折算。</td>
            </tr>
            <tr>
              <td>在途条数、在仓占坑 / 在途占坑</td>
              <td><span class="sb-badge sb-badge--sim">模拟</span></td>
              <td>{{ ruleSummary }}；在途条数按每条公斤数估算，再按模拟估算 {{ rollsPerSlot }} 条 / 坑折算。</td>
            </tr>
            <tr>
              <td>流入流水</td>
              <td>
                <span
                  class="sb-badge"
                  :class="inboundFlowReal ? 'sb-badge--real' : 'sb-badge--sim'"
                >
                  {{ inboundFlowReal ? '回货表' : '模拟' }}
                </span>
              </td>
              <td v-if="inboundFlowReal">
                取回货表的 回货日期 + 品名 / 天鸿颜色 + 实际胚布用量，按 SKU 和日期汇总；未匹配到 SKU 的行不计入。
              </td>
              <td v-else>
                当前没有真实入库数据，覆盖 {{ rangeText }} 的流入继续按确定性规则模拟。
              </td>
            </tr>
            <tr>
              <td>流出流水</td>
              <td>
                <span
                  class="sb-badge"
                  :class="outboundFlowReal ? 'sb-badge--real' : 'sb-badge--sim'"
                >
                  {{ outboundFlowReal ? '销售明细湖' : '模拟' }}
                </span>
              </td>
              <td>
                {{
                  outboundFlowReal
                    ? '取销售明细湖的逐日出库，销售单、销售出库、加工出库都计入，退货不计。'
                    : '当前工作区的销售明细湖未覆盖所选截止日，出库暂用模拟值。'
                }}
              </td>
            </tr>
            <tr v-if="returnRecordsReal">
              <td>回货记录（生产卡号、缸号、染厂、供应商、跟单人、回货日期、下单日期、时长、货期程度、实际胚布用量、备注）</td>
              <td><span class="sb-badge sb-badge--real">回货表</span></td>
              <td>按 品名 + 天鸿颜色 匹配 SKU；是历史回货流水，不代表当前在库批次；没有状态、货架 / 仓位、盘盈号、卷号。</td>
            </tr>
            <tr v-else>
              <td>批号、状态、货架 / 仓位、首次入库时间、盘盈号、卷号</td>
              <td><span class="sb-badge sb-badge--sim">模拟</span></td>
              <td>首版开启批次扩展（<code>batchDetail = {{ Boolean(capabilities?.batchDetail) }}</code>），批号以 SIM- 开头。</td>
            </tr>
            <tr>
              <td>福建仓、杭州仓</td>
              <td><span class="sb-badge">暂无数据</span></td>
              <td>当前只有广州仓配置了区域容量；福建仓 / 杭州仓在库存仓下拉里保留选项但置灰（标「暂无数据」），不可选。</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section id="spec-formula" class="spec-section">
        <h4>3. 仓容与条数公式</h4>
        <ul class="spec-list">
          <li><b>每条公斤数：</b>{{ ruleSummary }}；用于在途条数、流入条数与坑位折算，以及缺少实际条数时的估算。</li>
          <li>
            <b>每坑位条数：</b>当前按总条数自动模拟估算为 {{ rollsPerSlot }} 条 / 坑，用于把总览利用率控制在可读区间。
          </li>
          <li>
            <b>自动估算规则：</b>
            <code>max(1, ceil((在仓条数 + 在途条数) ÷ (全仓容量 × 95%)))</code>；
            这是临时估算，不是现场每坑容量结论。
          </li>
          <li v-if="stockRollsReal">
            <b>在仓条数：</b>取库存结存表的“条数”；负条数按 0 参与折算并标记异常，0 条但有数量时不自动估算。
          </li>
          <li v-else>
            <b>在仓条数：</b>库存公斤大于 0 时按
            <code>max(1, floor(库存公斤 ÷ 每条公斤数))</code> 估算，否则为 0。
          </li>
          <li><b>在途条数：</b>在途公斤大于 0 时按同一规则估算。</li>
          <li><b>折合坑位：</b>在仓占坑 = 在仓条数 ÷ 每坑位条数；在途占坑 = 在途条数 ÷ 每坑位条数；行级允许小数，页面展示统一四舍五入取整，汇总与阈值判断仍按原值计算。</li>
          <li><b>区域总占：</b>区域内所有 SKU 的在仓占坑 + 在途占坑；剩余 = 区域容量 − 总占。</li>
          <li>
            <b>利用率与状态：</b>选“总览”时是已占 ÷ 全仓容量；选某个分级时是该分级占全仓容量。
            库存仓大框头合并容量水位，按同一范围同时显示利用率和剩余率（剩余率 = 剩余坑位 ÷ 容量；选中分级时范围标签为「分级 · 占全仓容量」），超仓显示负值；文字全部归到左侧两行、进度条单独放右侧，框内按分仓横向排列仓库卡。
            分仓卡头显示利用率、剩余率与状态，卡内是该分仓的区域表（区域、状态、利用率、剩余率、在仓占坑、在途占坑、剩余、容量，列间带竖向列线，区域编号放大加粗突出，卡内文字加大）；每个区域行始终按该分级在本区域已占 / 剩余 ÷ 本区域容量计算，按 正常 / 紧张 / 超仓 显示状态并铺整行底色；{{ thresholdText }}。
          </li>
        </ul>
        <p class="spec-callout">
          坑位按条数折算成小数并在区域层汇总，不在每个 SKU 上分别向上取整；现场提供每坑条数或 kg/坑 换算规则后，替换当前的自动模拟估算。
        </p>
      </section>

      <section id="spec-flow" class="spec-section">
        <h4>4. 流量与日期区间</h4>
        <ul class="spec-list">
          <li><b>可查询区间：</b>{{ rangeText }}（默认全区间）。</li>
          <li v-if="inboundFlowReal">
            <b>流入：</b>取回货表的回货日期与实际胚布用量，按品名 / 天鸿颜色匹配 SKU 后按日汇总；覆盖 {{ rangeText }}，未匹配到 SKU 的行不计入。
          </li>
          <li v-else>
            <b>流入：</b>当前没有真实入库数据；约 {{ simulation.activeSkuPercent ?? 35 }}% 的在库 / 在途 SKU 参与模拟，每个 SKU 生成 {{ simulation.inboundCountMin ?? 2 }}～{{ simulation.inboundCountMax ?? 4 }} 条模拟入库。
          </li>
          <li>
            <b>流出：</b>
            {{
              outboundFlowReal
                ? '取销售明细湖的逐日实际出库（销售单、销售出库、加工出库），按品名、颜色和日期汇总。'
                : '当前工作区的销售明细湖未覆盖所选截止日，继续使用模拟出库。'
            }}
          </li>
          <li><b>净变动：</b>{{ inboundFlowReal ? '回货表流入' : '模拟流入' }} − {{ outboundFlowReal ? '实际流出' : '模拟流出' }}，表示区间内流量差，不替代库存快照期末余额。</li>
        </ul>
        <p class="spec-callout">
          切换流量区间只改变流入、流出和净变动；库存快照、条数、在仓占坑 / 在途占坑、区域容量、SPU 分级、预警和评分都不随区间变化。
        </p>
      </section>

      <section id="spec-stock" class="spec-section">
        <h4>5. 分级筛选、预警与评分</h4>
        <ul class="spec-list">
          <li><b>分级筛选：</b>筛选条用单选下拉展示现有 SPU 分级（{{ gradeSummary }}），按整个品名的月均条数合计判定；各颜色的备货模式在品名明细弹窗的颜色 SKU 明细里单独展示。</li>
          <li><b>备货明细：</b>下方备货明细按当前 SPU 分级、库存仓展示；主表按品名（SPU）聚合全部颜色为一行，颜色只在点行后的品名明细弹窗出现；可按「仅缺货预警」筛选（任一颜色预警灯为紧急补货 / 常规补货，即 <code>urgencyTone = red / yellow</code>）；上方仓容和区域列表仍按当前分级的全部颜色 SKU 统计。</li>
          <li><b>建议需安排：</b>沿用现有补到正常库存差额的口径，不按演示原型另算 <code>plan − (库存 + 在途)</code>。</li>
          <li><b>评分：</b>沿用现有健康度评分与按量模式的 2 项判定；专属品、订单货、不参与模式按现有显示规则保留。</li>
        </ul>
      </section>

      <section id="spec-batch" class="spec-section">
        <h4>6. 回货记录 / 批次</h4>
        <ul v-if="returnRecordsReal" class="spec-list">
          <li>取自回货表：生产卡号、缸号、染厂、供应商、跟单人、下单 / 回货日期、时长、货期程度、实际胚布用量、备注。</li>
          <li>按 品名 + 天鸿颜色 匹配 SKU；同一 SKU 可有多条回货记录，按回货日期倒序展示。</li>
          <li>回货记录是历史流水，不代表当前在库批次；没有当前在库数量、状态、货架 / 仓位、卷号、盘盈号。</li>
          <li>回货记录不参与库存、在仓占坑或区域余量计算，也不会从库存或已占坑中扣减。</li>
        </ul>
        <ul v-else class="spec-list">
          <li>仅为在仓库存大于 0 的 SKU 生成批次，每个 SKU 生成 1～4 个批次（随在仓条数收窄）。</li>
          <li>批次数量合计等于该 SKU 在仓库存公斤；批次条数合计等于在仓条数（无实际条数时为估算）。</li>
          <li>状态包含「在库 / 锁定 / 残次」，用于预览状态展示；模拟批号以 <code>SIM-</code> 开头。</li>
          <li>货架 / 仓位、首次入库时间、盘盈号、卷号、规格 / 包装和行备注均为确定性模拟字段，不参与主看板坑位重复相加。</li>
          <li>批次状态只用于展示，不会从库存或已占坑中扣减。</li>
        </ul>
      </section>

      <section id="spec-scope" class="spec-section">
        <h4>7. 筛选范围</h4>
        <ul class="spec-list">
          <li><b>分级下拉、库存仓、流量区间</b>作用于整个库位总览：KPI、区域表和当前 SPU 分级范围内的备货明细同步重算。</li>
          <li><b>分级下拉：</b>每个选项显示当前库存仓范围内该分级的 SPU 数与占比（<code>N 个 SPU · X%</code>）。</li>
          <li><b>搜索、库位筛选、预警筛选</b>只过滤下方备货明细，不改变上方 KPI 和区域表；搜索匹配品名或任一颜色并按 SPU 去重联想（最多 8 条），点击开品名明细；库位筛选按区域（命中该区的颜色参与对应 SPU 汇总），预警筛选可切「全部预警 / 仅缺货预警」。</li>
          <li><b>备货明细列：</b>默认「完整」13 列（品名 / 分级 / 库位 / 在仓 / 在仓条数 / 在仓占坑 / 在途 / 在途条数 / 在途占坑 / 区域余量 / 流入 / 流出 / 变动），可切「精简」11 列（隐藏占坑列），不改筛选与合计口径；同品名多颜色聚合为一行，跨多个区域时库位列显示「N 个区」，区域余量按涉及区域去重合计。</li>
          <li><b>四层下钻：</b>分仓 → 区域 → SPU（品名，聚合全部颜色）→ SKU（品名 + 颜色）。分仓抽屉只展示分仓概览和下属区域表（点区域行进入区域抽屉）；区域抽屉只展示区域概览和本区 SPU 清单（按品名聚合本区颜色，不展示品类分布或 SKU 行；点行进入 SPU，跨全部区域聚合）；SPU 弹窗展示库存总览、库存变动、颜色 SKU 明细、库位分布、备货建议；SKU 弹窗展示 SKU 概览、所属区域整体情况、本期流量、当前货位分配、历史回货记录 / 模拟批次和口径说明。</li>
          <li><b>下钻入口：</b>点主表备货明细、区域抽屉的本区 SPU 行或库存结存行打开<b>品名明细弹窗（SPU）</b>；分仓抽屉不直接打开 SPU，先点下属区域；SPU 弹窗内点任一颜色打开<b>SKU 颜色明细弹窗</b>，可「返回品名明细」。</li>
          <li><b>空间状态只在分仓 / 区域：</b>利用率 = 总占坑 ÷ 容量，正常 / 紧张 / 超仓只描述分仓或区域整体；SPU 不生成自己的仓容状态，也不按全仓容量显示剩余坑位；SKU 的「所属区域整体情况」只是区域参考，不是本 SKU 的状态。</li>
          <li><b>SPU / SKU 弹窗内容：</b>指标区统一用与主看板一致的表格样式（列头带小号单位、大号左对齐数值、列间竖线、主色合计行），并横向排成卡片（SPU 两份表卡：库存总览 + 库存变动；SKU 三份表卡：SKU 概览 + 所属区域整体情况 + 本期流量；宽屏一行、窄屏自动折两列 / 单列，SKU 三卡并排时弹窗加宽）：SPU 库存总览 3 行在仓 / 在途 / 合计 × 库存 / 条数 / 占坑 / 缺口（缺口率写在说明），库存变动 3 行流入 / 流出 / 变动 × 库存 / 条数 / 坑位；SKU 概览 3 行在仓 / 在途 / 合计 × 库存 / 条数 / 占坑 / 本期变动，所属区域整体情况 1 行（行名 = 区域编号）× 状态 / 利用率 / 剩余率 / 总占 / 剩余 / 容量，表下补「在仓占坑 + 在途占坑 = 总占」，本期流量 3 行流入 / 流出 / 变动 × 库存 / 条数 / 坑位；当前货位分配、历史回货记录（无回货数据时为模拟批次）另起表格；回货记录是历史流水，不代表当前在库批次，也不扣减库存；货架 / 仓位暂无真实来源时标「预览模拟」。</li>
          <li><b>库存总览 / 库存变动：</b>两张卡都是表格，表头字号放大且列名与单位同字号，表头单位只写一次；行名与数值统一左对齐并保持大号；列宽按数字内容自适应、列间带竖向列线；库存总览为在仓 / 在途 / 合计三行 × 库存 / 条数 / 占坑 / 剩余坑位四列，库存变动为流入 / 流出 / 变动三行 × 库存 / 条数 / 坑位三列，变动 = 流入 − 流出；利用率与剩余率统一放在下方库存仓大框头。</li>
          <li><b>库存结存</b>是第二个视图，有自己的库存仓、品名、颜色、显示方式与搜索条件，切换视图互不影响。</li>
          <li><b>库位余量</b>在备货明细中按当前全仓区域口径重复展示；合计行按涉及区域去重汇总，表底同时给出当前筛选结果中带缺货预警的 SPU 数。</li>
        </ul>
      </section>

      <section id="spec-capacity" class="spec-section">
        <h4>8. 区域容量表</h4>
        <p>
          当前启用 {{ areaPlan.length }} 个区域，总容量
          <b>{{ formatInt(totalCapacity) }}</b> 坑位。下面的容量来自广州仓临时配置，后续替换为正式库位规划即可，页面不另外写死总数。
        </p>
        <p class="spec-subtotals">
          <span v-for="group in subWarehouseTotals" :key="group.key">
            {{ group.name }}：<b>{{ formatInt(group.cap) }}</b>（{{ group.areaCount }} 区）
          </span>
        </p>
        <table class="spec-table spec-table--compact">
          <thead>
            <tr>
              <th>分仓</th>
              <th>区域编码</th>
              <th class="sb-num">容量坑位</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="area in areaPlan" :key="area.areaKey || area.areaCode">
              <td>{{ area.subWarehouseName }}</td>
              <td><strong>{{ area.areaCode }}</strong></td>
              <td class="sb-num">{{ formatInt(area.capacitySlots) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <td colspan="2">合计（{{ areaPlan.length }} 个区域）</td>
              <td class="sb-num">{{ formatInt(totalCapacity) }}</td>
            </tr>
          </tfoot>
        </table>
      </section>

      <section id="spec-after" class="spec-section">
        <h4>9. 正式接入后的变化</h4>
        <p>
          当前库存条数、出库和流入已优先读取真实数据（回货表接入后流入来自回货表），
          回货记录也优先取回货表；没有对应数据时才退回模拟。
          后续接入正式库位规划、在库批次和每日库存快照后，再替换区域容量、区域分配和坑位折算；
          现有系统的库存公斤、在途、SPU 分级、预警、建议需安排和评分口径保持不变。
        </p>
        <p class="spec-callout">
          当前没有每日库存快照，日期区间只反映流入、流出和净变动；如果要查看历史某天的库存结存和库位占用，需要再接入按日库存快照。
        </p>
      </section>
    </div>
  </div>
</template>

<style scoped>
.spec-layout {
  display: grid;
  grid-template-columns: 190px minmax(0, 1fr);
  width: 100%;
  height: 100%;
  min-height: 0;
  flex: 1 1 auto;
  overflow: hidden;
}

.spec-nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 12px 9px;
  overflow: auto;
  border-right: 1px solid #cbd5da;
  background: #f5f8f9;
}

.spec-nav__item {
  display: flex;
  align-items: center;
  width: 100%;
  min-height: 32px;
  padding: 6px 9px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--sb-text-2);
  font-size: 11.5px;
  line-height: 1.4;
  text-align: left;
  cursor: pointer;
}

.spec-nav__item:hover {
  background: #e8f0f3;
  color: var(--sb-primary-dark);
}

.spec-nav__item.is-active {
  background: var(--sb-primary);
  color: #fff;
  font-weight: 600;
}

.spec-content {
  position: relative;
  height: 100%;
  min-height: 0;
  padding: 16px 19px 26px;
  overflow: auto;
  overscroll-behavior: contain;
  background: #fff;
  scrollbar-width: thin;
  scrollbar-color: #b6c2c9 #eef2f4;
}

.spec-content::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

.spec-content::-webkit-scrollbar-thumb {
  border: 2px solid #eef2f4;
  border-radius: 999px;
  background: #b6c2c9;
}

.spec-section {
  padding-bottom: 18px;
  margin-bottom: 18px;
  border-bottom: 1px solid #dfe6ea;
  scroll-margin-top: 12px;
}

.spec-section:last-child {
  padding-bottom: 0;
  margin-bottom: 0;
  border-bottom: 0;
}

.spec-section h4 {
  margin: 0 0 9px;
  color: #2f4755;
  font-size: 14px;
  font-weight: 600;
}

.spec-section p {
  margin: 6px 0;
  color: var(--sb-text-2);
  font-size: 12px;
  line-height: 1.75;
}

.spec-section code {
  padding: 1px 4px;
  border: 1px solid #d5dde2;
  border-radius: 3px;
  background: #f3f6f7;
  color: var(--sb-primary-dark);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.5px;
}

.spec-facts {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.spec-facts > div {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border: 1px solid #cad4d9;
  border-radius: 5px;
  background: #f7f9fa;
}

.spec-facts span {
  color: var(--sb-muted);
  font-size: 10.5px;
}

.spec-facts strong {
  color: #2e424f;
  font-size: 12.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.spec-list {
  margin: 6px 0 0;
  padding-left: 18px;
  color: var(--sb-text-2);
  font-size: 12px;
  line-height: 1.8;
}

.spec-list li + li {
  margin-top: 2px;
}

.spec-list b {
  color: #314957;
}

.spec-callout {
  padding: 9px 11px;
  border: 1px solid #cad8df;
  border-left: 3px solid var(--sb-primary);
  border-radius: 4px;
  background: #f4f8fa;
  color: var(--sb-text-2) !important;
}

.spec-table {
  width: 100%;
  border-collapse: collapse;
  border: 1px solid #cfd8dd;
  font-size: 11.5px;
}

.spec-table th {
  padding: 6px 8px;
  border: 1px solid #cfd8dd;
  background: #e8eff2;
  color: #3a515f;
  font-weight: 600;
  text-align: left;
  white-space: nowrap;
}

.spec-table td {
  padding: 6px 8px;
  border: 1px solid #cfd8dd;
  color: var(--sb-text-2);
  line-height: 1.6;
  vertical-align: top;
}

.spec-table tbody tr:nth-child(even) td {
  background: #f8fafb;
}

.spec-table td:first-child {
  color: #2f3b43;
}

.spec-table tfoot td {
  background: #eaf0f3;
  color: #2e4654;
  font-weight: 600;
}

.spec-table--compact td,
.spec-table--compact th {
  padding: 5px 8px;
}

.spec-subtotals {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  font-size: 11.5px !important;
}

.spec-subtotals b {
  color: #2f3b43;
  font-variant-numeric: tabular-nums;
}

.sb-badge--real {
  border-color: #c5d5dd;
  background: var(--sb-primary-soft);
  color: var(--sb-primary-dark);
}

@media (max-width: 760px) {
  .spec-layout {
    grid-template-columns: 1fr;
  }

  .spec-nav {
    flex-direction: row;
    overflow-x: auto;
    border-right: 0;
    border-bottom: 1px solid #cbd5da;
  }

  .spec-nav__item {
    flex: 0 0 auto;
    white-space: nowrap;
  }

  .spec-facts {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
