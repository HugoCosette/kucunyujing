import {
  buildDictionaryFromFiles,
  mergeDictionaryRows,
  mergeProductMasterRows,
} from '@/utils/cleanMerge'
import { invalidateCleaningCache, loadCleaningCache } from '@/utils/cleaningCache'
import { writeCleaningDictionaryOverride } from '@/data/cleaningDictionary'

// 字典的**增量**写入：差异对照面板用。与配置板块共用同一份写入实现（override 文档 + 失效缓存），
// 一律 merge 语义——只补这几个颜色 / 这几个品名的出码率，绝不整表替换（那会冲掉配置板块的维护）。

/**
 * @param {{ colors?: Array, rates?: Array, ratesFile?: File, sourceFiles?: string[] }} patch
 *   colors：要补进产品资料的行（品名 / 颜色 / 单位 / 树形分类）
 *   rates：要补的出码率行（品名 / 出码率）
 *   ratesFile：一份「品名 / 出码率」excel，走配置板块同一套解析
 */
export async function applyDictionaryPatch({ colors = [], rates = [], ratesFile = null, sourceFiles = [] } = {}) {
  const effective = await loadCleaningCache()
  let productMaster = Array.isArray(effective.productMaster) ? effective.productMaster : []
  let nextRates = Array.isArray(effective.rates) ? effective.rates : []

  if (ratesFile) {
    const built = await buildDictionaryFromFiles({ ratesFile, mode: 'merge' })
    productMaster = built.productMaster ?? productMaster
    nextRates = built.rates ?? nextRates
  }
  if (rates.length) nextRates = mergeDictionaryRows(nextRates, rates, '品名')
  if (colors.length) productMaster = mergeProductMasterRows(productMaster, colors)

  const before = {
    sku: (effective.productMaster ?? []).length,
    rate: (effective.rates ?? []).length,
  }
  await writeCleaningDictionaryOverride({
    productMaster,
    rates: nextRates,
    sourceFiles: sourceFiles.length ? sourceFiles : ['差异对照补齐'],
  })
  invalidateCleaningCache()
  return {
    skuCount: productMaster.length,
    rateCount: nextRates.length,
    addedSku: productMaster.length - before.sku,
    addedRate: nextRates.length - before.rate,
  }
}

/** 差异里的「新颜色」→ 产品资料行；单位与分类继承同品名 */
export function colorRowsOf(skus = []) {
  return skus.map((sku) => ({
    品名: sku.name,
    颜色: sku.color,
    单位: sku.suggestUnit || sku.unit || '公斤',
    树形分类: sku.suggestCategory ?? '',
  }))
}

/** 差异里的「新 SPU」→ 产品资料行（一个 SPU 下所有颜色） */
export function spuRowsOf(skus = [], nameKeys = []) {
  const wanted = new Set(nameKeys)
  return colorRowsOf(skus.filter((sku) => wanted.has(sku.name)))
}
