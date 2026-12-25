<script setup>
// 缸规则面板：规则列表（区间与动作）+ 编辑弹窗 + 为 SPU 指定缸规则。
// 组件只改传进来的草稿对象，保存 / 放弃由「下单设置」页统一负责。
import { computed, ref, watch } from 'vue'
import { ElButton, ElDialog, ElInput, ElInputNumber, ElMessage, ElMessageBox, ElOption, ElSelect } from 'element-plus'
import {
  DEFAULT_VAT_SIZES,
  VAT_BAND_KEYS,
  VAT_RULE_NONE,
  createDefaultVatRules,
  describeVatBands,
  ladderBandUpper,
  normalizeVatRule,
  normalizeVatSizes,
  planOrderQuantity,
  validateVatRule,
  vatRoundLabel,
} from '@/purchase'

const props = defineProps({
  // { vatRules, defaultVatRuleId, spuVatRules, treeCategories }
  modelValue: {
    type: Object,
    required: true,
  },
  // [{ product, categories }]
  spus: {
    type: Array,
    default: () => [],
  },
})

const emit = defineEmits(['update:modelValue'])

const rules = computed(() => props.modelValue?.vatRules ?? [])
const defaultRuleId = computed(() => props.modelValue?.defaultVatRuleId ?? '')
const spuRules = computed(() => props.modelValue?.spuVatRules ?? {})
const categories = computed(() => props.modelValue?.treeCategories ?? [])
const spuKeyword = ref('')

const ALL_SPU_BUCKET = '__all__'
const ALL_CATEGORIES = '__all_categories__'
const UNCATEGORIZED_CATEGORY = '__uncategorized__'
const USE_DEFAULT_BIND = '__use_default__'

// 树形分类筛选：SPU 的分类来自它的 SKU（SKU 人工覆盖 > 导入行自带，父组件按同一口径算好）。
const categoryFilter = ref(ALL_CATEGORIES)

const categoryOptions = computed(() => {
  const counts = new Map()
  let uncategorized = 0
  for (const entry of props.spus) {
    const list = Array.isArray(entry.categories) ? entry.categories : []
    if (!list.length) uncategorized += 1
    for (const name of new Set(list)) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const names = new Set(
    categories.value.map((entry) => String(entry?.name ?? '').trim()).filter(Boolean),
  )
  for (const name of counts.keys()) names.add(name)
  const items = [...names]
    .sort((a, b) => a.localeCompare(b, 'zh-CN'))
    .map((name) => ({ value: name, label: `${name}（${counts.get(name) ?? 0}）` }))
  return [
    { value: ALL_CATEGORIES, label: `全部分类（${props.spus.length}）` },
    ...items,
    ...(uncategorized
      ? [{ value: UNCATEGORIZED_CATEGORY, label: `未分类（${uncategorized}）` }]
      : []),
  ]
})

const activeCategory = computed(() =>
  categoryOptions.value.some((option) => option.value === categoryFilter.value)
    ? categoryFilter.value
    : ALL_CATEGORIES,
)

const categoryScopedSpus = computed(() => {
  const filter = activeCategory.value
  if (filter === ALL_CATEGORIES) return props.spus
  return props.spus.filter((entry) => {
    const list = Array.isArray(entry.categories) ? entry.categories : []
    if (filter === UNCATEGORIZED_CATEGORY) return list.length === 0
    return list.includes(filter)
  })
})

watch(categoryOptions, (options) => {
  if (!options.some((option) => option.value === categoryFilter.value)) {
    categoryFilter.value = ALL_CATEGORIES
  }
})

const defaultRuleName = computed(
  () => rules.value.find((rule) => rule.id === defaultRuleId.value)?.name ?? '未设置',
)

// 只认「显式绑定」：没点过的 SPU 不落库，空串表示没单独绑定（按树形分类，再回退默认）。
function boundRuleOf(product) {
  return spuRules.value[product] ?? ''
}

function ruleNameBy(ruleId) {
  if (!ruleId) return '默认'
  if (ruleId === VAT_RULE_NONE) return '不取整'
  return rules.value.find((rule) => rule.id === ruleId)?.name ?? '未知规则'
}

function ruleLabelOf(product) {
  return ruleNameBy(boundRuleOf(product))
}

// 规则卡上的一段：「区间 → 补到多少」。缸型阶梯会按相邻中点摊成多段，区间天然连续。
function compactBands(rule) {
  const rows = describeVatBands(rule)
  return rows.map((row, index) => {
    const from = index === 0 ? 0 : (Number(rows[index - 1].upTo) || 0) + 1
    const hasUpper = row.upTo !== null && row.upTo !== undefined
    return {
      index: row.index,
      range: hasUpper ? `${formatNumber(from)}–${formatNumber(row.upTo)}` : `${formatNumber(from)} 以上`,
      target: compactTarget(row),
      skip: row.action === 'skip',
    }
  })
}

function compactTarget(row) {
  if (row.action === 'skip') return '不下单'
  if (row.action === 'round') return vatRoundLabel(row.value)
  const value = Number(row.value) || 0
  return value > 0 ? `${formatNumber(value)} kg` : '未配置'
}

const ruleRows = computed(() =>
  rules.value.map((rule) => ({
    id: rule.id,
    name: rule.name,
    bands: compactBands(rule),
    isDefault: rule.id === defaultRuleId.value,
  })),
)

// 计数按当前树形分类范围内「显式绑定」算：没绑定的都落在「未绑定」这一桶，改默认规则不会搬动任何 SPU。
const ruleCounts = computed(() => {
  const counts = {}
  for (const entry of categoryScopedSpus.value) {
    const id = boundRuleOf(entry.product)
    counts[id] = (counts[id] ?? 0) + 1
  }
  return counts
})

const activePick = ref(ALL_SPU_BUCKET)

// 规则桶：全部 / 未绑定恒显示；某个规则或「不取整」没有 SPU 时不占位置（当前选中的除外）。
const ruleCountOptions = computed(() => {
  const counts = ruleCounts.value
  const options = [
    { id: ALL_SPU_BUCKET, name: '全部', count: categoryScopedSpus.value.length },
    { id: '', name: '未绑定', count: counts[''] ?? 0 },
  ]
  for (const rule of rules.value) {
    const count = counts[rule.id] ?? 0
    if (count > 0 || activePick.value === rule.id) {
      options.push({ id: rule.id, name: rule.name, count })
    }
  }
  const noneCount = counts[VAT_RULE_NONE] ?? 0
  if (noneCount > 0 || activePick.value === VAT_RULE_NONE) {
    options.push({ id: VAT_RULE_NONE, name: '不取整', count: noneCount })
  }
  return options
})

// 下面这排只决定「看哪一桶」，跟上面的「设为默认」没有联动。
const activeRuleId = computed(() =>
  ruleCountOptions.value.some((entry) => entry.id === activePick.value)
    ? activePick.value
    : ALL_SPU_BUCKET,
)

const keywordActive = computed(() => Boolean(spuKeyword.value.trim()))

// 不搜索时按当前分类范围 + 规则桶列 SPU；搜索时在当前分类范围内跨规则找。
const visibleSpus = computed(() => {
  const keyword = spuKeyword.value.trim()
  if (keyword) return categoryScopedSpus.value.filter((entry) => entry.product.includes(keyword))
  const active = activeRuleId.value
  if (active === ALL_SPU_BUCKET) return categoryScopedSpus.value
  return categoryScopedSpus.value.filter((entry) => boundRuleOf(entry.product) === active)
})

// 只在「全部」或搜索时给已单独指定的 SPU 挂规则名；未绑定不重复写「默认」。
function spuRuleTag(entry) {
  if (!keywordActive.value && activeRuleId.value !== ALL_SPU_BUCKET) return ''
  const bound = boundRuleOf(entry.product)
  return bound ? ruleLabelOf(entry.product) : ''
}

function setActiveRule(ruleId) {
  activePick.value = String(ruleId ?? '')
}

function setCategoryFilter(value) {
  categoryFilter.value = String(value ?? '') || ALL_CATEGORIES
}

// —— 多选 + 批量指定 SPU 缸规则 ——
const selectedSpus = ref([])
const selectedSpuSet = computed(() => new Set(selectedSpus.value))
const batchRuleId = ref('')

const allVisibleSelected = computed(
  () =>
    visibleSpus.value.length > 0 &&
    visibleSpus.value.every((entry) => selectedSpuSet.value.has(entry.product)),
)

const batchRuleOptions = computed(() => [
  { id: USE_DEFAULT_BIND, name: '默认' },
  ...rules.value.map((rule) => ({ id: rule.id, name: rule.name })),
])

function isSpuSelected(product) {
  return selectedSpuSet.value.has(product)
}

function toggleSpu(product) {
  const list = selectedSpus.value
  selectedSpus.value = list.includes(product)
    ? list.filter((entry) => entry !== product)
    : [...list, product]
}

function clearSpuSelection() {
  if (selectedSpus.value.length) selectedSpus.value = []
  if (batchRuleId.value) batchRuleId.value = ''
}

function toggleSelectVisible() {
  if (!visibleSpus.value.length) return
  if (allVisibleSelected.value) {
    const visible = new Set(visibleSpus.value.map((entry) => entry.product))
    selectedSpus.value = selectedSpus.value.filter((product) => !visible.has(product))
    return
  }
  const merged = new Set(selectedSpus.value)
  for (const entry of visibleSpus.value) merged.add(entry.product)
  selectedSpus.value = [...merged]
}

function applyBatchRule() {
  const target = batchRuleId.value
  const products = [...selectedSpus.value]
  if (!target || !products.length) return
  const next = { ...spuRules.value }
  for (const product of products) {
    if (target === USE_DEFAULT_BIND) delete next[product]
    else next[product] = target
  }
  commit({ spuVatRules: next })
  const label = target === USE_DEFAULT_BIND ? '默认' : ruleNameBy(target)
  ElMessage.success(`已把 ${products.length} 个 SPU 设为「${label}」，点「确定」后生效`)
  selectedSpus.value = []
  batchRuleId.value = ''
}

// 切换分类 / 搜索 / 规则桶时清空已选，避免把看不见的 SPU 一起批量改掉。
watch([categoryFilter, spuKeyword, activeRuleId], () => clearSpuSelection())
watch(
  () => props.spus,
  (list) => {
    if (!selectedSpus.value.length) return
    const names = new Set(list.map((entry) => entry.product))
    const next = selectedSpus.value.filter((product) => names.has(product))
    if (next.length !== selectedSpus.value.length) selectedSpus.value = next
  },
)

function commit(patch) {
  emit('update:modelValue', {
    vatRules: patch.vatRules ?? rules.value,
    defaultVatRuleId: patch.defaultVatRuleId ?? defaultRuleId.value,
    spuVatRules: patch.spuVatRules ?? spuRules.value,
    treeCategories: patch.treeCategories ?? categories.value,
  })
}

function setDefaultRule(ruleId) {
  commit({ defaultVatRuleId: ruleId })
}

async function removeRule(ruleId) {
  const rule = rules.value.find((entry) => entry.id === ruleId)
  if (!rule) return
  try {
    await ElMessageBox.confirm(`删除规则「${rule.name}」？绑定它的 SPU 和分类会回到默认规则。`, '删除缸规则', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }

  const nextRules = rules.value.filter((entry) => entry.id !== ruleId)
  const nextSpuRules = { ...spuRules.value }
  for (const [product, bound] of Object.entries(nextSpuRules)) {
    if (bound === ruleId) delete nextSpuRules[product]
  }
  const keptRules = nextRules.length ? nextRules : createDefaultVatRules()
  const keptIds = new Set(keptRules.map((entry) => entry.id))
  const nextCategories = categories.value.map((category) =>
    category.vatRuleId && category.vatRuleId !== VAT_RULE_NONE && !keptIds.has(category.vatRuleId)
      ? { ...category, vatRuleId: '' }
      : category,
  )
  commit({
    vatRules: keptRules,
    spuVatRules: nextSpuRules,
    treeCategories: nextCategories,
    defaultVatRuleId: defaultRuleId.value === ruleId ? '' : defaultRuleId.value,
  })
}

async function restoreDefaults() {
  try {
    await ElMessageBox.confirm('恢复为「标准大货补单」「小批量补单」两条默认规则？当前规则会被替换，SPU 的单独指定会回到默认。', '恢复默认缸规则', {
      type: 'warning',
      confirmButtonText: '恢复',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  const nextRules = createDefaultVatRules()
  const keptIds = new Set(nextRules.map((rule) => rule.id))
  const nextCategories = categories.value.map((category) =>
    category.vatRuleId && category.vatRuleId !== VAT_RULE_NONE && !keptIds.has(category.vatRuleId)
      ? { ...category, vatRuleId: '' }
      : category,
  )
  commit({
    vatRules: nextRules,
    defaultVatRuleId: nextRules[0].id,
    spuVatRules: {},
    treeCategories: nextCategories,
  })
  ElMessage.success('已恢复默认缸规则，点「确定」后生效')
}

// —— 编辑弹窗 ——
const dialogVisible = ref(false)
const editingId = ref('')
const draft = ref(normalizeVatRule({}))
const trialNeed = ref(100)

const dialogTitle = computed(() => (editingId.value ? '编辑缸规则' : '新增缸规则'))
const currentUnit = computed(
  () => VAT_BAND_KEYS.find((entry) => entry.value === draft.value.bandKey)?.unit ?? '公斤',
)

function cloneRule(source) {
  return normalizeVatRule(JSON.parse(JSON.stringify(source)))
}

function openCreate() {
  editingId.value = ''
  draft.value = prepareDraft({
    name: '',
    bands: [{ upTo: null, action: 'ladder', value: 0, sizes: [...DEFAULT_VAT_SIZES] }],
  })
  // normalizeVatRule 会给空名称补占位名，新规则弹窗要留空让用户自己填。
  draft.value.name = ''
  trialNeed.value = 100
  dialogVisible.value = true
}

function openEdit(rule) {
  editingId.value = rule.id
  draft.value = prepareDraft(rule)
  trialNeed.value = 100
  dialogVisible.value = true
}

watch(dialogVisible, (visible) => {
  if (visible) return
  editingId.value = ''
})

function formatNumber(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '--'
  return Number.isInteger(number) ? String(number) : number.toFixed(2)
}

// 一行只有一个含义：这一段（到下一行之前）补到多少公斤。补到 0 就是这段不补。
function bandTarget(band) {
  if (!band) return 0
  return Number(band.action === 'ladder' ? band.sizes?.[0] : band.value) || 0
}

function setBandTarget(index, value) {
  const band = draft.value.bands[index]
  if (!band) return
  const target = Math.max(0, Number(value) || 0)
  band.value = target
  band.sizes = target > 0 ? [target] : []
  band.action = target > 0 ? 'fixed' : 'skip'
  applyBandChain()
}

// 分段的处理方式：补到 N 公斤（中间档 fixed、末档单缸型阶梯）或按十 / 按百取整（round）。
const BASE_BAND_MODES = [
  { value: 'fixed', label: '补到' },
  { value: 'round:10', label: '按十取整' },
  { value: 'round:100', label: '按百取整' },
]

function bandMode(band) {
  return band?.action === 'round' ? `round:${Number(band.value) || 0}` : 'fixed'
}

function bandModeOptions(band) {
  const mode = bandMode(band)
  if (mode === 'fixed' || BASE_BAND_MODES.some((entry) => entry.value === mode)) return BASE_BAND_MODES
  return [...BASE_BAND_MODES, { value: mode, label: vatRoundLabel(band.value) }]
}

function setBandMode(index, mode) {
  const band = draft.value.bands[index]
  if (!band) return
  if (mode === 'fixed') {
    if (band.action !== 'round') return
    const target = Math.max(0, Number(band.value) || 0)
    band.action = target > 0 ? 'fixed' : 'skip'
    band.value = target
    band.sizes = target > 0 ? [target] : []
    applyBandChain()
    return
  }
  const step = Number(String(mode).replace('round:', '')) || 0
  if (!(step > 0)) return
  band.action = 'round'
  band.value = step
  band.sizes = []
  applyBandChain()
}

function bandRoundHint(band) {
  const step = Number(band?.value) || 0
  if (step === 10) return '如 444→440'
  if (step === 100) return '如 840→800'
  return ''
}

function bandRoundTitle(band) {
  const step = Number(band?.value) || 0
  if (step === 10) return '按十取整：444→440、446→450'
  if (step === 100) return '按百取整：840→800、960→1000'
  return vatRoundLabel(step)
}

// 只有末行是开口的：末行存成单缸型阶梯（超过它按它一缸一缸往上补），其余行都是固定量。
// 取整段（round）原样保留，不转 fixed / ladder。
function applyBandChain(bands = draft.value.bands) {
  bands.forEach((band, index) => {
    if (band.action === 'round') {
      if (index === bands.length - 1) band.upTo = null
      band.sizes = []
      return
    }
    if (index === bands.length - 1) {
      band.upTo = null
      if (band.action === 'fixed') {
        const target = Number(band.value) || 0
        band.action = 'ladder'
        band.sizes = target > 0 ? [target] : []
      }
      if (band.action === 'ladder') band.value = Number(band.sizes?.[0]) || 0
      return
    }
    if (band.action === 'ladder') {
      band.action = 'fixed'
      band.value = Number(band.sizes?.[0]) || band.value || 0
      band.sizes = []
    }
  })
}

// 两端都算：上一行到 120，下一行就从 121 起；改任一边另一边自动跟着走，串起来不留缝。
function bandFrom(index) {
  return index > 0 ? (Number(draft.value.bands[index - 1].upTo) || 0) + 1 : 0
}

function setBandFrom(index, value) {
  if (index <= 0) return
  const previous = draft.value.bands[index - 1]
  if (!previous) return
  previous.upTo = Math.max(0, (Number(value) || 1) - 1)
}

function bandUpper(index) {
  const band = draft.value.bands[index]
  return Number(band?.upTo) > 0 ? Number(band.upTo) : 0
}

function setBandUpper(index, value) {
  const band = draft.value.bands[index]
  if (!band || index >= draft.value.bands.length - 1) return
  band.upTo = Math.max(1, Number(value) || 0)
}

// 区间必须连着：上限不小于下限（两端都算），断了就地标红，保存时也拦下。
const bandErrors = computed(() =>
  draft.value.bands.map((band, index) => {
    const isLast = index === draft.value.bands.length - 1
    if (isLast) return ''
    const from = bandFrom(index)
    return Number(band.upTo) >= from ? '' : `上限要 ≥ ${formatNumber(from)}`
  }),
)

const bandErrorCount = computed(() => bandErrors.value.filter(Boolean).length)

// 在某一段后面插一段：中间段从中间一分为二（原段留前半，新段接后半并沿用原段的补到量），
// 开口的末段则先切出一个步长给原段、新段继续敞开。插在哪都只动这一段，后面的段不用重调。
function insertBandAfter(index) {
  const bands = draft.value.bands
  const band = bands[index]
  if (!band) return
  const from = bandFrom(index)
  const target = bandTarget(band)
  const round = band.action === 'round'
  let nextUpTo = null
  if (index === bands.length - 1) {
    const previousFrom = index > 0 ? bandFrom(index - 1) : 0
    const span = from - previousFrom
    const step = span > 0 ? span : from > 0 ? from : 100
    band.upTo = from + step - 1
  } else {
    nextUpTo = Number(band.upTo) || 0
    band.upTo = Math.max(from, Math.floor((from + nextUpTo) / 2))
  }
  bands.splice(
    index + 1,
    0,
    round
      ? { upTo: nextUpTo, action: 'round', value: Number(band.value) || 0, sizes: [] }
      : { upTo: nextUpTo, action: target > 0 ? 'fixed' : 'skip', value: target, sizes: [] },
  )
  applyBandChain()
}

function addBand() {
  insertBandAfter(draft.value.bands.length - 1)
}

function removeBand(index) {
  const bands = draft.value.bands
  if (bands.length <= 1) return
  bands.splice(index, 1)
  applyBandChain()
}

const trialResult = computed(() => {
  const rule = normalizeVatRule(draft.value)
  const value = Number(trialNeed.value) || 0
  return planOrderQuantity(value, rule, {
    planned: value,
    monthlyAvgCount: value,
    spuMonthlyAvg: value,
  })
})

const trialText = computed(() => {
  const result = trialResult.value
  if (!result) return ''
  if (!(Number(trialNeed.value) > 0)) return '填入数值看这段补多少'
  if (result.action === 'skip') return '这段补到 0 公斤（不下单）'
  if (result.action === 'fixed') return `补到 ${formatNumber(result.rounded)} 公斤`
  if (result.action === 'round') {
    return `${vatRoundLabel(result.kgPerVat)} · 下单 ${formatNumber(result.rounded)} 公斤`
  }
  if (result.vatCount !== null && result.kgPerVat) {
    return `${formatNumber(result.vatCount)} 缸 × ${formatNumber(result.kgPerVat)} 公斤 = ${formatNumber(result.rounded)} 公斤`
  }
  return `下单 ${formatNumber(result.rounded)} 公斤`
})

const trialTone = computed(() => {
  const result = trialResult.value
  if (!result || !(Number(trialNeed.value) > 0)) return ''
  if (result.action === 'skip') return 'warn'
  if (result.warnings.length) return 'warn'
  if (Math.abs(result.deltaKg) < 0.005) return 'ok'
  return ''
})


// 编辑弹窗打开时把老配置摊成「一行一段」：
// 缸型阶梯（80/160/240）按相邻中点拆成区间（→ 120 / 200 两个断点），末段留成开口的单缸型；
// 老数据里的「按每缸公斤取整（vat）」等价于只有一种缸型；
// 取整段（round）原样保留为一行，弹窗里可继续按十 / 按百修改。
function expandLadderBand(band, startFrom) {
  const sizes = normalizeVatSizes(band.sizes)
  if (!sizes.length) return []
  const rows = []
  sizes.forEach((size, index) => {
    const isLastSize = index === sizes.length - 1
    const from = index === 0 ? startFrom : Number(rows[rows.length - 1].upTo)
    const splitUpper = isLastSize ? null : ladderBandUpper(size, sizes[index + 1])
    const cap = band.upTo === null || band.upTo === undefined ? null : Number(band.upTo)
    const upper = cap === null ? splitUpper : splitUpper === null ? cap : Math.min(splitUpper, cap)
    if (upper !== null && !(upper > from)) return
    rows.push({
      upTo: upper,
      action: upper === null ? 'ladder' : 'fixed',
      value: size,
      sizes: upper === null ? [size] : [],
    })
  })
  return rows
}

function prepareDraft(rule) {
  const draftRule = cloneRule(rule)
  const bands = []
  let from = 0
  for (const band of draftRule.bands) {
    if (band.action === 'round') {
      bands.push({ ...band, sizes: [] })
      from = band.upTo ?? from
      continue
    }
    if (band.action === 'ladder' || band.action === 'vat') {
      const source =
        band.action === 'vat'
          ? { ...band, action: 'ladder', sizes: normalizeVatSizes([band.value]) }
          : band
      const rows = expandLadderBand(source, from)
      if (rows.length) {
        bands.push(...rows)
        from = rows[rows.length - 1].upTo ?? from
        continue
      }
    }
    bands.push({ ...band })
    from = band.upTo ?? from
  }
  draftRule.bands = bands.length
    ? bands
    : [{ upTo: null, action: 'ladder', value: 0, sizes: [...DEFAULT_VAT_SIZES] }]
  applyBandChain(draftRule.bands)
  return draftRule
}

function saveRule() {
  const name = String(draft.value.name ?? '').trim()
  if (!name) {
    ElMessage.error('规则名称必须填写')
    return
  }
  const candidate = normalizeVatRule({ ...draft.value, id: editingId.value || undefined })
  const errors = validateVatRule({ ...draft.value, id: editingId.value || undefined })
  if (
    rules.value.some(
      (rule) => rule.name === candidate.name && rule.id !== editingId.value,
    )
  ) {
    ElMessage.error(`规则名称「${candidate.name}」已存在`)
    return
  }
  if (bandErrorCount.value > 0) {
    const index = bandErrors.value.findIndex(Boolean)
    ElMessage.error(`范围 ${index + 1}：${bandErrors.value[index]}`)
    return
  }
  if (errors.length) {
    ElMessage.error(errors[0].message)
    return
  }

  let nextRules
  if (editingId.value) {
    nextRules = rules.value.map((rule) => (rule.id === editingId.value ? { ...candidate, id: rule.id } : rule))
  } else {
    const used = new Set(rules.value.map((rule) => rule.id))
    let sequence = 1
    while (used.has(`vr-${sequence}`)) sequence += 1
    nextRules = [...rules.value, { ...candidate, id: `vr-${sequence}` }]
  }

  const nextDefault = defaultRuleId.value || nextRules[0]?.id || ''
  const isEdit = Boolean(editingId.value)
  commit({ vatRules: nextRules, defaultVatRuleId: nextDefault })
  dialogVisible.value = false
  ElMessage.success(isEdit ? '规则已更新，点「确定」后生效' : '规则已新增，点「确定」后生效')
}

// —— SPU 绑定 ——
</script>

<template>
  <section class="panel">
    <div class="panel__head">
      <h2 class="panel__title">缸型</h2>
      <div class="panel__head-actions">
        <button type="button" class="btn btn--text btn--sm" @click="restoreDefaults">
          恢复默认
        </button>
        <button type="button" class="btn btn--sm" @click="openCreate">新增规则</button>
      </div>
    </div>

    <div class="panel__body">
      <div class="vat-rules">
        <article
          v-for="row in ruleRows"
          :key="row.id"
          class="vat-rule"
          :class="{ 'vat-rule--default': row.isDefault }"
        >
          <div class="vat-rule__head">
            <strong class="vat-rule__name" :title="row.name">{{ row.name }}</strong>
            <label
              class="vat-rule__pick"
              :class="{ 'vat-rule__pick--on': row.isDefault }"
              title="设为默认规则：SPU 和树形分类都没绑定时用它"
            >
              <input
                type="radio"
                name="vat-default-rule"
                :value="row.id"
                :checked="row.isDefault"
                @change="setDefaultRule(row.id)"
              />
              <span>设为默认</span>
            </label>
            <div class="vat-rule__acts">
              <button
                type="button"
                class="vat-link"
                @click="openEdit(rules.find((rule) => rule.id === row.id))"
              >
                编辑
              </button>
              <button
                v-if="!row.isDefault"
                type="button"
                class="vat-link vat-link--danger"
                @click="removeRule(row.id)"
              >
                删除
              </button>
              <span v-else class="vat-link vat-link--ghost">删除</span>
            </div>
          </div>
          <div class="vat-rule__ladder">
            <span v-for="band in row.bands" :key="band.index" class="vat-rule__seg">
              <em>{{ band.range }}</em>
              <i>→</i>
              <b :class="{ 'is-skip': band.skip }">{{ band.target }}</b>
            </span>
          </div>
        </article>
        <p v-if="ruleRows.length === 0" class="vat-settings__empty">还没有缸规则</p>
      </div>

      <div class="vat-bind">
        <div class="vat-bind__head">
          <strong title="缸规则按 SPU 指定，优先于树形分类；未单独指定的 SPU 按分类取值，再回退默认规则">为SPU指定缸规则</strong>
          <div class="vat-bind__filters">
            <ElSelect
              class="vat-bind__category"
              :model-value="activeCategory"
              size="small"
              filterable
              aria-label="按树形分类筛选 SPU"
              @update:model-value="setCategoryFilter"
            >
              <ElOption
                v-for="option in categoryOptions"
                :key="option.value"
                :label="option.label"
                :value="option.value"
              />
            </ElSelect>
            <ElInput
              v-model="spuKeyword"
              size="small"
              clearable
              placeholder="搜索SPU"
              class="vat-bind__search"
            />
          </div>
        </div>

        <div class="vat-bind__toolbar">
          <div class="vat-bind__tabs">
            <button
              v-for="option in ruleCountOptions"
              :key="option.id"
              type="button"
              class="vat-tab"
              :class="{ 'vat-tab--on': !keywordActive && option.id === activeRuleId }"
              :aria-pressed="!keywordActive && option.id === activeRuleId"
              @click="setActiveRule(option.id)"
            >
              {{ option.name }}<span class="vat-tab__count">{{ option.count }}</span>
            </button>
          </div>
          <button
            type="button"
            class="vat-bind__select-all"
            :disabled="!visibleSpus.length"
            :title="allVisibleSelected ? '取消全选当前列表' : '全选当前列表'"
            @click="toggleSelectVisible"
          >
            {{ allVisibleSelected ? '取消全选' : '全选' }}
          </button>
        </div>

        <div class="vat-bind__grid">
          <label
            v-for="entry in visibleSpus"
            :key="entry.product"
            class="vat-spu-cell"
            :class="{ 'vat-spu-cell--on': isSpuSelected(entry.product) }"
            :title="`${entry.product} · ${ruleLabelOf(entry.product)}`"
          >
            <input
              type="checkbox"
              class="vat-spu-cell__check"
              :checked="isSpuSelected(entry.product)"
              :aria-label="`选择 ${entry.product}`"
              @change="toggleSpu(entry.product)"
            />
            <span class="vat-spu-cell__name">{{ entry.product }}</span>
            <span v-if="spuRuleTag(entry)" class="vat-spu-cell__rule">{{ spuRuleTag(entry) }}</span>
          </label>
          <p v-if="visibleSpus.length === 0" class="vat-bind__empty">
            {{
              spus.length === 0
                ? '还没导入总表'
                : categoryScopedSpus.length === 0
                  ? '这个树形分类下还没有 SPU'
                  : keywordActive
                    ? '没有匹配的 SPU'
                    : '没有符合条件的 SPU'
            }}
          </p>
        </div>

        <div v-if="selectedSpus.length" class="vat-bind__batch">
          <span class="vat-bind__picked">已选 <b>{{ selectedSpus.length }}</b> 个</span>
          <ElSelect
            v-model="batchRuleId"
            class="vat-bind__batch-rule"
            size="small"
            filterable
            placeholder="设置缸规则"
            aria-label="设置所选 SPU 的缸规则"
          >
            <ElOption
              v-for="option in batchRuleOptions"
              :key="option.id"
              :label="option.name"
              :value="option.id"
            />
          </ElSelect>
          <button type="button" class="btn btn--sm" :disabled="!batchRuleId" @click="applyBatchRule">
            应用
          </button>
          <button type="button" class="vat-link vat-bind__clear" @click="clearSpuSelection">
            清空
          </button>
        </div>

        <p v-if="!keywordActive && !activeRuleId" class="vat-bind__note">
          未单独指定：按树形分类取值，回退默认「{{ defaultRuleName }}」
        </p>
      </div>
    </div>

    <ElDialog
      v-model="dialogVisible"
      :title="dialogTitle"
      width="760px"
      class="ui-dialog vat-rule-dialog"
      destroy-on-close
      align-center
    >
      <div class="vat-dialog-head">
        <label class="vat-dialog-field">
          <span>规则名称 *</span>
          <ElInput v-model="draft.name" size="small" placeholder="例如：标准大货补单" />
        </label>
      </div>

      <div class="vat-bands">
        <article
          v-for="(band, index) in draft.bands"
          :key="index"
          class="vat-band"
          :class="{ 'vat-band--invalid': Boolean(bandErrors[index]) }"
        >
          <div class="vat-band__row">
            <span class="vat-band__index">范围{{ index + 1 }}</span>

            <span class="vat-band__word">从</span>
            <span class="vat-band__cell">
              <ElInputNumber
                v-if="index > 0"
                :model-value="bandFrom(index)"
                size="small"
                :min="1"
                :step="10"
                :controls="false"
                class="vat-band__num"
                :aria-label="`范围${index + 1}下限（${currentUnit}）`"
                @update:model-value="setBandFrom(index, $event)"
              />
              <b v-else class="vat-band__static">0</b>
            </span>

            <span class="vat-band__word">到</span>
            <span class="vat-band__cell">
              <ElInputNumber
                v-if="index < draft.bands.length - 1"
                :model-value="bandUpper(index)"
                size="small"
                :min="1"
                :step="10"
                :controls="false"
                class="vat-band__num"
                :aria-label="`范围${index + 1}上限（${currentUnit}）`"
                @update:model-value="setBandUpper(index, $event)"
              />
              <b v-else class="vat-band__static">不限</b>
            </span>
            <span class="vat-band__unit">{{ currentUnit }}</span>

            <span class="vat-band__arrow">→</span>

            <ElSelect
              class="vat-band__mode"
              :model-value="bandMode(band)"
              size="small"
              :aria-label="`范围${index + 1}处理方式`"
              @update:model-value="setBandMode(index, $event)"
            >
              <ElOption
                v-for="option in bandModeOptions(band)"
                :key="option.value"
                :label="option.label"
                :value="option.value"
              />
            </ElSelect>

            <template v-if="bandMode(band) === 'fixed'">
              <span class="vat-band__cell">
                <ElInputNumber
                  :model-value="bandTarget(band)"
                  size="small"
                  :min="0"
                  :step="10"
                  :controls="false"
                  class="vat-band__num"
                  :aria-label="`范围${index + 1}补到多少公斤`"
                  @update:model-value="setBandTarget(index, $event)"
                />
              </span>
              <span class="vat-band__unit">公斤</span>
            </template>
            <span v-else class="vat-band__round-hint" :title="bandRoundTitle(band)">{{ bandRoundHint(band) }}</span>

            <span class="vat-band__actions">
              <button
                type="button"
                class="vat-band__insert"
                :title="
                  index < draft.bands.length - 1
                    ? `把范围${index + 1}一分为二：前半留给本段，后半给新段`
                    : '在末段后面再加一段'
                "
                @click="insertBandAfter(index)"
              >
                插入
              </button>
              <button
                type="button"
                class="vat-band__remove"
                :disabled="draft.bands.length <= 1"
                @click="removeBand(index)"
              >
                删除
              </button>
            </span>
          </div>
          <p v-if="bandErrors[index]" class="vat-band__error">{{ bandErrors[index] }}</p>
        </article>
      </div>

      <div class="vat-dialog-actions">
        <ElButton size="small" @click="addBand">＋ 添加范围</ElButton>
      </div>

      <div class="vat-dialog-trial">
        <span class="vat-dialog-trial__label">试算</span>
        <ElInputNumber
          v-model="trialNeed"
          size="small"
          :min="0"
          :step="10"
          :controls="false"
          class="vat-dialog-trial__input"
          aria-label="试算值"
        />
        <span class="vat-settings__hint">{{ currentUnit }}</span>
        <span class="vat-dialog-trial__result" :class="`vat-dialog-trial__result--${trialTone}`">
          {{ trialText }}
        </span>
      </div>
      <p v-if="trialResult.warnings.length && trialResult.action !== 'skip'" class="vat-dialog-trial__warn">
        {{ trialResult.warnings.join('；') }}
      </p>

      <template #footer>
        <div class="vat-dialog-footer">
          <ElButton @click="dialogVisible = false">取消</ElButton>
          <ElButton type="primary" @click="saveRule">保存规则</ElButton>
        </div>
      </template>
    </ElDialog>
  </section>
</template>

<style scoped>
.vat-settings__hint {
  color: var(--industrial-muted);
  font-size: 11.5px;
}

.vat-settings__empty {
  margin: 0;
  padding: 16px 10px;
  color: var(--industrial-muted);
  font-size: 12px;
  text-align: center;
}

/* 规则：名字右边跟「设为默认」单选；右侧两个按钮各占固定一列，跨行对齐 */
.vat-rules {
  display: flex;
  flex-direction: column;
}

.vat-rule {
  padding: 6px 0 0;
  border-top: 1px solid var(--line-soft);
  border-left: 3px solid transparent;
}

.vat-rule:first-child {
  border-top: none;
}

.vat-rule--default {
  border-left-color: var(--industrial-primary);
}

.vat-rule__head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 10px;
}

.vat-rule__name {
  overflow: hidden;
  color: var(--industrial-text);
  font-size: 13.5px;
  font-weight: 700;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.vat-rule__pick {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 5px;
  color: var(--industrial-muted);
  font-size: 11.5px;
  cursor: pointer;
}

.vat-rule__pick input {
  width: 13px;
  height: 13px;
  margin: 0;
  accent-color: var(--industrial-primary);
  cursor: pointer;
}

.vat-rule__pick--on {
  color: var(--industrial-primary);
  font-weight: 600;
}

.vat-rule__acts {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 2px;
  margin-left: auto;
}

.vat-link {
  width: 42px;
  padding: 2px 0;
  border: 0;
  border-radius: 2px;
  background: none;
  color: var(--industrial-muted);
  font-size: 11.5px;
  line-height: 1.4;
  text-align: center;
  white-space: nowrap;
  cursor: pointer;
}

.vat-link:hover {
  background: rgba(63, 113, 141, 0.1);
  color: var(--industrial-primary);
}

.vat-link--danger:hover {
  background: rgba(184, 79, 72, 0.1);
  color: var(--industrial-danger);
}

/* 默认规则不能删，占位保持「编辑」这一列跨行对齐 */
.vat-link--ghost {
  visibility: hidden;
  cursor: default;
}

/* 一段一格：区间 → 补到多少 */
.vat-rule__ladder {
  display: flex;
  padding: 1px 10px 8px;
}

.vat-rule__seg {
  display: flex;
  align-items: baseline;
  gap: 5px;
  padding: 0 14px;
  border-left: 1px dashed var(--industrial-grid-light);
  white-space: nowrap;
}

.vat-rule__seg:first-child {
  padding-left: 0;
  border-left: none;
}

.vat-rule__seg em {
  color: var(--industrial-muted);
  font-size: 11.5px;
  font-style: normal;
}

.vat-rule__seg i {
  color: var(--industrial-grid);
  font-size: 11px;
  font-style: normal;
}

.vat-rule__seg b {
  color: var(--industrial-primary);
  font-size: 13px;
  font-weight: 700;
}

.vat-rule__seg b.is-skip {
  color: var(--industrial-muted);
  font-size: 12.5px;
  font-weight: 600;
}

/* 为 SPU 指定缸规则：分类筛选 / 规则桶 + 多选批量 + SPU 网格 */
.vat-bind {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--industrial-grid);
}

.vat-bind__head {
  display: flex;
  align-items: center;
  gap: 10px;
}

.vat-bind__head > strong {
  color: var(--industrial-text);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.05em;
}

.vat-bind__filters {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.vat-bind__category {
  width: 220px;
}

.vat-bind__search {
  width: min(180px, 100%);
}

.vat-bind__toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}

.vat-bind__tabs {
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.vat-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 12px;
  background: #fff;
  color: var(--industrial-text);
  font: inherit;
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
}

.vat-tab:hover {
  border-color: rgba(63, 113, 141, 0.45);
  color: var(--industrial-primary);
}

.vat-tab__count {
  color: var(--industrial-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.vat-tab--on {
  border-color: var(--industrial-primary);
  background: rgba(63, 113, 141, 0.1);
  color: var(--industrial-primary);
  font-weight: 600;
}

.vat-tab--on .vat-tab__count {
  color: var(--industrial-primary);
}

.vat-bind__select-all {
  flex: none;
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 12px;
  background: #fff;
  color: var(--industrial-muted);
  font: inherit;
  font-size: 11.5px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
}

.vat-bind__select-all:hover:not(:disabled) {
  border-color: var(--industrial-primary);
  color: var(--industrial-primary);
}

.vat-bind__select-all:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.vat-bind__grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  max-height: 354px;
  margin-top: 8px;
  overflow: auto;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
  background: #fff;
}

.vat-spu-cell {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border-bottom: 1px solid var(--industrial-grid-light);
  color: var(--industrial-text);
  font-size: 12px;
  cursor: pointer;
  user-select: none;
}

.vat-spu-cell:hover {
  background: rgba(63, 113, 141, 0.06);
}

.vat-spu-cell--on,
.vat-spu-cell--on:hover {
  background: rgba(63, 113, 141, 0.12);
  color: var(--industrial-primary);
}

.vat-spu-cell__check {
  flex: none;
  width: 12px;
  height: 12px;
  margin: 0;
  accent-color: var(--industrial-primary);
  cursor: pointer;
}

.vat-spu-cell__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.vat-spu-cell__rule {
  flex: none;
  max-width: 46%;
  overflow: hidden;
  color: var(--industrial-muted);
  font-size: 10.5px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.vat-bind__empty {
  grid-column: 1 / -1;
  margin: 0;
  padding: 16px 10px;
  color: var(--industrial-muted);
  font-size: 12px;
  text-align: center;
}

.vat-bind__batch {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  padding: 6px 8px;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
  background: var(--industrial-page);
}

.vat-bind__picked {
  color: var(--industrial-muted);
  font-size: 11.5px;
  white-space: nowrap;
}

.vat-bind__picked b {
  color: var(--industrial-primary);
}

.vat-bind__batch-rule {
  width: 170px;
}

.vat-bind__batch .btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.vat-bind__clear {
  width: auto;
  padding: 1px 6px;
  color: var(--industrial-muted);
  font-size: 11.5px;
}

.vat-bind__clear:hover {
  color: var(--industrial-primary);
}

.vat-bind__note {
  margin: 6px 0 0;
  color: var(--industrial-muted);
  font-size: 11.5px;
}

.vat-dialog-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 8px 14px;
  margin-bottom: 12px;
}

.vat-dialog-head .vat-dialog-field {
  width: 240px;
  flex: 0 0 auto;
}

.vat-dialog-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  color: var(--industrial-muted);
  font-size: 12px;
}

/* 每段一张卡：区间在上、「怎么补」一排按钮、参数紧跟其下，按阅读顺序排。 */
.vat-bands {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.vat-band {
  padding: 8px 10px 9px;
  border: 1px solid var(--industrial-grid);
  border-left: 3px solid var(--industrial-primary);
  border-radius: 4px;
  background: #fff;
}

/* 每行一条规则：从 → 到 → 处理方式（补到 N 公斤 / 按十取整 / 按百取整）。列宽写死，行与行绝对对齐（含 0 / 不限 那个灰格子）。 */
.vat-band__row {
  display: grid;
  grid-template-columns: 50px 14px 64px 14px 64px 24px 16px 88px 64px 24px 1fr;
  align-items: center;
  column-gap: 6px;
}

.vat-band__mode {
  width: 100%;
}

.vat-band__round-hint {
  grid-column: span 2;
  overflow: hidden;
  color: var(--industrial-muted);
  font-size: 11px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.vat-band__index {
  padding: 1px 6px;
  color: var(--industrial-primary);
  background: rgba(63, 113, 141, 0.1);
  border-radius: 2px;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  text-align: center;
}

.vat-band__word {
  color: var(--industrial-muted);
  font-size: 12px;
  white-space: nowrap;
}

.vat-band__arrow {
  color: var(--industrial-primary);
  font-size: 12px;
  text-align: center;
}

.vat-band__static {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 24px;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
  background: var(--industrial-page);
  color: var(--industrial-muted);
  font-size: 12px;
  font-weight: 400;
  font-variant-numeric: tabular-nums;
}

.vat-band__actions {
  display: flex;
  align-items: center;
  justify-self: end;
  gap: 2px;
}

.vat-band__insert {
  padding: 2px 6px;
  color: var(--industrial-primary);
  background: none;
  border: none;
  border-radius: 2px;
  font-size: 11.5px;
  cursor: pointer;
}

.vat-band__insert:hover {
  background: rgba(63, 113, 141, 0.1);
}

.vat-band__remove {
  padding: 2px 6px;
  color: var(--industrial-muted);
  background: none;
  border: none;
  font-size: 11.5px;
  cursor: pointer;
}

.vat-band__remove:hover:not(:disabled) {
  color: var(--industrial-danger);
}

.vat-band__remove:disabled {
  color: var(--industrial-grid);
  cursor: not-allowed;
}

/* 配置页有全局「弹窗里的 el-input-number 撑满」规则，这里按格子宽度收住，三行才一样宽。 */
.vat-band__row :deep(.el-input-number) {
  width: 100%;
  flex: 0 0 auto;
}

.vat-band__unit {
  color: var(--industrial-muted);
  font-size: 11.5px;
  white-space: nowrap;
}

/* 区间断了（上限 < 下限）就地标红，保存时也会拦下。 */
.vat-band--invalid {
  border-color: var(--industrial-danger);
  border-left-color: var(--industrial-danger);
}

.vat-band__error {
  margin: 4px 0 0;
  color: var(--industrial-danger);
  font-size: 11px;
}

.vat-dialog-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
}

.vat-dialog-trial {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  padding: 8px 10px;
  background: var(--industrial-page);
  border: 1px dashed var(--industrial-grid);
  border-radius: 4px;
  font-size: 12px;
}

.vat-dialog-trial__label {
  color: var(--industrial-text);
  font-weight: 600;
}

.vat-dialog-trial__input {
  width: 110px;
}

.vat-dialog-trial :deep(.el-input-number.el-input-number--small) {
  width: 110px;
  flex: 0 0 auto;
}

.vat-dialog-trial__result {
  margin-left: auto;
  color: var(--industrial-primary);
  font-weight: 600;
}

.vat-dialog-trial__result--ok {
  color: var(--industrial-normal);
}

.vat-dialog-trial__result--warn {
  color: var(--industrial-replenish);
}

.vat-dialog-trial__warn {
  margin: 6px 0 0;
  color: var(--industrial-urgent);
  font-size: 12px;
}

.vat-dialog-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

:global(.el-dialog.vat-rule-dialog) {
  --el-color-primary: var(--industrial-primary);
  --el-dialog-bg-color: var(--industrial-surface);
  --el-text-color-primary: var(--industrial-text);
  --el-text-color-regular: var(--industrial-text);
  --el-border-color: var(--industrial-grid);
  --el-border-color-light: var(--industrial-grid-light);
  --el-fill-color-blank: var(--industrial-surface);
  width: min(760px, calc(100vw - 32px));
  max-height: calc(100vh - 32px);
  display: flex;
  flex-direction: column;
}

:global(.el-dialog.vat-rule-dialog .el-dialog__body) {
  min-height: 0;
  overflow: auto;
}
</style>
