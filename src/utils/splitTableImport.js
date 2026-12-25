import { cleanSplitTables, getSplitSourceRoles, matchesSourceFileName, missingSplitTableHeader } from './cleanMerge'
import { CLEANING_CACHE_ROLE_IDS } from './cleaningCache'
import { analyzeSourceSheet, describeMissingColumns } from './sourceImport'
import { parseInventorySheet } from './inventoryImport'
import { attachSalesToInventory, parseSalesSheet } from './salesImport'

// 需要用户提供的分表：产品资料（基准表）与出码率可由 tools/cleaning/cache/ 缓存兜底，
// 欠货可选（不导入则总表整列记 0）；其余 3 张（出入库明细 / 库存结存表 / 生产排期快照）每次必选。
// 生产排期是「当前还没回货」的快照：回货当批当天就会从表里消失、出现在库存结存表里，
// 所以不再需要导入回货流水。
export const SPLIT_TABLE_ROLES = getSplitSourceRoles().map((role) => ({
  ...role,
  cached: CLEANING_CACHE_ROLE_IDS.includes(role.id),
}))

export const SPLIT_CLEANED_FILES = {
  total: '总表_清洗结果.xlsx',
  sales: '销售表.xlsx',
}

// 已下线的分表：老测试数据里还带着它们，选中时提示一下即可，不当作无法识别。
// 「回货明细」随着排期改成当日快照而下线 —— 货回仓当天就从快照消失，不需要流水相消。
const RETIRED_FILE_KEYWORDS = ['回货明细']

// 按文件名关键字（产品资料 / 出库明细 / 库存 / 欠货 / 排期）自动认领文件，匹配口径见引擎的 matchesSourceFileName；
// 表头读到了再校一次「这张表该有的列」（引擎的 missingSplitTableHeader）：
// 文件名对但内容不对（比如把回货表改名成 productionScheduling）不认领，归到 mismatched 让页面拒绝导入。
//
// cacheRoles：当前生效字典里**确实有数据**的缓存角色 id。字典为空时它不算数，
// 那张表要退回成必选（否则清洗到一半才报「缺少产品资料」，白等一次解析）。
export function matchSplitTableFiles(fileList, headers = null, cacheRoles = CLEANING_CACHE_ROLE_IDS) {
  const files = Array.from(fileList ?? [])
  const available = new Set(cacheRoles ?? [])
  const assigned = {}
  const unmatched = []
  const retired = []
  const mismatched = []

  const headerOf = (file) => (headers instanceof Map ? headers.get(file) ?? null : null)

  for (const file of files) {
    const name = String(file.name ?? '').toLowerCase()
    if (RETIRED_FILE_KEYWORDS.some((keyword) => name.includes(keyword))) {
      retired.push(file)
      continue
    }
    // 文件名命中了但表头不合格的第一个角色：只做提示，不认领
    let rejected = null
    const role = SPLIT_TABLE_ROLES.find((entry) => {
      if (assigned[entry.id]) return false
      if (!matchesSourceFileName(entry, file.name)) return false
      const header = headerOf(file)
      // 表头读到了才按列判断；读不到（加密 / 异常文件 / 大表没预读）就退回按文件名认领，
      // 让真正缺列的错误在清洗前的 assertSourceHeader 报出来，而不是在这里卡成「无法识别」。
      if (Array.isArray(header)) {
        const missing = missingSplitTableHeader(entry.id, header)
        if (missing.length) {
          rejected = rejected ?? { file, role: entry, missing }
          return false
        }
      }
      return true
    })
    if (!role) {
      if (rejected) mismatched.push(rejected)
      else unmatched.push(file)
      continue
    }
    assigned[role.id] = file
  }

  return {
    assigned,
    unmatched,
    retired,
    mismatched,
    missing: SPLIT_TABLE_ROLES.filter(
      (role) =>
        !role.optional &&
        !assigned[role.id] &&
        // 缓存角色只有在字典确实有数据时才算「已就绪」
        !(role.cached && available.has(role.id)),
    ),
  }
}

// 清洗结果（表头 + 数据行）转成导入流程使用的行结构，直接复用已有解析器。
function toSheetRows(columns, rows) {
  return [
    { rowNumber: 1, cells: columns },
    ...rows.map((cells, index) => ({ rowNumber: index + 2, cells })),
  ]
}

/**
 * 分表 → 清洗出总表与销售表 → 走现有导入流程解析成可写回主面板的数据。
 * @param {Record<string, File>} files 按分表 label 传入的文件（产品资料 / 出码率可缺省，缺省走缓存）
 * @param {{onProgress?: (progress: {percent: number, message: string}) => void, ledger?: object, snapshot?: Record<string, Array>}} [options]
 *   ledger 是销售明细湖适配器：给了就由引擎负责「收本次文件 + 回放湖里其余天」。
 *   snapshot 是上次导入留下的分表原始行：补导时顶上缺的「库存结存 / 欠货 / 生产排单」。
 *
 * 这里只读字典，不写字典：产品资料 / 出码率的唯一写入口是「配置板块 → 字典与出码率」。
 */
export async function runSplitTableImport(files, { onProgress, ledger, snapshot } = {}) {
  const {
    tables,
    stats,
    dataDate,
    salesDataDate,
    salesRange,
    productionRows,
    newSkus,
    ledgerDays,
    ledgerCutoff,
    sourceSnapshot,
  } = await cleanSplitTables({ files, onProgress, ledger, snapshot })

  const totalRows = toSheetRows(tables.总表.columns, tables.总表.rows)
  const salesRows = toSheetRows(tables.销售表.columns, tables.销售表.rows)

  const totalProblem = describeMissingColumns(analyzeSourceSheet(totalRows))
  if (totalProblem) throw new Error(`清洗出的总表无法导入：${totalProblem}`)
  const salesProblem = describeMissingColumns(analyzeSourceSheet(salesRows))
  if (salesProblem) throw new Error(`清洗出的销售表无法导入：${salesProblem}`)

  const inventory = {
    fileName: SPLIT_CLEANED_FILES.total,
    sheetName: '总表',
    ...parseInventorySheet(totalRows),
  }
  const parsedSales = {
    fileName: SPLIT_CLEANED_FILES.sales,
    sheetName: '销售表',
    // 旧销售表没有年份，用本次数据日补；新表头自带 YYYY-MM，不受影响
    ...parseSalesSheet(salesRows, { fallbackYear: String(dataDate ?? '') }),
  }
  const sales = {
    ...parsedSales,
    merge: attachSalesToInventory(parsedSales.rows, inventory.items),
  }

  onProgress?.({ percent: 100, sourceId: '', sourcePercent: 100, message: '清洗完成' })

  return {
    inventory,
    sales,
    dataDate: dataDate ?? '',
    salesDataDate: salesDataDate ?? '',
    salesRange: salesRange ?? null,
    productionRows: Array.isArray(productionRows) ? productionRows : [],
    // 基准外的新 SKU：accepted（已进总表）/ missingRate（码单位缺出码率）/ unknownUnit（无单位）
    newSkus: newSkus ?? null,
    // 本次出入库明细覆盖的业务日（有明细湖时才有值），导入结果据此提示「补入 / 覆盖」
    ledgerDays: Array.isArray(ledgerDays) ? ledgerDays : [],
    // 明细的数据日上限与被剔除的「当天半成品」行数（导入结果提示用；不接湖时为 null）
    ledgerCutoff: ledgerCutoff ?? null,
    // 「库存结存 / 欠货 / 生产排单」的原始行：正常导入成功后留一份给补导用
    sourceSnapshot: sourceSnapshot ?? null,
    // 清洗统计：missingSkuCount（码单位但缺出码率、被剔除的 SKU 数）要上界面
    stats: stats ?? null,
    problems: [],
    // 标记来源，确认弹窗据此提示“由分表清洗得到”
    cleaned: true,
    sourceFiles: SPLIT_TABLE_ROLES.map((role) => ({
      label: role.label,
      fileName: files[role.id]?.name ?? '',
    })),
  }
}
