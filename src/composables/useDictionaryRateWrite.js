import { ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { applyDictionaryPatch } from '@/utils/dictionaryPatch'
import { readSplitSourceSnapshot } from '@/data/splitSourceSnapshot'
import { useSalesLedgerBackfill } from '@/composables/useSalesLedgerBackfill'

// 出码率写入 + 重算的唯一实现：销售表 → 缺出码率、配置板块 → SKU 字典与出码率 共用。
// 写入一律 merge（只补 / 改给定品名，不整表替换），随即按「明细湖回放 + 上次导入的分表快照」重算，
// 让主面板与销售表的公斤销量立刻跟上新系数（没有分表快照时只能等下次正常导入）。
export function useDictionaryRateWrite({ onApplied } = {}) {
  const { progress: recomputeProgress, recomputeAll } = useSalesLedgerBackfill({})
  const busy = ref(false)
  const hasSnapshot = ref(true)

  async function syncSnapshot() {
    try {
      hasSnapshot.value = Boolean(await readSplitSourceSnapshot())
    } catch {
      hasSnapshot.value = false
    }
  }

  /**
   * @param {object} patch
   * @param {Array} [patch.rates] 要写入的出码率行（品名 / 出码率）
   * @param {Array} [patch.colors] 要补进产品资料的行（品名 / 颜色 / 单位 / 树形分类）
   * @param {File|null} [patch.ratesFile] 一份「品名 / 出码率」excel
   * @param {string[]} [patch.sourceFiles] 记录来源
   * @param {string|Function} [patch.successText] 成功提示，函数参数是写入结果
   * @returns {Promise<{skuCount:number, rateCount:number, addedSku:number, addedRate:number}|null>}
   */
  async function applyRates({
    rates = [],
    colors = [],
    ratesFile = null,
    sourceFiles = [],
    successText = '',
  } = {}) {
    if (busy.value) return null
    if (recomputeProgress.running) {
      ElMessage.warning('正在按新字典重算，请等这次重算完成后再保存')
      return null
    }
    busy.value = true
    try {
      const applied = await applyDictionaryPatch({ rates, colors, ratesFile, sourceFiles })
      await onApplied?.(applied)
      const written =
        typeof successText === 'function'
          ? successText(applied)
          : successText || `已写入出码率（共 ${applied.rateCount} 条）`
      ElMessage.success(
        `${written}${hasSnapshot.value ? '，正在重算…' : '，下次正常导入后生效'}`,
      )
      if (hasSnapshot.value) await recomputeAll()
      return applied
    } catch (failed) {
      ElMessage.error(`写入出码率失败：${failed instanceof Error ? failed.message : failed}`)
      return null
    } finally {
      busy.value = false
    }
  }

  // 整份字典写完（单独导入 / 恢复内置）问一句要不要当场重算：不重算的话页面数字还是旧系数算的。
  async function offerRecompute() {
    if (!(await readSplitSourceSnapshot())) return false
    try {
      await ElMessageBox.confirm(
        '是否立即按新字典重算主面板与销售表？（用明细湖里的历史明细 + 上次导入的分表快照重跑，约 10–30 秒）',
        '立即重算',
        { type: 'info', confirmButtonText: '立即重算', cancelButtonText: '稍后' },
      )
    } catch {
      return false
    }
    await recomputeAll()
    return true
  }

  return {
    busy,
    hasSnapshot,
    recomputeProgress,
    syncSnapshot,
    applyRates,
    offerRecompute,
  }
}
