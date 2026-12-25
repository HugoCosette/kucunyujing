/**
 * 分表清洗合并引擎（唯一事实来源）
 * ==================================================================
 * 以【产品资料】为 SKU 全集，按唯一标识左连接出入库明细、库存结存表、欠货、生产排单，
 * 产出「总表」与「销售表」两张表。欠货分表可选：不导入时总表「欠货」整列记 0。
 *
 * ★ 改清洗逻辑就改这个文件，全项目只有这一份。
 * 这里只放「口径」：配置、唯一标识、汇总、关联、宽松合并。文件怎么读由调用方注入 readRecords：
 *   · 网页   src/utils/cleanMerge.js（经 src/cleaning/engine.js 转发）→ fflate 流式解析
 *   · 脚本   tools/cleaning/clean-merge.js                          → SheetJS + fs
 * 本文件不 import 任何模块，所以 Node 脚本能直接 import 它，Vite 也能正常打包。
 */

/* ================================================================
 * 一、配置
 * ================================================================ */

const CONFIG = {
  // 所有表的唯一标识都由此拼接；aliases 兼容各表不同的列名写法
  keyFields: [
    { field: '品名', aliases: ['产品名'] },
    { field: '颜色', aliases: ['天鸿颜色'] },
  ],
  // 总表列顺序（唯一标识固定在最左），列了但没有数据源的列整列填 0
  columnOrder: [
    '品名',
    '颜色',
    '色彩',
    '树形分类', // 产品资料里的唯一定位：采购下单按它决定分单人员名单
    '出码率', // 品名维度的「码/公斤」，来自可选的「出码率」表
    '公斤系数', // 每 1 个数量单位 = ? 公斤：码 → 1/出码率，公斤 → 1，其他留空
    '欠货', // 欠货订单的未完成量（公斤）：KG 原值，Y / 码 ÷ 出码率
    '周销量', // 数据最后一天往前 7 天的出库公斤
    '生产中', // 生产排期快照里未回货的重量（公斤）：在途的存量部分
    '在仓库存',
    '总出库数量',
  ],
}

/** 唯一标识含这些词即算「黑白」，其余算「彩色」 */
const MONOCHROME_WORDS = ['本白', '大白', '黑白', '黑色']

/** 能否换算成公斤：公斤单位直接可用，码单位必须带出码率；条/件/米/空单位无法换算 */
function isKilogramConvertible(row) {
  const unit = cellText(row['单位'])
  if (unit === '公斤') return true
  if (unit === '码') return toNumber(row['出码率']) > 0
  return false
}

// —— 出入库明细只认「出库行」——
// 入库行（入库数量 > 0）全部忽略：实测来源单据只有 销售单 / 销售出库 / 加工出库 / 销售退货单 / 销售退货入库，
// 没有生产/加工入库单据；退货造成的库存变化已经体现在库存结存表（在仓）里。
const OUTBOUND_FIELD = '出库数量'
const DAY_FIELD = '做账日期'

/** 销售明细湖要留的列：出入库明细的「原样行」只取这几列，出码率由引擎现注入、不入湖。
 *  湖里存的是这些列组成的数组，回放时按同一顺序还原成对象。 */
export const SALES_LEDGER_FIELDS = ['品名', '颜色', '单位', '出库数量', '做账日期', '客户']

/** 生产排期快照的重量列：新版导出只有「实际胚布用量」，不再兼容历史上的「进仓重量」
 *  （回货口径的列名不同，若混用会把回货表当成排期表算进「生产中」）。 */
const SCHEDULE_WEIGHT_FIELDS = ['实际胚布用量']

/** 排期表的回货日期列：非空 = 这批货已经进仓，不再是「在产」，导出时应已掉出快照；
 *  某些导出会留到最后一行，这里兜底剔除，避免和「在仓库存」重复。 */
const SCHEDULE_RETURNED_FIELD = '回货日期'
const EMPTY_DATE_TEXTS = new Set(['', '-', '—', '/', '无'])

function hasReturned(row) {
  return !EMPTY_DATE_TEXTS.has(cellText(row[SCHEDULE_RETURNED_FIELD]))
}

/** 基准表：决定总表的行集合（左连接主表）。
 *  只保留能换算成公斤的 SKU：公斤单位直接用，码单位必须有出码率，其余（条/件/米/无单位）一律剔除。 */
const BASE = {
  label: '产品资料',
  rowFilter: (row) => isKilogramConvertible(row),
  columns: [
    '品名',
    '颜色',
    { field: '单位', as: '单位' },
    {
      as: '色彩',
      derive: ({ key }) =>
        MONOCHROME_WORDS.some((word) => key.includes(word)) ? '黑白' : '彩色',
    },
    // 树形分类：采购下单据此取分单人员；源表没有该列时整列为空（optional）
    { field: '树形分类', optional: true },
    // 出码率不在产品资料里，由「出码率」表按品名注入（见 runCleaning）
    { as: '出码率', type: 'number' },
    {
      as: '公斤系数',
      derive: ({ values }) => {
        const unit = cellText(values['单位'])
        const rate = toNumber(values['出码率'])
        if (unit === '公斤') return 1
        if (unit === '码' && rate > 0) return Math.round((1 / rate) * 1000000) / 1000000
        return ''
      },
    },
  ],
}

/** 出码率（可选）：品名 → 码/公斤。只用于把「码」换算成「公斤」，不参与关联 */
const RATES = {
  id: 'rates',
  label: '出码率',
  match: ['出码率'],
  optional: true,
  keyFields: [{ field: '品名' }],
  columns: [{ field: '品名' }, { field: '出码率', type: 'number' }],
}

/** 分表：每张表按唯一标识并入总表 */
const JOINS = [
  {
    label: '出入库明细',
    // 真实导出常见「出库明细表_2025年9月-2026年12月」，不一定带「入」；
    // 写成数组表示这些字要同时出现（认领规则见 matchesSourceFileName）
    keywords: [['出', '库']],
    // 这张表是流水：引擎会先读本次文件、再把明细湖里其余天回放进来（见 runCleaning 的 ledger 选项）
    ledger: true,
    // 只认「出库行」：入库行（销售退货）不计销量，也不进任何到仓口径（退货不是我们的采购货）。
    rowFilter: (row) => toNumber(row[OUTBOUND_FIELD]) > 0,
    // 数据日候选：明细里最大的做账日期（真实发生日），排期没有「下单日期」时用它
    dataDateField: DAY_FIELD,
    // 新 SKU 补全用：单位（不输出到总表）——基准外新 SKU 靠它判断能不能换算公斤
    metaFields: ['单位'],
    columns: [
      { field: '出库数量', as: '总出库数量' },
      // 累积条数 = 总出库数量 ÷ 单位换算系数（码→100、公斤→20；件/条等无规则的记 0），只用于判定模式与 SPU 展示
      {
        field: '出库数量',
        as: '累积条数',
        divideBy: { field: '单位', map: { 码: 100, 公斤: 20 } },
        digits: 0,
      },
      // 累积销量 = 全历史出库换算成公斤（码 ÷ 出码率；公斤原值；无出码率的记 0）
      { field: '出库数量', as: '累积销量', toKilogram: true, digits: 2 },
      // 月均销量 = 累积销量 ÷ 动销月份（最长连续动销段）
      { as: '月均销量', divideFrom: { column: '累积销量', byColumn: '动销月份' }, digits: 2 },
      // 周销量 = 数据最后一天往前 7 天（含当天）的出库公斤合计 —— 真实最近一周卖了什么
      {
        field: OUTBOUND_FIELD,
        as: '周销量',
        toKilogram: true,
        digits: 2,
        windowDays: 7,
        windowDateField: DAY_FIELD,
      },
      { as: '订单总数', agg: 'rows' }, // 1 行 = 1 单
      { field: '做账日期', as: '动销月份', agg: 'months' }, // 最长连续月份数
      // 累计客户 = 该 SKU 的去重客户数；明细表没有客户列时整列按 0 处理（optional）
      { field: '客户', as: '累计客户', agg: 'distinct', optional: true },
      // 客户CR5率 = 销量前 5 的客户占该 SKU 总销量的比例（0~1）；明细表没有客户列时整列按 0 处理
      {
        field: '出库数量',
        as: '客户CR5率',
        agg: 'topShare',
        top: 5,
        customerField: '客户',
        digits: 4,
        optional: true,
      },
    ],
    monthlyColumns: {
      dateField: '做账日期',
      // year 留空：按数据里最新的年份统计月份
      year: null,
      columns: [
        // 月条数：出库数量 ÷ 单位换算系数（码 100 / 公斤 20），只做展示与折线图
        {
          field: '出库数量',
          as: '{月}月条数',
          divideBy: { field: '单位', map: { 码: 100, 公斤: 20 } },
          digits: 0,
        },
        // 月销量（公斤）：码 → 出库码数 ÷ 出码率；公斤 → 原值
        { field: '出库数量', as: '{月}月销量', toKilogram: true, digits: 2 },
        // 截至该月的累积销量（公斤，含往年）：跨年按月份累加，由聚合器在 finish 时派生
        {
          field: '出库数量',
          as: '{月}月累计销量',
          toKilogram: true,
          digits: 2,
          cumulativeSales: true,
        },
        // 截至该月的累积条数（含往年）：与「累积条数」同口径，按单位换算系数累加，由聚合器在 finish 时派生
        {
          field: '出库数量',
          as: '{月}月累计条数',
          divideBy: { field: '单位', map: { 码: 100, 公斤: 20 } },
          digits: 0,
          cumulativeCount: true,
        },
        // 该月订单数 = 该月有效行数（1 行 = 1 单，与订单总数同口径）
        { as: '{月}月订单数', agg: 'rows' },
        // 截至该月的累计订单数（含往年）：与「订单总数」同口径，由聚合器在 finish 时派生
        { as: '{月}月累计订单数', agg: 'rows', digits: 0, cumulativeOrders: true },
        // 该月去重客户数：明细没有「客户」列时整列 0
        { field: '客户', as: '{月}月客户数', agg: 'distinct', optional: true },
        // 截至该月的去重客户数（含往年客户）：跨月看首见月，由聚合器在 finish 时派生
        { field: '客户', as: '{月}月累计客户数', cumulativeCustomers: true, optional: true },
        // 该月销量前 5 客户占比（0~1）；当月没有销量时留空，避免折线掉到 0
        {
          field: '出库数量',
          as: '{月}月客户CR5率',
          agg: 'topShare',
          top: 5,
          customerField: '客户',
          digits: 4,
          default: null,
          optional: true,
        },
      ],
    },
  },
  {
    label: '库存结存表',
    // 导出名可能写成「库存结存表20261203」或「库存结余表」，只要含「库存」就认领
    keywords: ['库存'],
    // 新 SKU 补全用：库存结存表自带单位与树形分类（不输出到总表），新品名出现时优先用它
    metaFields: ['单位', '树形分类'],
    columns: [
      { field: '数量', as: '在仓库存' },
      // 供库位看板读取真实库存条数；老导出缺这两列时不影响主表口径
      { field: '条数', as: '在仓条数', optional: true },
      { field: '仓库', as: '库存仓库', optional: true, agg: 'concat' },
    ],
  },
  {
    label: '欠货',
    // 可选分表：不导入时按 CONFIG.columnOrder 占位，整列记 0；明细/结存/排期仍必选。
    optional: true,
    skipIncompleteKey: true, // 品名/颜色为空的行归不到 SKU，忽略
    mergeSimilarKeys: true, // 颜色尾部多符号/英文的并入基准同一 SKU
    // 基准里完全没有的欠货 SKU 也进新 SKU 候选（能否进行看单位 / 出码率，见 runCleaning）
    // 欠货数量是「数字 + 单位」混排：130 KG 原值，380 Y / 380码 按出码率折公斤。
    columns: [
      {
        field: '欠货总数量',
        fields: ['欠货总数量', '欠货数量'],
        as: '欠货',
        toKilogram: true,
        unitInValue: true,
        digits: 2,
      },
    ],
  },
  {
    // 生产排期快照：当前还压在染厂、没回货的重量。它不是在途的流水，
    // 而是「在产」这一桶的余额 —— 回货当批当天就会从快照里消失，跟着出现在库存结存表里。
    // 所以本列直接等于在途里「生产中」的部分，不需要再和回货流水相减。
    label: '生产排单',
    match: ['Scheduling'],
    // 展示与网页按文件名认领用 keywords；排期表导出常见「排期 / 排单 / productionScheduling」三种命名
    keywords: ['排期', '排单', 'Scheduling'],
    // 同名文件靠表头区分：排期快照必须有「实际胚布用量」；
    // 历史回货流水只有「回货日期 + 供应商」，没有这一列，会被表头校验直接拒绝
    skipIncompleteKey: true, // 颜色为空的行无法定位 SKU，忽略
    mergeSimilarKeys: true,
    // 基准里完全没有的新 SKU 也进新 SKU 候选（能否进行看单位 / 出码率，见 runCleaning）
    filterFields: [SCHEDULE_RETURNED_FIELD],
    rowFilter: (row) => !hasReturned(row),
    // 数据日首选：排期里最大的「下单日期」= 这份快照覆盖到的那一天（进仓日期可能是未来计划日）
    dataDateField: '下单日期',
    // 排期明细：给「生产中 → 进仓」的按行比对用（不参与总表聚合，不展示）。
    // 不读缸号；生产卡号为空时用下单日期 + 进仓日期 + 染厂 + 重量做复合键。
    detail: {
      cardNo: '生产卡号',
      orderDate: '下单日期',
      inboundDate: '进仓日期',
      factory: '染厂名称',
      weightAs: '生产中',
    },
    detailFields: ['生产卡号', '下单日期', '进仓日期', '染厂名称'],
    columns: [
      {
        field: '实际胚布用量',
        fields: SCHEDULE_WEIGHT_FIELDS,
        as: '生产中',
        toKilogram: true,
        digits: 2,
      },
    ],
  },
]

/** 输出两张表：「{按月}」展开成全部按月列 */
export const MONTHLY_TOKEN = '{按月}'

/** 输出表配置：sheet 名 + 输出文件名（脚本用）+ 列（{按月} 展开成全部按月列） */
export const OUTPUTS = [
  {
    sheet: '总表',
    file: '总表_清洗结果.xlsx',
    columns: ['唯一标识', ...CONFIG.columnOrder],
  },
  {
    sheet: '销售表',
    file: '销售表.xlsx',
    columns: [
      '唯一标识',
      '品名',
      '颜色',
      '累计客户', // 出入库明细「客户」列去重计数
      '订单总数',
      '动销月份',
      '累积条数', // 只用于判定模式与 SPU 展示
      '累积销量', // 全历史出库换算成公斤，评分「进销比」的分母
      '客户CR5率', // 出入库明细「客户」列的前 5 名销量占比（0~1）
      MONTHLY_TOKEN, // 每月：条数 + 销量（公斤）+ 订单数
    ],
  },
]

/* ================================================================
 * 二、配置规范化
 * ================================================================ */

function normalizeColumns(columns, role) {
  return (columns || []).map((column) => {
    const isText = typeof column === 'string'
    const raw = isText ? { field: column } : column
    if (raw.derive !== undefined) {
      const field = raw.as ?? raw.field
      return { ...raw, field, as: field, sourceField: null }
    }
    const field = raw.field ?? raw.as
    const as = raw.as ?? raw.field
    // sourceField 只记录源表真实存在的列：周消耗（由月均条数换算）、订单总数（按行数统计）没有源列
    const sourceField = raw.field ?? null
    return role === 'base'
      ? { ...raw, field, as, sourceField, type: raw.type ?? 'text' }
      : { ...raw, field, as, sourceField, agg: raw.agg ?? 'sum' }
  })
}

// 月桶上限：滚动过去一年只用得到 12~13 个，留一倍余量够跨年环比与以后做同比。
const MONTH_BUCKET_LIMIT = 24

// 启用窗口长度（自然月）：参与计算的明细只取「数据月 + 往前 12 个整月」。
// 湖存 16 个月（多 3 个月当回退容差），但存档月不进聚合，否则「累积销量 / 订单 / 客户 / CR5」
// 的含义会被悄悄改成「近 16 个月」，模式还会在 30 / 10 / 3 条/月 的边界上翻档。
const ACTIVE_MONTHS = 13

/** 启用窗口：`{ activeFrom, activeTo }`，上界是数据日，下界是数据月往前 12 个整月的 1 号 */
function resolveActiveWindow(day) {
  const text = String(day ?? '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return { activeFrom: '', activeTo: '' }
  const [year, month] = text.slice(0, 7).split('-').map(Number)
  if (!Number.isFinite(year) || !Number.isFinite(month)) return { activeFrom: '', activeTo: text }
  const total = year * 12 + (month - 1) - (ACTIVE_MONTHS - 1)
  const startMonth = `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`
  return { activeFrom: `${startMonth}-01`, activeTo: text }
}

/** 按月列：模板保留 {月} 占位，读完一遍后再按数据实际覆盖范围展开成连续月桶 */
function expandMonthlyColumns(config, role) {
  if (!config) return []
  return normalizeColumns(config.columns, role).map((template) => ({
    ...template,
    monthly: true,
    monthYear: config.year ?? null,
    monthDateField: config.dateField,
  }))
}

/** 年*12+月 的连续月序号 → `YYYY-MM`（1 月是 年*12+1） */
function monthKeyOf(monthIndex) {
  const year = Math.floor((monthIndex - 1) / 12)
  const month = monthIndex - year * 12
  return `${year}-${String(month).padStart(2, '0')}`
}

function normalizeKeyFields(keyFields) {
  return (keyFields || []).map((keyField) => {
    if (typeof keyField === 'string') return { field: keyField, aliases: [] }
    return { ...keyField, aliases: keyField.aliases ?? [] }
  })
}

function normalizeSource(sourceConfig, role) {
  return {
    ...sourceConfig,
    id: sourceConfig.id ?? sourceConfig.label,
    role,
    optional: Boolean(sourceConfig.optional),
    metaFields: Array.isArray(sourceConfig.metaFields) ? sourceConfig.metaFields : [],
    match: sourceConfig.match ?? [sourceConfig.label],
    keyFields: normalizeKeyFields(sourceConfig.keyFields ?? CONFIG.keyFields),
    columns: [
      ...normalizeColumns(sourceConfig.columns, role),
      ...expandMonthlyColumns(sourceConfig.monthlyColumns, role),
    ],
  }
}

/** 合并 BASE / JOINS / 出码率，并在调用时读取，便于运行期增删分表 */
export function normalizeSources() {
  return [
    normalizeSource(BASE, 'base'),
    ...JOINS.map((config) => normalizeSource(config, 'join')),
    normalizeSource(RATES, 'lookup'),
  ]
}

/** 页面用：分表清单（名称、文件关键字、是否基准表、是否可选），与清洗配置同源 */
export function getSplitSourceRoles() {
  return normalizeSources().map((source) => ({
    id: source.id,
    label: source.label,
    isBase: source.role === 'base',
    optional: source.optional,
    role: source.role,
    // 网页与命令行的文件名认领共用 matchesSourceFileName（项写成数组 = 这些字要同时出现）
    keywords: source.keywords ?? source.match,
  }))
}

/**
 * 文件名能否认领这张分表：`keywords`（没有时退回 `match`）命中任意一项即可。
 * 一项写成数组时表示「这些字要同时出现」——真实导出的出入库明细叫「出库明细表_…」，
 * 不固定带「入」，所以按「出」+「库」同时命中来认领。
 * @param {{keywords?: Array<string|string[]>, match?: Array<string>}} source normalizeSource 产出的数据源
 * @param {string} fileName 用户选择的文件名
 * @returns {boolean}
 */
export function matchesSourceFileName(source, fileName) {
  const name = String(fileName ?? '').toLowerCase()
  const groups = source.keywords?.length ? [source.keywords, source.match] : [source.match]
  return groups.some((group) =>
    (group ?? []).some((keyword) =>
      Array.isArray(keyword)
        ? keyword.every((word) => name.includes(String(word ?? '').toLowerCase()))
        : name.includes(String(keyword ?? '').toLowerCase()),
    ),
  )
}

/* ================================================================
 * 三、字典：只读产品资料 / 出码率，供设置页单独维护清洗缓存
 * ================================================================ */

/**
 * 只读「出码率」一张表，按清洗口径产出字典行（品名 → 码/公斤）。
 * 品名为空或出码率 <= 0 的行丢掉；品名按清洗口径归一化后去重，输出仍用原文。
 * @param {{readRecords: (source: object, fields: string[], handle: Function) => Promise<void>}} options
 * @returns {Promise<Array<{品名: string, 出码率: number}>>}
 */
export async function readRatesDictionary({ readRecords } = {}) {
  if (typeof readRecords !== 'function') throw new Error('readRatesDictionary 需要传入 readRecords')
  const source = normalizeSources().find((entry) => entry.role === 'lookup')
  if (!source) return []

  const rates = new Map()
  await readRecords(source, sourceFields(source), (row) => {
    const name = textValue(row['品名'])
    const key = normalizeKeyText(name)
    const rate = toNumber(row['出码率'])
    if (key && rate > 0 && !rates.has(key)) rates.set(key, { 品名: name, 出码率: rate })
  })

  return [...rates.values()].sort((left, right) => left.品名.localeCompare(right.品名, 'zh-CN'))
}

/**
 * 只读「产品资料」一张表，按清洗口径产出字典行（只保留能换算成公斤的 SKU）。
 * rates 是品名维度的兜底出码率：产品资料没带出码率列时，用它判断「码」单位能否换算。
 * @param {{readRecords: Function, rates?: Array<{品名: string, 出码率: number}>}} options
 * @returns {Promise<Array<{品名: string, 颜色: string, 单位: string, 树形分类: string}>>}
 */
export async function buildProductDictionary({ readRecords, rates = [] } = {}) {
  if (typeof readRecords !== 'function') throw new Error('buildProductDictionary 需要传入 readRecords')
  const source = normalizeSources().find((entry) => entry.role === 'base')
  if (!source) return []

  const ratesByProduct = new Map()
  for (const entry of rates ?? []) {
    const key = normalizeKeyText(cellText(entry?.品名))
    const rate = toNumber(entry?.出码率)
    if (key && rate > 0) ratesByProduct.set(key, rate)
  }

  const builder = createBaseBuilder(source)
  await readRecords(source, sourceFields(source), (row) => {
    const key = normalizeKeyText(cellText(row['品名']) || cellText(row['产品名']))
    row['出码率'] = ratesByProduct.get(key) ?? null
    builder.add(row)
  })
  const base = builder.finish()

  return base.keys
    .map((key) => {
      const values = base.index.get(key) ?? {}
      const parts = key.split('|')
      const product = parts[0]
      const color = parts.slice(1).join('|')
      return {
        品名: product,
        颜色: color,
        单位: cellText(values['单位']) === '码' ? '码' : '公斤',
        树形分类: cellText(values['树形分类']),
      }
    })
    .sort((left, right) => {
      if (left.品名 !== right.品名) return left.品名 < right.品名 ? -1 : 1
      if (left.颜色 !== right.颜色) return left.颜色 < right.颜色 ? -1 : 1
      return 0
    })
}

/* ================================================================
 * 四、通用工具
 * ================================================================ */

/** 单元格文本：空值 → ""，其余转字符串并去除首尾空白（含全角空格） */
export function cellText(value) {
  if (value === null || value === undefined) return ''
  return String(value).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '')
}

/** 数量统一转数字：空值/非数字记 0；"130 KG"、"1,200" 这类文本取开头数字 */
function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  const text = cellText(value).replace(/,/g, '')
  if (!text) return 0
  const num = Number(text)
  if (Number.isFinite(num)) return num
  const matched = text.match(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)/)
  return matched ? Number(matched[0]) : 0
}

/** 消除浮点累加噪声 */
function round(value, digits = 6) {
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON) * factor) / factor
}

function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, '\n')
}

function textValue(value) {
  return normalizeNewlines(cellText(value))
}

/** 取唯一标识各段的值：field → aliases 中第一个非空值 */
function keyParts(row, keyFields) {
  return keyFields.map((keyField) => {
    for (const name of [keyField.field, ...keyField.aliases]) {
      const value = textValue(row[name])
      if (value) return value
    }
    return ''
  })
}

/** 生成唯一标识：各段以 | 连接；全部为空返回 ""（合计行/空行） */
function makeKey(row, keyFields) {
  const parts = keyParts(row, keyFields)
  return parts.every((part) => part === '') ? '' : parts.join('|')
}

/** 匹配用的归一化：全角转半角 + 转小写 + 去空白（输出仍用源表原文） */
function normalizeKeyText(key) {
  return key.normalize('NFKC').replace(/[\s\u3000]+/g, '').toLowerCase()
}

/** Excel 日期序列号（1900 体系）或文本日期 → 天序号，用于「最近 N 天」窗口 */
function toDaySerial(value) {
  if (value instanceof Date) {
    return Math.round(
      (Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()) - Date.UTC(1899, 11, 30)) / 86400000,
    )
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 20000) {
    return Math.floor(value)
  }
  const text = cellText(value)
  if (!text) return null
  const matched = text.match(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/)
  if (!matched) return null
  return Math.round(
    (Date.UTC(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3])) - Date.UTC(1899, 11, 30)) / 86400000,
  )
}

/** 天序号 → YYYY-MM-DD（数据日只用于显示和业务日，不参与清洗计算） */
function daySerialToDateText(serial) {
  if (!Number.isFinite(serial)) return ''
  return new Date(Date.UTC(1899, 11, 30) + serial * 86400000).toISOString().slice(0, 10)
}

const NUMERIC_AGGS = new Set([
  'sum',
  'count',
  'rows',
  'months',
  'min',
  'max',
  'distinct',
  'topShare',
])

function columnDefault(column) {
  if (column.default !== undefined) return column.default
  return NUMERIC_AGGS.has(column.agg || 'sum') ? 0 : ''
}

/** 尾部多出来的部分是否只是符号/英文（不含中文），如 "-CC"、"S"、"（H）" */
function isSuffixDecoration(text) {
  return text.length > 0 && text.length <= 6 && !/[\u4e00-\u9fff]/.test(text)
}

/** 宽松匹配：品名相同、颜色只是基准颜色尾部多出符号/英文时视为同一 SKU */
function findLooseMatch(key, base) {
  const parts = key.split('|')
  if (parts.length < 2) return null
  const candidates = base.looseIndex.get(normalizeKeyText(parts.slice(0, -1).join('|')))
  if (!candidates) return null

  const color = normalizeKeyText(parts[parts.length - 1])
  let best = null
  let ambiguous = false
  for (const candidate of candidates) {
    const tail = normalizeKeyText(candidate.tail)
    if (!tail || color === tail || !color.startsWith(tail)) continue
    if (!isSuffixDecoration(color.slice(tail.length))) continue
    if (!best || candidate.tail.length > best.tail.length) {
      best = candidate
      ambiguous = false
    } else if (candidate.tail.length === best.tail.length && candidate.key !== best.key) {
      ambiguous = true
    }
  }
  return best && !ambiguous ? best.key : null
}

/** 建立一批规范 SKU 键的匹配器：先归一化精确匹配，再按引擎同一规则处理颜色尾部装饰别名 */
export function createDataKeyResolver(keys = [], { mergeSimilarKeys = true } = {}) {
  const uniqueKeys = [
    ...new Set(
      (keys ?? [])
        .map((key) => String(key ?? '').trim())
        .filter(Boolean),
    ),
  ]
  const lookup = new Map()
  const looseIndex = new Map()
  for (const key of uniqueKeys) {
    const normalized = normalizeKeyText(key)
    if (!lookup.has(normalized)) lookup.set(normalized, key)
    const parts = key.split('|')
    if (parts.length < 2) continue
    const prefix = normalizeKeyText(parts.slice(0, -1).join('|'))
    if (!looseIndex.has(prefix)) looseIndex.set(prefix, [])
    looseIndex.get(prefix).push({ key, tail: parts[parts.length - 1] })
  }
  const base = { lookup, looseIndex }
  const cache = new Map()

  return (rawKey) => {
    const key = String(rawKey ?? '').trim()
    if (!key) return ''
    if (cache.has(key)) return cache.get(key)
    let resolved = base.lookup.get(normalizeKeyText(key)) ?? null
    if (!resolved && mergeSimilarKeys) resolved = findLooseMatch(key, base)
    const result = resolved || ''
    cache.set(key, result)
    return result
  }
}

/** 分表主键解析：先按归一化精确匹配基准，再（mergeSimilarKeys 时）尝试宽松匹配 */
function createKeyResolver(base, source) {
  const cache = new Map()

  const resolve = (rawKey) => {
    if (cache.has(rawKey)) return cache.get(rawKey)
    let resolved = base.lookup.get(normalizeKeyText(rawKey)) ?? null
    if (!resolved && source.mergeSimilarKeys) resolved = findLooseMatch(rawKey, base)
    cache.set(rawKey, resolved)
    return resolved
  }

  return { resolve }
}

/** Excel 日期序列号 → { year, month }（epoch 1899-12-30，与 Excel 一致） */
function excelSerialToYearMonth(serial) {
  const date = new Date(Date.UTC(1899, 11, 30) + serial * 86400000)
  if (Number.isNaN(date.getTime())) return null
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1 }
}

/** 解析日期单元格：支持 Excel 序列号与 "2026-02-25 / 2026年2月" 等文本 */
function toYearMonth(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 59 ? excelSerialToYearMonth(value) : null
  }
  if (value instanceof Date) return { year: value.getFullYear(), month: value.getMonth() + 1 }
  const text = cellText(value)
  if (!text) return null
  const matched = text.match(/(\d{4})\s*[-/.年]\s*(\d{1,2})/)
  if (matched) return { year: Number(matched[1]), month: Number(matched[2]) }
  const num = Number(text)
  return Number.isFinite(num) && num > 20000 ? excelSerialToYearMonth(num) : null
}

/** 最长连续月份数：月份换算成 年*12+月 后排序，取最长连号段（跨年算连续） */
function longestConsecutiveMonths(indices) {
  const list = [...indices].sort((a, b) => a - b)
  let best = 0
  let run = 0
  let prev = null
  for (const current of list) {
    run = prev !== null && current === prev + 1 ? run + 1 : 1
    if (run > best) best = run
    prev = current
  }
  return best
}

/** 按单位取换算系数（码→100、公斤→20）；未配置的单位返回 null（该 SKU 记 0） */
function resolveDivisor(divideBy, context) {
  const unit = textValue(context && context[divideBy.field])
  const factor = divideBy.map && divideBy.map[unit]
  if (Number.isFinite(factor) && factor !== 0) return factor
  return Number.isFinite(divideBy.default) && divideBy.default !== 0 ? divideBy.default : null
}

/** 列取值：`fields` 里第一个非空的值（如欠货表「欠货总数量 / 欠货数量」两种列名） */
function readFieldValue(row, column) {
  if (column.fields?.length) {
    for (const name of column.fields) {
      if (textValue(row[name]) !== '') return row[name]
    }
    return ''
  }
  return row[column.field]
}

/** 从「130 KG」「380 Y」这类单元格里取单位；返回 '' 表示没有单位（按公斤） */
const UNIT_IN_VALUE_PATTERN = /(kg|公斤|y|码|m|米|件|条)\s*$/i
const YARD_UNITS = new Set(['y', '码'])

function unitOfValue(text) {
  const matched = String(text ?? '').match(UNIT_IN_VALUE_PATTERN)
  return matched ? matched[1].toLowerCase() : ''
}

/** 数量按单位换算成公斤。kgFactor 是每 1 个库存单位对应的公斤数（码 → 1 / 出码率）。 */
export function kilogramForQuantity(value, unit, kgFactor = 0) {
  const amount = toNumber(value)
  if (!amount) return 0
  const rawUnit = textValue(unit)
  const normalizedUnit = rawUnit.toLowerCase()
  if (!rawUnit || rawUnit === '公斤' || normalizedUnit === 'kg') return amount
  if (YARD_UNITS.has(rawUnit) || YARD_UNITS.has(normalizedUnit)) {
    const factor = Number(kgFactor)
    return factor > 0 ? amount * factor : 0
  }
  return 0
}

/** 把一行数量换算成公斤：码 / Y ÷ 出码率；公斤（或没有单位）取原值；其他单位记 0 */
function toKilogram(row, column) {
  const raw = readFieldValue(row, column)
  const amount = toNumber(raw)
  if (!amount) return 0
  const unit = textValue(row['单位']) || (column.unitInValue ? unitOfValue(raw) : '')
  const rate = toNumber(row['出码率'])
  return kilogramForQuantity(amount, unit, rate > 0 ? 1 / rate : 0)
}

function initState(column) {  switch (column.agg || 'sum') {
    case 'concat':
    case 'months':
    case 'distinct':
      return new Set()
    case 'topShare':
      return new Map() // 客户 → 销量合计
    case 'count':
    case 'rows':
    case 'sum':
      return 0
    default:
      return null // min / max / first / last
  }
}

function updateState(column, state, row) {
  const agg = column.agg || 'sum'
  const value = readFieldValue(row, column)
  switch (agg) {
    case 'sum':
      // 公斤口径：码 ÷ 出码率，公斤取原值，其他单位无换算关系记 0
      if (column.toKilogram) return state + toKilogram(row, column)
      return state + toNumber(value)
    case 'count':
    case 'rows':
      return state + 1
    case 'months': {
      const month = toYearMonth(value)
      if (month) state.add(month.year * 12 + month.month)
      return state
    }
    case 'min': {
      const num = toNumber(value)
      return state === null || num < state ? num : state
    }
    case 'max': {
      const num = toNumber(value)
      return state === null || num > state ? num : state
    }
    case 'concat':
    case 'distinct': {
      const text = textValue(value)
      if (text) state.add(text)
      return state
    }
    // 按客户累加销量，供集中度取前 N 名；没有客户名的行不参与
    case 'topShare': {
      const customer = textValue(row[column.customerField])
      const amount = toNumber(value)
      if (!customer || !(amount > 0)) return state
      state.set(customer, (state.get(customer) || 0) + amount)
      return state
    }
    case 'last': {
      const text = textValue(value)
      return text ? value : state
    }
    case 'first':
    default: {
      const text = textValue(value)
      if (!text) return state
      // 数字单元格保留数字类型，避免单价等列被写成文本
      return state === null || state === '' ? (typeof value === 'number' ? value : text) : state
    }
  }
}

function finalizeState(column, state, context) {
  switch (column.agg || 'sum') {
    case 'concat':
      return [...state].join(column.separator || '、')
    case 'distinct':
      return state.size
    // 集中度：销量前 N 名客户合计 ÷ 总销量，四舍五入到 digits 位
    case 'topShare': {
      if (!state.size) return columnDefault(column)
      const amounts = [...state.values()].sort((a, b) => b - a)
      const total = amounts.reduce((sum, amount) => sum + amount, 0)
      if (!(total > 0)) return columnDefault(column)
      const top = Math.max(1, column.top ?? 5)
      const share =
        amounts.slice(0, top).reduce((sum, amount) => sum + amount, 0) / total
      return round(share, column.digits ?? 4)
    }
    case 'months':
      return longestConsecutiveMonths(state)
    case 'sum': {
      const digits = column.digits ?? 6
      if (!column.divideBy) return round(state, digits)
      const divisor = resolveDivisor(column.divideBy, context)
      return divisor === null ? 0 : round(state / divisor, digits)
    }
    case 'count':
    case 'rows':
      return state
    case 'min':
    case 'max':
      return state === null ? columnDefault(column) : round(state)
    default:
      return state === null ? columnDefault(column) : state
  }
}

/* ================================================================
 * 四、读取：按行流式解析，只保留用到的列
 * ================================================================ */

/** 数据源真正要读的列（主键、汇总列、换算依据列、日期列） */
function sourceFields(source) {
  const fields = new Set()
  for (const keyField of source.keyFields) {
    fields.add(keyField.field)
    for (const alias of keyField.aliases) fields.add(alias)
  }
  for (const column of source.columns) {
    if (column.sourceField) fields.add(column.sourceField)
    for (const name of column.fields ?? []) fields.add(name)
    if (column.customerField) fields.add(column.customerField)
    if (column.divideBy?.field) fields.add(column.divideBy.field)
    if (column.onlyUnits?.field) fields.add(column.onlyUnits.field)
    if (column.monthDateField) fields.add(column.monthDateField)
    if (column.windowDateField) fields.add(column.windowDateField)
    for (const name of column.whenFields ?? []) fields.add(name)
  }
  // 行过滤要用到的列（如排期表的「回货日期」）：不参与汇总，但必须读进来
  for (const name of source.filterFields ?? []) fields.add(name)
  // 新 SKU 补全用的元信息列（单位 / 树形分类）：只读、不输出
  for (const name of source.metaFields ?? []) fields.add(name)
  // 数据日判断列（排期「下单日期」/ 明细「做账日期」）：缺列时读到空值即可，不报错
  if (source.dataDateField) fields.add(source.dataDateField)
  // 排期明细字段（生产卡号 / 下单日期 / 进仓日期 / 染厂）：只进明细，不参与聚合
  for (const name of source.detailFields ?? []) fields.add(name)
  return [...fields]
}

/**
 * 校验表头：主键列与所有配置的取值列都必须存在，缺列直接报错，避免静默算出 0。
 * @param {object} source 规范化后的数据源
 * @param {string[]} labels 表头行的列名（已去空白）
 */
export function assertSourceHeader(source, labels) {
  const problems = missingSourceHeaderColumns(source, labels)
  if (problems.length) {
    throw new Error(
      `「${source.label}」表头缺少列：${problems.join('、')}，请确认第一行是表头且列名未改动`,
    )
  }
}

/**
 * 表头缺了哪些列：主键列 + 所有非 optional 的取值列 + 分组列。
 * 页面选文件时用它校验「文件名对、内容不对」，清洗前 `assertSourceHeader` 也走同一份判断。
 * @param {object} source 规范化后的数据源
 * @param {string[]} labels 表头行的列名（已去空白）
 * @returns {string[]} 缺失列（空数组 = 合格）
 */
export function missingSourceHeaderColumns(source, labels) {
  const present = new Set(labels.map((label) => cellText(label)).filter(Boolean))
  const missing = source.keyFields
    .filter((keyField) => ![keyField.field, ...keyField.aliases].some((name) => present.has(name)))
    .map((keyField) => keyField.field)
  const missingValueColumns = source.columns
    .filter((column) => {
      if (column.optional) return false
      // 配了 fields 的列：候选里至少有列就行（欠货表「欠货总数量 / 欠货数量」两种列名）
      if (column.fields?.length) return !column.fields.some((name) => present.has(name))
      return Boolean(column.sourceField) && !present.has(column.sourceField)
    })
    .map((column) => (column.fields?.length ? column.fields.join(' / ') : column.sourceField))
  // 分组/去重依据列（如 客户）同样校验；标记 optional 的列缺失时按 0 处理，不报错
  const missingGroupColumns = source.columns
    .filter(
      (column) => column.customerField && !column.optional && !present.has(column.customerField),
    )
    .map((column) => column.customerField)
  return [...new Set([...missing, ...missingValueColumns, ...missingGroupColumns])]
}

/**
 * 页面用：按分表角色 id 校验表头。返回缺失列（空数组 = 合格），未知角色按合格处理。
 * @param {string} roleId 分表 id（产品资料 / 出入库明细 / 库存结存表 / 欠货 / 生产排单 / rates）
 * @param {string[]} labels 表头行的列名
 * @returns {string[]}
 */
export function missingSplitTableHeader(roleId, labels) {
  const source = normalizeSources().find((entry) => entry.id === roleId)
  return source ? missingSourceHeaderColumns(source, labels) : []
}

/**
 * 把一张分表读成记录流。由调用方注入：页面用 fflate 流式解析，脚本用 SheetJS。
 * @callback readRecords
 * @param {object} source 规范化后的数据源配置
 * @param {string[]} fields 需要读取的列名（主键、汇总列、换算依据列、日期列）
 * @param {(record: object) => void} handle 每读到一行有效数据回调一次
 * @param {(ratio: number) => void} [onProgress] 解析进度（0-1）
 * @returns {Promise<{sheetName?: string}>}
 */

/* ================================================================
 * 五、汇总与关联
 * ================================================================ */

/** 基准表：按唯一标识去重，保留首次出现行 */
function createBaseBuilder(source) {
  const keys = []
  const index = new Map()
  const lookup = new Map()
  const looseIndex = new Map()
  let duplicatedRows = 0
  let skippedRows = 0
  const skippedKeys = new Set() // 字典里明确有、但换算不出公斤被剔除的（不是新 SKU）

  const add = (row) => {
    const key = makeKey(row, source.keyFields)
    if (!key) return
    if (source.rowFilter && !source.rowFilter(row)) {
      // 例如缺出码率的「码」单位 SKU：无法换算成公斤，直接从基准里剔除
      skippedRows += 1
      skippedKeys.add(normalizeKeyText(key))
      return
    }
    if (index.has(key)) {
      duplicatedRows += 1
      return
    }
    const normalized = normalizeKeyText(key)
    if (!lookup.has(normalized)) lookup.set(normalized, key)

    const values = {}
    for (const column of source.columns) {
      if (column.derive) {
        values[column.as] = cellText(column.derive({ key, values }))
        continue
      }
      values[column.as] =
        column.type === 'number' ? toNumber(row[column.field]) : textValue(row[column.field])
    }
    index.set(key, values)
    keys.push(key)
  }

  const finish = () => {
    for (const key of keys) {
      const parts = key.split('|')
      if (parts.length < 2) continue
      const prefix = normalizeKeyText(parts.slice(0, -1).join('|'))
      if (!looseIndex.has(prefix)) looseIndex.set(prefix, [])
      looseIndex.get(prefix).push({ key, tail: parts[parts.length - 1] })
    }
    return { keys, index, lookup, looseIndex, duplicatedRows, skippedRows, skippedKeys }
  }

  return { add, finish }
}

/** 按月累计列：累计销量（公斤）/ 累计条数 / 累计订单，值由 cumulativeRowValue 决定 */
function isCumulativeValueColumn(column) {
  return Boolean(column.cumulativeSales || column.cumulativeCount || column.cumulativeOrders)
}

/** 按月累计的口径：同口径的 12 个月共用一个累加器 */
function cumulativeKind(column) {
  if (column.cumulativeSales) return 'sales'
  if (column.cumulativeCount) return 'count'
  if (column.cumulativeOrders) return 'orders'
  return ''
}

/** 一行给累计列贡献多少：销量按公斤、条数按原始出库数量、订单按 1 单 */
function cumulativeRowValue(column, row) {
  if (column.cumulativeOrders) return 1
  if (column.cumulativeCount) return toNumber(row[column.field])
  return toKilogram(row, column)
}

/** 分表：按唯一标识分组汇总 */
function createAggregator(source, base) {
  const resolver = createKeyResolver(base, source)
  // 累计客户按月列要跨月看客户首见月，finish 时再派生
  const cumulativeCustomerColumns = source.columns.filter((column) => column.cumulativeCustomers)
  // 其余按月累计列（销量 / 条数 / 订单）同理：跨年攒值，finish 时扣掉「本月之后」再换算
  const cumulativeColumns = source.columns.filter(isCumulativeValueColumn)
  const cumulativeKinds = [...new Set(cumulativeColumns.map(cumulativeKind))]
  const cumulativeSample = new Map(
    cumulativeColumns.map((column) => [cumulativeKind(column), column]),
  )
  const stateColumns = source.columns.filter(
    (column) =>
      !column.divideFrom &&
      !column.cumulativeCustomers &&
      !isCumulativeValueColumn(column) &&
      // 窗口列（近 N 天合计）单独按日分桶，不走普通汇总
      !(column.windowDays > 0),
  )
  const divideFields = [
    ...new Set(source.columns.filter((column) => column.divideBy).map((column) => column.divideBy.field)),
  ]
  // 按月列与普通列分开累积：月份列按「年*12+月」分桶，读完一遍再按数据覆盖范围展开，
  // 这样不必为了确定年份先把整表再扫一遍（出入库明细约 38 万行，省掉一半解析）。
  const plainColumns = stateColumns.filter((column) => !column.monthly)
  const monthlyTemplates = stateColumns.filter((column) => column.monthly)
  const states = new Map() // key → 普通列状态
  const monthlyStates = new Map() // key → Map(月序号 → 按月列状态)
  // 数据实际覆盖的月份范围（由出入库明细的出库行决定），决定输出哪些月桶
  const seenMonths = new Set()
  let minMonth = null
  let maxMonth = null
  const customerFirstMonths = new Map() // key → Map(客户 → 首见月索引 年*12+月)
  const cumulativeTotals = new Map() // `${口径}|${key}` → 全历史值（逐行累加，末月与卡片同值）
  const cumulativeByMonth = new Map() // `${口径}|${key}` → Map(月索引 年*12+月 → 值)
  const contexts = new Map() // key → { 换算依据列名: 值 }，供 divideBy 使用
  // 新 SKU 补全用：新 SKU 的单位 / 树形分类元信息只从当前文件行收集（不拿明细湖回放的旧行当新 SKU）
  const metaFields = Array.isArray(source.metaFields) ? source.metaFields : []
  const metaByKey = new Map() // key → { 单位, 树形分类 }
  const fileKeys = new Set() // 本次文件行出现过的 key（回放湖行不计）
  // 窗口列（近 N 天合计）：按日分桶，finish 时再按「数据里最后一天」取窗口
  const windowColumns = source.columns.filter((column) => column.windowDays > 0)
  const windowValues = new Map() // `${as}|${key}` → Map(天序号 → 值)
  const seenDays = new Set()
  const monthlyDateField = source.monthlyColumns?.dateField ?? null
  const fixedMonthlyYear = source.monthlyColumns?.year ?? null
  let incompleteRows = 0
  // 这份分表里出现过的最大日期：排期优先用「下单日期」，明细用「做账日期」
  let dataDay = null
  // 排期明细：按行保留批次身份，供导入后的「生产中 → 进仓 / 进入生产」按行比对
  const detailConfig = source.detail ?? null
  const detailWeightColumn = detailConfig
    ? source.columns.find((column) => column.as === detailConfig.weightAs)
    : null
  const details = []

  // 列级放行：列上有 when 就用它，否则用数据源的 defaultWhen。
  // 出入库明细靠这个把「入库行」挡在销量 / 订单 / 客户 / 月份之外，只让入库列通过。
  const columnAllowed = (column, row) => {
    const gate = column.when ?? source.defaultWhen
    return !gate || gate(row)
  }

  const add = (row, fromFile = false) => {
    if (source.dataDateField) {
      const day = toDaySerial(row[source.dataDateField])
      if (day !== null && (dataDay === null || day > dataDay)) dataDay = day
    }
    if (source.rowFilter && !source.rowFilter(row)) return
    const parts = keyParts(row, source.keyFields)
    if (parts.every((part) => part === '')) return // 合计行 / 空行
    if (source.skipIncompleteKey && parts.some((part) => part === '')) {
      incompleteRows += 1 // 例如颜色为空，无法定位到 SKU，按配置忽略
      return
    }

    const rawKey = parts.join('|')
    const key = resolver.resolve(rawKey) || rawKey // 已对上基准的用基准标识归集

    if (fromFile) fileKeys.add(key)
    if (metaFields.length) {
      let meta = metaByKey.get(key)
      if (!meta) {
        meta = {}
        metaByKey.set(key, meta)
      }
      for (const name of metaFields) {
        if (!meta[name]) meta[name] = textValue(row[name])
      }
    }

    if (detailConfig) {
      const weightKg = detailWeightColumn ? round(toKilogram(row, detailWeightColumn), 2) : 0
      if (weightKg > 0) {
        details.push({
          skuId: key,
          cardNo: cellText(row[detailConfig.cardNo]),
          orderDate: cellText(row[detailConfig.orderDate]),
          inboundDate: cellText(row[detailConfig.inboundDate]),
          factory: cellText(row[detailConfig.factory]),
          weightKg,
          seq: details.length,
        })
      }
    }

    if (plainColumns.length) {
      let current = states.get(key)
      if (!current) {
        current = plainColumns.map((column) => initState(column))
        states.set(key, current)
      }
      plainColumns.forEach((column, i) => {
        if (column.onlyUnits && !column.onlyUnits.include.includes(textValue(row[column.onlyUnits.field]))) {
          return
        }
        if (!columnAllowed(column, row)) return
        current[i] = updateState(column, current[i], row)
      })
    }

    const parsedMonth = monthlyDateField ? toYearMonth(row[monthlyDateField]) : null

    // 按月列：跨年按「年*12+月」分桶，finish 时再按数据覆盖范围展开成连续月桶
    if (parsedMonth && (monthlyTemplates.length || cumulativeCustomerColumns.length)) {
      if (fixedMonthlyYear === null || parsedMonth.year === fixedMonthlyYear) {
        const monthIndex = parsedMonth.year * 12 + parsedMonth.month
        if (monthlyTemplates.length) {
          seenMonths.add(monthIndex)
          if (minMonth === null || monthIndex < minMonth) minMonth = monthIndex
          if (maxMonth === null || monthIndex > maxMonth) maxMonth = monthIndex
        }
        let perKey = monthlyStates.get(key)
        if (!perKey) {
          perKey = new Map()
          monthlyStates.set(key, perKey)
        }
        let current = perKey.get(monthIndex)
        if (!current) {
          current = monthlyTemplates.map((column) => initState(column))
          perKey.set(monthIndex, current)
        }
        monthlyTemplates.forEach((column, i) => {
          if (column.onlyUnits && !column.onlyUnits.include.includes(textValue(row[column.onlyUnits.field]))) {
            return
          }
          if (!columnAllowed(column, row)) return
          current[i] = updateState(column, current[i], row)
        })
      }
    }

    // 客户首见月要跨年看（累计客户数含往年客户），所以不受上面「只统计最新一年」的限制
    if (
      cumulativeCustomerColumns.length &&
      parsedMonth &&
      columnAllowed(cumulativeCustomerColumns[0], row)
    ) {
      const customer = textValue(row[cumulativeCustomerColumns[0].field])
      if (customer) {
        let firstMonths = customerFirstMonths.get(key)
        if (!firstMonths) {
          firstMonths = new Map()
          customerFirstMonths.set(key, firstMonths)
        }
        const monthIndex = parsedMonth.year * 12 + parsedMonth.month
        const seen = firstMonths.get(customer)
        if (seen === undefined || monthIndex < seen) firstMonths.set(customer, monthIndex)
      }
    }

    // 累计销量 / 条数 / 订单都要含往年：按行顺序攒全历史总量（与卡片同一次累加），
    // 再按月攒一份，finish 时用「全历史 − 本月之后」得出截至当月，末月必然等于卡片值
    for (const kind of cumulativeKinds) {
      const sample = cumulativeSample.get(kind)
      if (!columnAllowed(sample, row)) continue
      const value = cumulativeRowValue(sample, row)
      const id = `${kind}|${key}`
      cumulativeTotals.set(id, (cumulativeTotals.get(id) || 0) + value)
      if (!parsedMonth || value === 0) continue
      let byMonth = cumulativeByMonth.get(id)
      if (!byMonth) {
        byMonth = new Map()
        cumulativeByMonth.set(id, byMonth)
      }
      const monthIndex = parsedMonth.year * 12 + parsedMonth.month
      byMonth.set(monthIndex, (byMonth.get(monthIndex) || 0) + value)
    }

    if (divideFields.length) {
      let context = contexts.get(key)
      if (!context) {
        context = {}
        contexts.set(key, context)
      }
      for (const name of divideFields) {
        if (!context[name]) context[name] = textValue(row[name]) // 同一 SKU 取第一个非空单位
      }
    }

    // 窗口列：按「这一行发生在哪天」分桶，finish 时按源表最后一天往前取 N 天
    if (windowColumns.length) {
      for (const column of windowColumns) {
        const day = toDaySerial(row[column.windowDateField])
        if (day === null) continue
        seenDays.add(day)
        if (!columnAllowed(column, row)) continue
        const amount = toKilogram(row, column)
        if (!amount) continue
        const id = `${column.as}|${key}`
        let buckets = windowValues.get(id)
        if (!buckets) {
          buckets = new Map()
          windowValues.set(id, buckets)
        }
        buckets.set(day, (buckets.get(day) || 0) + amount)
      }
    }
  }

  // 输出的月桶范围：从「数据覆盖的最早月」到「最晚月」，最多 24 个（超过按最晚月往前截）
  const resolveMonthRange = () => {
    if (!monthlyTemplates.length || maxMonth === null) return null
    const earliest = minMonth ?? maxMonth
    const from = Math.max(earliest, maxMonth - (MONTH_BUCKET_LIMIT - 1))
    return { from, to: maxMonth }
  }

  // 把按月模板展开成「每月 × 每个模板」的输出列（as 里的 {月} 换成 YYYY-MM）
  const expandMonthColumns = (templates, range) => {
    if (!range) return []
    const expanded = []
    for (let monthIndex = range.from; monthIndex <= range.to; monthIndex += 1) {
      const monthKey = monthKeyOf(monthIndex)
      templates.forEach((template, templateIndex) => {
        expanded.push({
          ...template,
          as: template.as.split('{月}').join(monthKey),
          monthIndex,
          templateIndex,
        })
      })
    }
    return expanded
  }

  const finish = () => {
    const monthRange = resolveMonthRange()
    const monthlyColumns = expandMonthColumns(monthlyTemplates, monthRange)
    const monthCumulativeColumns = expandMonthColumns(cumulativeColumns, monthRange)
    const monthCumulativeCustomerColumns = expandMonthColumns(
      cumulativeCustomerColumns,
      monthRange,
    )
    const salesRange = monthRange
      ? {
          from: monthKeyOf(monthRange.from),
          to: monthKeyOf(monthRange.to),
          months: monthRange.to - monthRange.from + 1,
        }
      : null
    // 窗口截止日 = 该分表里出现过的最大日期（不用「今天」：导出是截止昨天，也可能是历史数据）
    let windowEnd = null
    for (const day of seenDays) {
      if (windowEnd === null || day > windowEnd) windowEnd = day
    }
    const summary = new Map()
    const keys = new Set(states.keys())
    for (const key of monthlyStates.keys()) keys.add(key)
    for (const key of keys) {
      const values = {}
      const plain = states.get(key)
      plainColumns.forEach((column, i) => {
        values[column.as] = finalizeState(
          column,
          plain ? plain[i] : initState(column),
          contexts.get(key),
        )
      })
      if (monthlyColumns.length) {
        const monthly = monthlyStates.get(key)
        for (const column of monthlyColumns) {
          const monthlyState = monthly?.get(column.monthIndex)
          values[column.as] = finalizeState(
            column,
            monthlyState ? monthlyState[column.templateIndex] : initState(column),
            contexts.get(key),
          )
        }
      }
      // 累计客户数：首见月 ≤ 当月即计入；往年客户在最早的月桶就已算进来，末月与「累计客户」一致
      for (const column of monthCumulativeCustomerColumns) {
        const firstMonths = customerFirstMonths.get(key)
        let count = 0
        if (firstMonths) {
          for (const seen of firstMonths.values()) {
            if (seen <= column.monthIndex) count += 1
          }
        }
        values[column.as] = count
      }
      // 累计销量 / 条数 / 订单：全历史总量扣掉「当月之后」的月份，再按各自口径换算；
      // 末月扣不到任何月份，与卡片的全历史值（累积销量 / 累积条数 / 订单总数）必定一致
      for (const column of monthCumulativeColumns) {
        const id = `${cumulativeKind(column)}|${key}`
        const byMonth = cumulativeByMonth.get(id)
        let future = 0
        if (byMonth) {
          for (const [monthIndex, value] of byMonth) {
            if (monthIndex > column.monthIndex) future += value
          }
        }
        // 没有可解析的月份时（整表日期异常）沿用旧口径：按月列一律 0
        const total = monthRange ? (cumulativeTotals.get(id) ?? 0) : 0
        const divisor = column.divideBy
          ? resolveDivisor(column.divideBy, contexts.get(key))
          : 1
        values[column.as] =
          divisor === null ? 0 : round((total - future) / divisor, column.digits ?? 2)
      }
      // 由同表其它列换算出来的列（如 月均销量 = 累积销量 ÷ 动销月份）
      for (const column of source.columns) {
        if (!column.divideFrom) continue
        const from = Number(values[column.divideFrom.column]) || 0
        const byColumn = column.divideFrom.byColumn
        const by = byColumn ? Number(values[byColumn]) || 0 : Number(column.divideFrom.by)
        values[column.as] = by ? round(from / by, column.digits ?? 6) : 0
      }
      // 窗口列（周销量 / 周转入）：数据最后一天往前 N 天（含当天）的合计
      for (const column of windowColumns) {
        const buckets = windowValues.get(`${column.as}|${key}`)
        let total = 0
        if (buckets && windowEnd !== null) {
          const from = windowEnd - (column.windowDays - 1)
          for (const [day, amount] of buckets) {
            if (day >= from && day <= windowEnd) total += amount
          }
        }
        values[column.as] = round(total, column.digits ?? 2)
      }
      summary.set(key, values)
    }
    return {
      summary,
      incompleteRows,
      monthlyColumns,
      monthCumulativeColumns,
      monthCumulativeCustomerColumns,
      salesRange,
      dataDay,
      details,
      meta: metaByKey,
      fileKeys,
    }
  }

  return { add, finish }
}

/**
 * 以基准表为全集左连接所有分表；新 SKU（基准外、本次分表里出现且可换算公斤）追加为最后的新行。
 * newSkuExtras = [{ key, values: { 单位, 树形分类, 出码率 } }]（由 runCleaning 判定可换算的候选）。
 */
function joinSources(base, baseColumns, joins, columnOrder, newSkuExtras = []) {
  const joinColumn = new Map() // 列名 → { entry, column }
  const summaryOf = new Map() // entry → 汇总结果
  for (const { entry, summary, monthlyColumns } of joins) {
    summaryOf.set(entry, summary)
    for (const column of entry.source.columns) {
      // 按月模板的 as 还带 {月} 占位，真正的输出列在 monthlyColumns 里
      if (column.monthly) continue
      joinColumn.set(column.as, { entry, column })
    }
    for (const column of monthlyColumns ?? []) joinColumn.set(column.as, { entry, column })
  }

  const buildLine = (key, baseValues, lookup) => {
    const line = [key]
    for (const name of columnOrder) {
      if (Object.prototype.hasOwnProperty.call(baseValues, name)) {
        line.push(baseValues[name])
        continue
      }
      const target = joinColumn.get(name)
      if (!target) {
        line.push(0) // 该列暂时没有数据源
        continue
      }
      const values = lookup(target, name)
      line.push(values === undefined ? columnDefault(target.column) : values)
    }
    return line
  }

  const rows = []
  for (const key of base.keys) {
    const baseValues = base.index.get(key)
    rows.push(
      buildLine(key, baseValues, (target, name) => {
        const values = summaryOf.get(target.entry).get(key)
        return values ? values[name] : undefined
      }),
    )
  }

  // 基准里没有的新 SKU：可换算公斤的由 runCleaning 判定后传入，追加为最后的新行。
  const normalizedValues = new Map() // entry → Map(归一化标识 → 汇总值)
  for (const { entry, summary } of joins) {
    const map = new Map()
    for (const [key, values] of summary) map.set(normalizeKeyText(key), values)
    normalizedValues.set(entry, map)
  }

  for (const extra of newSkuExtras) {
    const key = extra.key
    const normalized = normalizeKeyText(key)
    const parts = key.split('|')
    const baseValues = {}
    for (const column of baseColumns) {
      if (column.derive) {
        baseValues[column.as] = textValue(column.derive({ key, values: baseValues }))
        continue
      }
      if (Object.prototype.hasOwnProperty.call(extra.values, column.as)) {
        baseValues[column.as] = extra.values[column.as]
        continue
      }
      // 基准列若是主键的一部分（品名/颜色），用候选里的原文
      const index = CONFIG.keyFields.findIndex(
        (keyField) => keyField.field === column.as || (keyField.aliases ?? []).includes(column.as),
      )
      baseValues[column.as] =
        index >= 0 ? textValue(parts[index]) : column.type === 'number' ? 0 : ''
    }
    rows.push(
      buildLine(key, baseValues, (target, name) => {
        const values = normalizedValues.get(target.entry)?.get(normalized)
        return values ? values[name] : undefined
      }),
    )
  }

  return rows
}

/* ================================================================
 * 六、主流程
 * ================================================================ */

function clampRatio(value) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

/** 系统日 → 天序号。只用于「排期说明不了日期」时的兜底，业务日仍只由数据日推导。 */
function todayDaySerial() {
  return toDaySerial(new Date())
}

/**
 * 出入库明细可用的最后一天（= 数据日上限）。
 *
 * 排期 / 库存结存都只到「昨天 23:59」，而明细导出的最后一天永远是「导出那一刻」——
 * 早上 10 点导，当天那几个小时的流水会一起带进来（实测 12-03 只有 73 行，正常一天 1,987 行）。
 * 这种半成品天会让周销量 / 当月桶偏低、把日历上的「昨天」误标成已导入，所以一律剔除：
 * 上限取排期「下单日期」最大值；它晚于系统日（排期里出现今天 / 未来的安排）时收紧到「系统日 − 1」，
 * 排期缺「下单日期」列时直接取「系统日 − 1」——今天永远不算完整的一天。
 *
 * @see docs/specs/销售明细湖.md 口径 5
 */
function resolveLedgerCutoff(scheduleDay, todaySerial) {
  const yesterday = todaySerial - 1
  const hasSchedule = Number.isFinite(scheduleDay) && scheduleDay > 0
  const serial = hasSchedule ? Math.min(scheduleDay, yesterday) : yesterday
  return {
    day: daySerialToDateText(serial),
    fromSchedule: hasSchedule,
    // 排期说有今天 / 未来的安排 → 明细被收紧到昨天，界面据此提示一句
    cappedByToday: hasSchedule && scheduleDay > yesterday,
  }
}

/**
 * 执行一次分表清洗，返回总表与销售表（含表头的数据行）。
 * @param {object} options
 * @param {readRecords} options.readRecords 读取一张分表为记录流（页面用流式解析，脚本用 SheetJS）
 * @param {(progress: {percent: number, sourceId: string, sourcePercent: number, message: string}) => void} [options.onProgress]
 *   percent 是整轮清洗的进度；sourceId / sourcePercent 是当前这张分表自己的进度，供界面按行显示进度条
 * @param {{collect?: Function, replay?: Function}} [options.ledger]
 *   销售明细湖适配器。给了就接管「出入库明细」：先收本次文件的行，再把湖里其余天回放进来。
 *   `collect(row, day)` 收到的是已注入出码率的原样行；`replay({ skipDays, handle })` 负责吐历史行。
 * @returns {Promise<{tables: Record<string, {columns: string[], rows: Array<Array>}>, stats: object}>}
 */
export async function runCleaning({ readRecords, onProgress, ledger } = {}) {
  if (typeof readRecords !== 'function') throw new Error('runCleaning 需要传入 readRecords')
  const sources = normalizeSources()
  const baseSource = sources.find((source) => source.role === 'base')
  const lookupSourcesList = sources.filter((source) => source.role === 'lookup')
  // 出入库明细排最后：它是唯一的大表，而且要先从排期（小表）算出数据日上限，才知道该读到哪天。
  const joinSourcesList = [
    ...sources.filter((source) => source.role === 'join' && !source.ledger),
    ...sources.filter((source) => source.role === 'join' && source.ledger),
  ]
  const totalSteps = sources.length
  let step = 0

  const report = (source, ratio, message) =>
    onProgress?.({
      percent: Math.round(Math.min(1, (step + clampRatio(ratio)) / totalSteps) * 100),
      sourceId: source?.id ?? '',
      sourcePercent: Math.round(clampRatio(ratio) * 100),
      message,
    })

  // 0. 出码率（可选）：品名 → 码/公斤。缺失时所有「码」单位的重量类字段记 0
  const ratesByProduct = new Map()
  for (const source of lookupSourcesList) {
    await readRecords(
      source,
      sourceFields(source),
      (row) => {
        const name = normalizeKeyText(cellText(row['品名']))
        const rate = toNumber(row['出码率'])
        if (name && rate > 0) ratesByProduct.set(name, rate)
      },
      (ratio) => report(source, ratio, `读取 ${source.label}`),
    )
    step += 1
  }

  // 读表时按品名注入出码率：产品资料与出入库明细都要用它把「码」换算成公斤。
  // 明细湖回放也走这一份，否则湖里那些没有出码率的行会让「码」单位 SKU 的销量全变 0。
  const injectRate = (row) => {
    const name = normalizeKeyText(cellText(row['品名']) || cellText(row['产品名']))
    row['出码率'] = ratesByProduct.get(name) ?? null
    return row
  }

  const readWithRate = (source, fields, handle, onProgressOfSource) => {
    if (source.role === 'lookup') return readRecords(source, fields, handle, onProgressOfSource)
    return readRecords(
      source,
      fields,
      (row) => handle(injectRate(row)),
      onProgressOfSource,
    )
  }

  // 1. 基准表：决定总表的行集合
  const baseBuilder = createBaseBuilder(baseSource)
  await readWithRate(
    baseSource,
    sourceFields(baseSource),
    baseBuilder.add,
    (ratio) => report(baseSource, ratio, `读取 ${baseSource.label}`),
  )
  const base = baseBuilder.finish()
  step += 1

  // 品名维度的字典兜底：新 SKU 没写单位 / 树形分类时（新颜色场景）继承同品名已有字典行。
  const baseByProduct = new Map()
  for (const key of base.keys) {
    const nameKey = normalizeKeyText(key.split('|')[0])
    let entry = baseByProduct.get(nameKey)
    if (!entry) {
      entry = { unit: '', treeCategory: '' }
      baseByProduct.set(nameKey, entry)
    }
    const values = base.index.get(key) ?? {}
    if (!entry.unit) entry.unit = cellText(values['单位'])
    if (!entry.treeCategory) entry.treeCategory = cellText(values['树形分类'])
  }

  // 2. 分表：逐张按唯一标识汇总（单次读取；按月列的统计年份在汇总完成时取最新一年）
  const joins = []
  const joinStats = []
  // 基准外的新 SKU 候选：归一化标识 → { key, product, color, unit, treeCategory, inLedger }
  const newSkuCandidates = new Map()
  const dataDays = new Map()
  // 销售窗口（由出入库明细的出库行决定）：界面据此判断「不足一年」，计算据此取基准月
  let salesRange = null
  // 排期明细：只由带 detail 配置的分表产出（当前是生产排单），用于导入后的按行比对
  let productionRows = []
  // 明细湖：本次文件覆盖了哪些业务日（YYYY-MM-DD，升序）
  let ledgerDays = []
  // 明细的数据日上限，以及被剔除的半成品天（界面据此提示「已跳过今天 N 行」）
  let ledgerCutoff = null
  // 启用窗口（参与计算的明细区间）：数据日上限确定后就能算，有湖 / 没湖都一样过滤
  let ledgerWindow = null
  for (const source of joinSourcesList) {
    const aggregator = createAggregator(source, base)
    const ledgered = Boolean(source.ledger && ledger?.collect && ledger?.replay)
    const collectedDays = new Set()

    if (source.ledger) {
      const cutoff = resolveLedgerCutoff(dataDays.get('生产排单'), todayDaySerial())
      const window = resolveActiveWindow(cutoff.day)
      const droppedDays = new Set()
      let droppedRows = 0
      let archivedRows = 0
      // 统一的「数据日上限 + 启用窗口」过滤：晚于数据日的丢掉，早于启用窗口的只存档不聚合。
      // 没接湖（命令行 clean-merge）走同一套，否则网页和命令行会算出两套数。
      const accept = (row) => {
        const day = daySerialToDateText(toDaySerial(row[DAY_FIELD]))
        if (!day) return true
        if (day > cutoff.day) {
          droppedRows += 1
          droppedDays.add(day)
          return false
        }
        if (window.activeFrom && day < window.activeFrom) {
          archivedRows += 1
          return false
        }
        return true
      }
      // 先读本次文件：一边收进湖、一边照常汇总。日期集用于回放时跳过，避免同一天算两遍。
      await readWithRate(
        source,
        sourceFields(source),
        (row) => {
          const day = daySerialToDateText(toDaySerial(row[DAY_FIELD]))
          if (day && day <= cutoff.day) {
            collectedDays.add(day)
            ledgered && ledger.collect(row, day)
          }
          if (accept(row)) aggregator.add(row, true)
        },
        (ratio) => report(source, ratio, `汇总 ${source.label}`),
      )
      if (ledgered) {
        // 再把湖里其余天回放进来；回放同样要注入出码率，口径才与「一次读一整年」完全一致。
        // maxDay：过去按旧口径进过湖的半成品天不回放；minDay：启用窗口前的存档天不回放。
        await ledger.replay({
          skipDays: collectedDays,
          maxDay: cutoff.day,
          minDay: window.activeFrom,
          handle: (row) => aggregator.add(injectRate(row)),
          onProgress: (ratio) => report(source, ratio, `回放明细湖 ${source.label}`),
        })
        ledgerDays = [...collectedDays].sort()
        ledgerCutoff = {
          day: cutoff.day,
          fromSchedule: cutoff.fromSchedule,
          cappedByToday: cutoff.cappedByToday,
          droppedRows,
          droppedDays: [...droppedDays].sort(),
        }
      }
      ledgerWindow = {
        activeFrom: window.activeFrom,
        activeTo: window.activeTo,
        archivedRows,
      }
    } else {
      await readWithRate(
        source,
        sourceFields(source),
        (row) => aggregator.add(row, true),
        (ratio) => report(source, ratio, `汇总 ${source.label}`),
      )
    }

    const result = aggregator.finish()
    if (source.detail) productionRows = result.details
    dataDays.set(source.label, result.dataDay)
    let unmatchedKeys = 0
    for (const key of result.summary.keys()) {
      if (!base.index.has(key)) unmatchedKeys += 1
    }
    // 新 SKU 只从本次文件行里发现（明细湖回放的旧行不算）；单位 / 树形分类从元信息列收集。
    const fileMeta = result.meta ?? null
    for (const key of result.fileKeys ?? []) {
      if (base.index.has(key)) continue
      const normalized = normalizeKeyText(key)
      if (base.skippedKeys?.has(normalized)) continue // 字典里有、只是缺出码率被剔除的，不算新 SKU
      let candidate = newSkuCandidates.get(normalized)
      if (!candidate) {
        const parts = key.split('|')
        const product = parts[0] ?? ''
        const color = parts.slice(1).join('|')
        if (!product || !color) continue // 品名 / 颜色缺一不成 SKU
        candidate = {
          key,
          product,
          color,
          unit: '',
          treeCategory: '',
          inLedger: false,
        }
        newSkuCandidates.set(normalized, candidate)
      }
      if (source.ledger) candidate.inLedger = true
      const meta = fileMeta?.get(key)
      if (meta) {
        if (!candidate.unit) candidate.unit = cellText(meta['单位'])
        if (!candidate.treeCategory) candidate.treeCategory = cellText(meta['树形分类'])
      }
    }
    const expandedMonthlyColumns = [
      ...result.monthlyColumns,
      ...result.monthCumulativeColumns,
      ...result.monthCumulativeCustomerColumns,
    ]
    joins.push({ entry: { source }, summary: result.summary, monthlyColumns: expandedMonthlyColumns })
    if (result.salesRange) salesRange = result.salesRange
    joinStats.push({
      label: source.label,
      keyCount: result.summary.size,
      incompleteRows: result.incompleteRows,
      unmatchedKeys,
      salesRange: result.salesRange,
    })
    step += 1
  }

  // 基准外的新 SKU：能换算成公斤（公斤；或码 + 品名有出码率）才追加成总表新行；
  // 码单位缺出码率 / 拿不到单位的都不进行，回传给导入提示（不写字典，留在缺出码率 / 配置板块补）。
  const newSkuExtras = []
  const newSkus = { accepted: [], missingRate: [], unknownUnit: [] }
  for (const candidate of newSkuCandidates.values()) {
    const nameKey = normalizeKeyText(candidate.product)
    const inherited = baseByProduct.get(nameKey)
    const unit = candidate.unit || inherited?.unit || ''
    const treeCategory = candidate.treeCategory || inherited?.treeCategory || ''
    const rate = ratesByProduct.get(nameKey) ?? 0
    if (unit === '公斤' || (unit === '码' && rate > 0)) {
      newSkuExtras.push({
        key: candidate.key,
        values: { 单位: unit, 树形分类: treeCategory, 出码率: rate },
      })
      newSkus.accepted.push({
        product: candidate.product,
        color: candidate.color,
        unit,
        treeCategory,
      })
    } else if (unit === '码') {
      newSkus.missingRate.push({
        product: candidate.product,
        color: candidate.color,
        treeCategory,
        inLedger: candidate.inLedger,
      })
    } else {
      newSkus.unknownUnit.push({
        product: candidate.product,
        color: candidate.color,
        inLedger: candidate.inLedger,
      })
    }
  }

  // 3. 关联成一张宽表，再按输出配置拆成总表 / 销售表
  const monthlyNames = joins.flatMap((join) => join.monthlyColumns.map((column) => column.as))
  const resolvedOutputs = OUTPUTS.map((output) => ({
    sheet: output.sheet,
    columns: output.columns.flatMap((name) => (name === MONTHLY_TOKEN ? monthlyNames : [name])),
  }))
  const columnOrder = []
  for (const name of [
    ...CONFIG.columnOrder,
    ...monthlyNames,
    ...resolvedOutputs.flatMap((output) => output.columns),
  ]) {
    if (name !== '唯一标识' && !columnOrder.includes(name)) columnOrder.push(name)
  }

  report(null, 1, '按唯一标识关联总表')
  const header = ['唯一标识', ...columnOrder]
  const lines = joinSources(base, baseSource.columns, joins, columnOrder, newSkuExtras)

  // 兜底：保证总表里每一行都能算出公斤（公斤单位或带出码率的码单位）。
  const factorAt = header.indexOf('公斤系数')
  let appendedDropped = 0
  const keptLines =
    factorAt < 0
      ? lines
      : lines.filter((line) => {
          const convertible = cellText(line[factorAt]) !== ''
          if (!convertible) appendedDropped += 1
          return convertible
        })

  const tables = {}
  for (const output of resolvedOutputs) {
    const indexes = output.columns.map((name) => {
      const at = header.indexOf(name)
      if (at < 0) throw new Error(`输出列「${name}」不存在，请检查清洗配置`)
      return at
    })
    tables[output.sheet] = {
      columns: output.columns,
      rows: keptLines.map((line) => indexes.map((at) => line[at])),
    }
  }

  // 被剔除的 SKU 都发生在基准阶段（字典内缺出码率的码单位 / 单位不支持）
  const missingRateSkuCount = base.skippedRows

  // 数据日：排期「下单日期」优先（快照覆盖到的那天），没有就退回明细「做账日期」。
  // 业务日 = 数据日 + 1，由导入流程计算，不再看系统时间。
  const dataDate = daySerialToDateText(
    dataDays.get('生产排单') ?? dataDays.get('出入库明细') ?? null,
  )
  // 销售数据截止日（只看出入库明细的「做账日期」）：近 N 个月的基准月按它定，
  // 不能用 dataDate——排期的「下单日期」可能比最后一笔销售晚。
  const salesDataDate = daySerialToDateText(dataDays.get('出入库明细') ?? null)

  return {
    tables,
    dataDate,
    salesDataDate,
    salesRange,
    productionRows,
    // 基准外的新 SKU：可换算已进总表的 / 码单位缺出码率 / 拿不到单位的（导入提示与自动写字典用）
    newSkus,
    // 本次文件覆盖的业务日（有明细湖时才非空）：导入结果与日期清单据此算「补入 / 覆盖」
    ledgerDays,
    ledgerDayCount: ledgerDays.length,
    // 数据日上限与被剔除的半成品天（没接明细湖时为 null）
    ledgerCutoff,
    // 启用窗口（参与计算的明细区间）与「本次文件里被存档、不参与计算」的行数
    ledgerWindow,
    stats: {
      rowCount: keptLines.length,
      base: {
        label: baseSource.label,
        keyCount: base.keys.length,
        duplicatedRows: base.duplicatedRows,
        // 因无法换算成公斤（缺出码率的码单位、条/件/米等）被剔除的 SKU
        skippedRows: base.skippedRows,
      },
      joins: joinStats,
      // 基准里没有、本次分表里出现且可换算公斤、被追加成新行的 SKU 数量
      appendedRows: keptLines.length - base.keys.length,
      // 追加行里因为无法换算成公斤又被剔除的数量（正常为 0：不可换算的候选不会进追加行）
      appendedDropped,
      newSkus: {
        accepted: newSkus.accepted.length,
        missingRate: newSkus.missingRate.length,
        unknownUnit: newSkus.unknownUnit.length,
      },
      // 出码率：命中品名数 + 需要换算但没有出码率的 SKU 数
      rates: { productCount: ratesByProduct.size, missingSkuCount: missingRateSkuCount },
    },
  }
}

/**
 * 只把一份出入库明细并进明细湖，不跑清洗、不动主面板。
 * 补导兜底里「没有可复用的分表快照」时用：文件不浪费（湖照常补入，下次正常导入就会回放），
 * 但页面上的数字要等下次正常导入才会变。
 * @param {object} options
 * @param {Function} options.readRecords 与 runCleaning 同签名：读一张分表的行
 * @param {{collect?: Function}} options.ledger 明细湖适配器（见 src/data/salesLedger.js）
 * @returns {Promise<{days: string[]}>} 本次文件覆盖的业务日（升序）
 */
export async function runLedgerMerge({ readRecords, ledger } = {}) {
  if (typeof readRecords !== 'function') throw new Error('runLedgerMerge 需要传入 readRecords')
  if (!ledger?.collect) throw new Error('runLedgerMerge 需要传入明细湖适配器')
  const source = normalizeSources().find((entry) => entry.ledger)
  if (!source) throw new Error('清洗配置里没有出入库明细')

  // 只有明细、没有排期，排期能说明的那一天不存在：上限直接取「昨天」，今天永远不算完整的一天。
  const cutoff = resolveLedgerCutoff(null, todayDaySerial())
  const window = resolveActiveWindow(cutoff.day)
  const days = new Set()
  const droppedDays = new Set()
  let droppedRows = 0
  let archivedRows = 0
  await readRecords(source, sourceFields(source), (row) => {
    const day = daySerialToDateText(toDaySerial(row[DAY_FIELD]))
    if (!day) return
    if (day > cutoff.day) {
      droppedRows += 1
      droppedDays.add(day)
      return
    }
    // 与 runCleaning 同一套启用窗口：更早的天只存档、不进聚合（这里连湖都不收，只并湖时它们本来也没参与计算）
    if (window.activeFrom && day < window.activeFrom) {
      archivedRows += 1
      return
    }
    days.add(day)
    ledger.collect(row, day)
  })
  return {
    days: [...days].sort(),
    cutoff: { day: cutoff.day, droppedRows, droppedDays: [...droppedDays].sort() },
    window: { activeFrom: window.activeFrom, activeTo: window.activeTo, archivedRows },
  }
}
