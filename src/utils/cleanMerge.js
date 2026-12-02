import {
  assertSourceHeader,
  buildProductDictionary,
  cellText,
  readRatesDictionary,
  runCleaning,
} from '@/cleaning/engine'
import { CLEANING_CACHE_ROLE_IDS, loadCleaningCache } from './cleaningCache'
import { streamSheetRows } from './xlsxStream'

// 浏览器侧的清洗入口：只负责“怎么把用户选的文件读成记录”，口径全部在 tools/cleaning/engine.mjs。
// 独立调试用的 Node 脚本（tools/cleaning/clean-merge.js）用的是同一个引擎，改口径只需改引擎。

export { getSplitSourceRoles } from '@/cleaning/engine'

// 读取一张分表：解析表头 → 校验列 → 按行回调，只取值需要的列。
async function readSourceRecords(file, source, fields, handle, onProgress) {
  const data = await file.arrayBuffer()
  const columnOf = new Map()

  return streamSheetRows(data, {
    sheet: source.sheet ?? 0,
    onHeader: (cells) => {
      cells.forEach((cell, index) => {
        const label = cellText(cell)
        if (label && !columnOf.has(label)) columnOf.set(label, index)
      })
      assertSourceHeader(source, [...columnOf.keys()])

      const wanted = []
      for (const field of fields) {
        if (columnOf.has(field)) wanted.push(columnOf.get(field))
      }
      return new Set(wanted)
    },
    onRow: ({ cells }) => {
      const row = {}
      let hasValue = false
      for (const field of fields) {
        const index = columnOf.get(field)
        const value = index === undefined ? null : cells[index] ?? null
        row[field] = value
        if (!hasValue && cellText(value) !== '') hasValue = true
      }
      if (hasValue) handle(row)
    },
    onProgress,
  })
}

// 缓存兜底：产品资料 / 出码率没选文件时，把缓存 JSON 当成记录流喂给引擎（字段名与源表一致）。
function feedCachedRows(rows, fields, handle) {
  for (const row of rows) {
    const record = {}
    let hasValue = false
    for (const field of fields) {
      const value = row[field] ?? null
      record[field] = value
      if (!hasValue && value !== null && cellText(value) !== '') hasValue = true
    }
    if (hasValue) handle(record)
  }
}

/**
 * 执行一次分表清洗，返回总表与销售表（含表头的数据行）。
 * 产品资料 / 出码率不选文件时自动使用 tools/cleaning/cache/ 下的缓存；
 * 欠货可选，不选文件时跳过该分表，总表「欠货」整列记 0。
 * @param {object} options
 * @param {Record<string, File|Blob>} options.files 按数据源 label 传入的分表文件
 * @param {(progress: {percent: number, sourceId: string, sourcePercent: number, message: string}) => void} [options.onProgress]
 * @returns {Promise<{tables: Record<string, {columns: string[], rows: Array<Array>}>, stats: object}>}
 */
export async function cleanSplitTables({ files, onProgress } = {}) {
  const needsCache = CLEANING_CACHE_ROLE_IDS.some((roleId) => !files?.[roleId])
  const cache = needsCache ? await loadCleaningCache() : null

  return runCleaning({
    onProgress,
    readRecords: (source, fields, handle, onProgressOfSource) => {
      const file = files?.[source.id]
      if (file) return readSourceRecords(file, source, fields, handle, onProgressOfSource)

      const cachedRows =
        source.role === 'base'
          ? cache?.productMaster
          : source.role === 'lookup'
            ? cache?.rates
            : null
      if (cachedRows?.length) {
        feedCachedRows(cachedRows, fields, handle)
        onProgressOfSource?.(1)
        return
      }
      // 欠货可选：没有文件、也没有缓存时直接跳过，总表按列顺序填 0。
      if (source.optional && source.role === 'join') {
        onProgressOfSource?.(1)
        return
      }
      throw new Error(`缺少「${source.label}」分表文件`)
    },
  })
}

function mergeDictionaryRows(baseRows, incomingRows, keyField) {
  const merged = new Map()
  for (const row of baseRows ?? []) {
    const key = cellText(row?.[keyField])
    if (key) merged.set(key, row)
  }
  for (const row of incomingRows ?? []) {
    const key = cellText(row?.[keyField])
    if (key) merged.set(key, row)
  }
  return [...merged.values()]
}

function mergeProductMasterRows(baseRows, incomingRows) {
  const merged = new Map()
  for (const row of baseRows ?? []) {
    const key = `${cellText(row?.品名)}|${cellText(row?.颜色)}`
    if (key !== '|') merged.set(key, row)
  }
  for (const row of incomingRows ?? []) {
    const key = `${cellText(row?.品名)}|${cellText(row?.颜色)}`
    if (key !== '|') merged.set(key, row)
  }
  return [...merged.values()]
}

/**
 * 只导入「产品资料 / 出码率」更新清洗字典，不跑分表清洗。
 * - 只选产品资料：用当前生效的出码率判断「码」单位能否换算；
 * - 只选出码率：只更新出码率，产品资料保持不动；
 * - 两个都选：产品资料按新出码率重新换算。
 * @param {{productFile?: File|Blob, ratesFile?: File|Blob, mode?: 'merge'|'replace'}} options
 * @returns {Promise<{productMaster: Array, rates: Array}>}
 */
export async function buildDictionaryFromFiles({ productFile, ratesFile, mode = 'merge' } = {}) {
  const effective = await loadCleaningCache()
  let rates = Array.isArray(effective.rates) ? effective.rates : []

  if (ratesFile) {
    const parsed = await readRatesDictionary({
      readRecords: (source, fields, handle, onProgress) =>
        readSourceRecords(ratesFile, source, fields, handle, onProgress),
    })
    rates = mode === 'replace' ? parsed : mergeDictionaryRows(rates, parsed, '品名')
  }

  let productMaster = Array.isArray(effective.productMaster) ? effective.productMaster : []
  if (productFile) {
    const built = await buildProductDictionary({
      rates,
      readRecords: (source, fields, handle, onProgress) =>
        readSourceRecords(productFile, source, fields, handle, onProgress),
    })
    productMaster = mode === 'replace' ? built : mergeProductMasterRows(productMaster, built)
  }

  return { productMaster, rates }
}
