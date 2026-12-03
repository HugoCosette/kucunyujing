import { cellText } from '@/cleaning/engine'

// 产品资料差异对照：拿明细湖里的 SKU 和「生效字典」比，只看两件事——
//   ① 湖里有、产品资料里没有的 SKU（这批货进不了总表与销售表，是整行缺失，不是销量偏低）
//   ② 其中「码」单位但出码率表里没有该品名的（即使补进产品资料，引擎也会按缺系数剔除）
// 纯函数 + 一次聚合，Worker 里跑；页面只用结果。

export const DIFF_KIND = {
  newColor: 'newColor',
  newSpuKg: 'newSpuKg',
  newSpuRate: 'newSpuRate',
  unitUnsupported: 'unitUnsupported',
}

export const DIFF_KIND_LABEL = {
  newColor: '新颜色',
  newSpuKg: '新 SPU · 公斤',
  newSpuRate: '新 SPU · 码',
  unitUnsupported: '单位不支持',
}

export const DIFF_KIND_HINT = {
  newColor: '品名已在字典，补颜色即可（单位与分类继承该 SPU）',
  newSpuKg: '新 SPU，公斤不需要出码率，补产品资料即可',
  newSpuRate: '新 SPU 且是码单位，需要人给出码率后才会进报表',
  unitUnsupported: '引擎只认码 / 公斤，给了出码率也不进报表，需改单位',
}

const KG_UNIT = '公斤'
const CODE_UNIT = '码'

/** 与引擎 normalizeKeyText 同一套：NFKC + 去空白（含全角空格）+ 小写 */
export function normalizeDiffKey(value) {
  return cellText(value).normalize('NFKC').replace(/[\s\u3000]+/g, '').toLowerCase()
}

export function diffSkuKey(name, color) {
  return `${normalizeDiffKey(name)}|${normalizeDiffKey(color)}`
}

const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100

/**
 * 湖行聚合：输入是湖里的行数组，列顺序 = SALES_LEDGER_FIELDS。
 * 入库行的「出库数量」是 0 / 空，所以数量合计天然只算出库量；行数另给 outRows（出库数量 > 0）。
 */
export function createLedgerAggregator() {
  const byKey = new Map()
  return {
    add(values) {
      if (!Array.isArray(values)) return
      const name = cellText(values[0])
      if (!name) return
      const color = cellText(values[1])
      const unit = cellText(values[2])
      const qty = Number(values[3]) || 0
      const day = cellText(values[4])
      const key = diffSkuKey(name, color)
      let entry = byKey.get(key)
      if (!entry) {
        entry = { name, color, unit, rows: 0, outRows: 0, qty: 0, days: new Set(), from: day, to: day }
        byKey.set(key, entry)
      }
      entry.rows += 1
      if (qty > 0) entry.outRows += 1
      entry.qty += qty
      if (day) {
        entry.days.add(day)
        if (!entry.from || day < entry.from) entry.from = day
        if (!entry.to || day > entry.to) entry.to = day
      }
      if (!entry.unit && unit) entry.unit = unit
    },
    finish() {
      return [...byKey.values()].map((entry) => ({
        name: entry.name,
        color: entry.color,
        unit: entry.unit,
        rows: entry.rows,
        outRows: entry.outRows,
        qty: round2(entry.qty),
        days: entry.days.size,
        from: entry.from ?? '',
        to: entry.to ?? '',
      }))
    },
  }
}

function indexDictionary({ productMaster = [], rates = [] } = {}) {
  const skuKeys = new Set()
  const colorsByName = new Map()
  const unitByName = new Map()
  const categoryByName = new Map()
  for (const row of productMaster) {
    const name = normalizeDiffKey(row?.品名)
    const color = normalizeDiffKey(row?.颜色)
    if (!name) continue
    skuKeys.add(`${name}|${color}`)
    const colors = colorsByName.get(name) ?? new Map()
    colors.set(color, cellText(row?.颜色))
    colorsByName.set(name, colors)
    if (!unitByName.has(name)) unitByName.set(name, cellText(row?.单位))
    const category = cellText(row?.树形分类)
    if (category && !categoryByName.has(name)) categoryByName.set(name, category)
  }
  const rateByName = new Map()
  for (const row of rates) {
    const name = normalizeDiffKey(row?.品名)
    const rate = Number(row?.出码率)
    if (name && rate > 0) rateByName.set(name, rate)
  }
  return { skuKeys, colorsByName, unitByName, categoryByName, rateByName }
}

function classify({ nameKnown, unit }) {
  if (nameKnown) return DIFF_KIND.newColor
  if (unit === KG_UNIT) return DIFF_KIND.newSpuKg
  if (unit === CODE_UNIT) return DIFF_KIND.newSpuRate
  return DIFF_KIND.unitUnsupported
}

/**
 * 差异本体。
 * @param {{ skus?: Array, productMaster?: Array, rates?: Array }} input
 */
export function buildDictionaryDiff({ skus = [], productMaster = [], rates = [] } = {}) {
  const dict = indexDictionary({ productMaster, rates })
  const missing = []
  for (const sku of skus) {
    const nameKey = normalizeDiffKey(sku.name)
    if (dict.skuKeys.has(`${nameKey}|${normalizeDiffKey(sku.color)}`)) continue
    const nameKnown = dict.colorsByName.has(nameKey)
    const kind = classify({ nameKnown, unit: sku.unit })
    const hasRate = dict.rateByName.has(nameKey)
    missing.push({
      ...sku,
      kind,
      kindLabel: DIFF_KIND_LABEL[kind],
      nameKnown,
      knownColorCount: nameKnown ? dict.colorsByName.get(nameKey).size : 0,
      missingRate: sku.unit === CODE_UNIT && !hasRate,
      hasRate,
      rate: dict.rateByName.get(nameKey) ?? null,
      suggestUnit: nameKnown ? dict.unitByName.get(nameKey) || sku.unit : sku.unit,
      suggestCategory: nameKnown ? dict.categoryByName.get(nameKey) || '' : '',
    })
  }
  missing.sort((left, right) => right.qty - left.qty)

  const spuMap = new Map()
  for (const sku of missing) {
    const key = normalizeDiffKey(sku.name)
    let entry = spuMap.get(key)
    if (!entry) {
      entry = {
        name: sku.name,
        kind: sku.kind,
        kindLabel: sku.kindLabel,
        unit: sku.unit,
        suggestUnit: sku.suggestUnit,
        suggestCategory: sku.suggestCategory,
        colors: 0,
        qty: 0,
        missingRate: sku.missingRate,
        hasRate: sku.hasRate,
        rate: sku.rate,
        firstDay: sku.from,
        lastDay: sku.to,
      }
      spuMap.set(key, entry)
    }
    entry.colors += 1
    entry.qty = round2(entry.qty + sku.qty)
    if (sku.from && (!entry.firstDay || sku.from < entry.firstDay)) entry.firstDay = sku.from
    if (sku.to && sku.to > entry.lastDay) entry.lastDay = sku.to
  }
  const spus = [...spuMap.values()].sort((left, right) => right.qty - left.qty)

  const kindCounts = {}
  const kindQty = {}
  for (const sku of missing) {
    kindCounts[sku.kind] = (kindCounts[sku.kind] ?? 0) + 1
    kindQty[sku.kind] = round2((kindQty[sku.kind] ?? 0) + sku.qty)
  }

  return {
    skus: missing,
    spus,
    stats: {
      lakeSkuCount: skus.length,
      dictSkuCount: dict.skuKeys.size,
      dictNameCount: dict.colorsByName.size,
      dictRateCount: dict.rateByName.size,
      diffSkuCount: missing.length,
      diffSpuCount: spus.length,
      diffQty: round2(missing.reduce((sum, sku) => sum + sku.qty, 0)),
      newColorCount: kindCounts[DIFF_KIND.newColor] ?? 0,
      newSpuKgCount: kindCounts[DIFF_KIND.newSpuKg] ?? 0,
      newSpuRateCount: kindCounts[DIFF_KIND.newSpuRate] ?? 0,
      unitUnsupportedCount: kindCounts[DIFF_KIND.unitUnsupported] ?? 0,
      newSpuRateSpuCount: spus.filter((spu) => spu.kind === DIFF_KIND.newSpuRate).length,
      missingRateSpuCount: spus.filter((spu) => spu.kind === DIFF_KIND.newSpuRate && !spu.hasRate).length,
      rateKnownSpuCount: spus.filter((spu) => spu.kind === DIFF_KIND.newSpuRate && spu.hasRate).length,
      newColorSpuCount: spus.filter((spu) => spu.kind === DIFF_KIND.newColor).length,
      missingRateSkuCount: missing.filter((sku) => sku.missingRate).length,
      kindCounts,
      kindQty,
    },
  }
}

/** 缺出码率清单（面板主视图与导出共用）：只列「码单位、产品资料里还没有」的 SPU。
 *  导出列就是回导格式（品名 / 出码率），填完可以直接选进「导入出码率 Excel」。 */
export function buildRateGapSheets(result, { systemDay = '', generatedAt = '' } = {}) {
  const gap = (result?.spus ?? []).filter((spu) => spu.kind === DIFF_KIND.newSpuRate)
  const rows = [
    ['品名', '颜色数', '出库量', '出码率'],
    ...gap.map((spu) => [spu.name, spu.colors, spu.qty, spu.rate ?? '']),
  ]
  const missing = gap.filter((spu) => !spu.hasRate).length
  const notes = [
    ['缺出码率清单'],
    ['生成时间', generatedAt],
    ['系统日', systemDay],
    ['品名数', gap.length],
    ['其中还没有出码率', missing],
    ['涉及 SKU（品名 + 颜色）', gap.reduce((sum, spu) => sum + spu.colors, 0)],
    [''],
    ['怎么用', '把「出码率」一列填上（一码等于多少米/公斤），保存后回到面板点「导入出码率 Excel」；'],
    ['', '或直接在面板里逐行填、点「应用出码率并重算」。'],
    ['说明', '码单位缺出码率时，引擎按无法换算剔除，这些 SKU 不会出现在主面板与销售表——不是销量为 0。'],
  ]
  return [
    { name: '缺出码率', rows, widths: [30, 10, 14, 12] },
    { name: '说明', rows: notes, widths: [28, 70] },
  ]
}

/** 导出三张 sheet：结构与一次性核对表一致（SKU差异 / 品名汇总 / 说明） */
export function buildDiffSheets(result, { systemDay = '', generatedAt = '' } = {}) {
  const stats = result?.stats ?? {}
  const skuRows = [
    ['品名', '颜色', '单位', '出库行数', '出库数量合计', '出现天数', '首次日期', '末次日期', '品名已在字典', '同品名已有颜色数', '缺出码率', '类型', '建议'],
    ...(result?.skus ?? []).map((sku) => [
      sku.name,
      sku.color,
      sku.unit,
      sku.outRows,
      sku.qty,
      sku.days,
      sku.from,
      sku.to,
      sku.nameKnown ? '是' : '否',
      sku.knownColorCount,
      sku.unit === CODE_UNIT ? (sku.missingRate ? '是' : '否') : '—',
      sku.kindLabel,
      DIFF_KIND_HINT[sku.kind],
    ]),
  ]
  const spuRows = [
    ['品名', '单位', '类型', '差异颜色数', '出库数量合计', '品名已在字典', '缺出码率', '首次日期', '末次日期'],
    ...(result?.spus ?? []).map((spu) => [
      spu.name,
      spu.unit,
      spu.kindLabel,
      spu.colors,
      spu.qty,
      spu.kind === DIFF_KIND.newColor ? '是' : '否',
      spu.unit === CODE_UNIT ? (spu.missingRate ? '是' : '否') : '—',
      spu.firstDay ?? '',
      spu.lastDay ?? '',
    ]),
  ]
  const notes = [
    ['产品资料差异对照'],
    ['生成时间', generatedAt],
    ['系统日', systemDay],
    ['明细湖 SKU（品名 + 颜色）', stats.lakeSkuCount ?? 0],
    ['产品资料字典', `${stats.dictSkuCount ?? 0} 条 SKU · ${stats.dictNameCount ?? 0} 个品名；出码率 ${stats.dictRateCount ?? 0} 条`],
    [''],
    ['差异 SKU 数', stats.diffSkuCount ?? 0],
    ['差异涉及品名', stats.diffSpuCount ?? 0],
    ['  新颜色（品名已在字典）', `${stats.newColorCount ?? 0} 个 SKU / ${stats.newColorSpuCount ?? 0} 个品名`],
    ['  新 SPU · 公斤', `${stats.newSpuKgCount ?? 0} 个 SKU`],
    ['  新 SPU · 待补出码率', `${stats.newSpuRateCount ?? 0} 个 SKU / ${stats.newSpuRateSpuCount ?? 0} 个品名`],
    ['  单位不支持（件 / 条 / 米）', `${stats.unitUnsupportedCount ?? 0} 个 SKU`],
    [''],
    ['说明 1', '字典里没有的 SKU 不会进总表与销售表 —— 是整行缺失，不是销量偏低。'],
    ['说明 2', '码单位缺出码率时，即使补进产品资料，引擎也会剔除，销量不会出现在报表里。'],
    ['说明 3', '「新颜色」的单位与树形分类可直接继承同品名（明细里没有跨单位的品名）。'],
    ['说明 4', '件 / 条 / 米 引擎只认码 / 公斤，改单位后才进得来。'],
  ]
  return [
    { name: 'SKU差异', rows: skuRows, widths: [18, 22, 8, 10, 14, 10, 12, 12, 14, 16, 10, 18, 44] },
    { name: '品名汇总', rows: spuRows, widths: [18, 8, 18, 12, 14, 14, 10, 12, 12] },
    { name: '说明', rows: notes, widths: [26, 60] },
  ]
}
