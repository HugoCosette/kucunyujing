import { ElMessage, ElMessageBox } from 'element-plus'
import { useInventoryStore } from '@/stores/inventory'
import { usePurchaseStore } from '@/stores/purchase'
import { showImportToast } from '@/composables/useImportToast'
import { writeSplitSourceSnapshot } from '@/data/splitSourceSnapshot'
import { applySourceImport } from '@/utils/applySourceImport'
import { applyDictionaryPatch } from '@/utils/dictionaryPatch'
import { debugMode, setDebugMode } from '@/data/debugMode'
import { readSalesLedgerSummary } from '@/data/salesLedger'
import { readLedgerGaps } from '@/data/ledgerGaps'
import { addDaysToDateKey, localDateKey } from '@/utils/dayRange'

// 导入写入：分表清洗（useSplitImport）拿到总表 + 销售表后直接写库，不再弹预览确认框。
// 只有三种情况会在写入前拦一道：销售窗口不足一年、数据日晚于系统日期、数据日比现有（首次则取湖内最新天）更早。
export function useSourceImport({ onApplied }) {
  const inventoryStore = useInventoryStore()
  const purchaseStore = usePurchaseStore()

  // 销售窗口不足一年：近 12 个月月均按 12 做分母、缺月计 0，需安排会偏低。
  // 每次导入都提示（用户口径：不做「同一覆盖范围只弹一次」）。
  async function confirmShortSalesRange(salesRange) {
    const months = Number(salesRange?.months)
    if (!Number.isFinite(months) || months <= 0 || months >= 12) return true
    const hint =
      months < 2
        ? '不足 2 个月，近 1 / 3 个月销量都会是 0，需安排可能全部为 0。'
        : '近 12 个月月均仍按 12 做分母、缺月计 0，加权月销量与需安排会偏低。'
    try {
      await ElMessageBox.confirm(
        `本次销售数据覆盖 ${salesRange.from} ~ ${salesRange.to}，共 ${months} 个月（不足 12 个月）。${hint}`,
        '销售数据不足一年',
        { confirmButtonText: '确定写入', cancelButtonText: '取消', type: 'warning' },
      )
      return true
    } catch {
      return false
    }
  }

  // 拒绝类提示统一成「结论 + ① + ②」三行，和导入成功那条共用带进度条的 toast（停留 20 秒，可手动关）
  function rejectToast(title, actions) {
    showImportToast([title, ...actions].join('\n'), null, { tone: 'error', duration: 20000 })
  }

  // 数据日晚于系统日期：直接拒绝，不做「确认放行」。
  // 放行的代价不是多一天脏数据，而是把 settledDataDate 推到未来——此后真实日期的导入
  // 一律不再结算（订单永远卡在「已下单」），生产排期基线也会被替换成那份未来快照；
  // 而湖没有「删某一天」的入口，污染只能靠清空本机数据或导回备份修复。
  // 两种情况会走到这里：排期表混进了今天/明天的下单日期，或者这台机器的系统时间不对。
  function rejectFutureDataDate(dataDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dataDate ?? ''))) return true
    const systemDay = localDateKey()
    if (dataDate <= systemDay) return true
    rejectToast(`本次导入数据日为${dataDate}，晚于本机日期 ${systemDay}，已拒绝导入`, [
      '① 请检查生产排期里是否混进了今天 / 明天的下单日期',
      '② 请检查这台机器的系统时间',
    ])
    return false
  }

  // 回退的基准：正常是工作区已导入的数据日；首次导入（工作区还是空的）时看湖——
  // 内置种子 / 「补入更早的历史」可能已经把湖堆到比空白工作区更晚的一天，
  // 这时再灌一份更早的数据，湖里比它新的那几天会被标成「晚于数据日」，只存档、不参与计算。
  async function resolveDataDateBaseline() {
    const stored = String(inventoryStore.dataDate ?? '')
    if (/^\d{4}-\d{2}-\d{2}$/.test(stored)) return stored
    try {
      const { to } = await readSalesLedgerSummary()
      const lakeDay = String(to ?? '')
      return /^\d{4}-\d{2}-\d{2}$/.test(lakeDay) ? lakeDay : ''
    } catch {
      return ''
    }
  }

  // 数据日比现有更早：业务上没有任何合法用途（补缺天有「补导销售表Excel」，它不动日期），
  // 默认直接拒绝；只有调试模式（测试重放）才放行。与「未来数据日」一样在写湖之前判，
  // 否则湖与快照会先落一份旧数据，回退就修不回来了。
  // 首次导入也要拦：那时没有「上一次数据日」，基准取湖内最新天。
  async function rejectBackwardDataDate(dataDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dataDate ?? ''))) return true
    const previous = await resolveDataDateBaseline()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(previous) || dataDate >= previous) return true
    if (debugMode.value) return true
    rejectToast(`本次导入数据日为${dataDate}，比最新数据日早，已拒绝导入`, [
      '① 若想补缺天，销售表 › 销售明细湖 › 补导销售表',
      '② 若想重放测试，请开启调试模式',
    ])
    return false
  }

  // 明细湖覆盖核对：某天本次行数不到已存行数的一半，多半是导出被截断或被筛选过。
  // 按日覆盖是整段替换，一旦写入旧行就没了，所以这一条必须在落湖之前问。
  async function confirmLedgerShrink(ledger) {
    const shrink = Array.isArray(ledger?.shrink) ? ledger.shrink : []
    if (!shrink.length) return true
    const lines = shrink
      .slice(0, 5)
      .map((item) => `${item.day}：已存 ${item.before} 行 → 本次 ${item.after} 行`)
      .join('\n')
    const more = shrink.length > 5 ? `\n…等 ${shrink.length} 天` : ''
    try {
      await ElMessageBox.confirm(
        `以下日期的明细行数明显少于已存数据，可能是导出不完整或被筛选过：\n${lines}${more}\n继续会按本次数据覆盖这些日期。`,
        '覆盖行数异常',
        { confirmButtonText: '仍然覆盖', cancelButtonText: '取消', type: 'warning' },
      )
      return true
    } catch {
      return false
    }
  }

  function resolveSalesRange(summary) {
    const monthKeys = Array.isArray(summary?.sales?.monthKeys) ? summary.sales.monthKeys : []
    return (
      summary?.salesRange ??
      summary?.sales?.salesRange ??
      (monthKeys.length
        ? { from: monthKeys[0], to: monthKeys[monthKeys.length - 1], months: monthKeys.length }
        : null)
    )
  }

  /** 写入前统一确认：不足一年 / 数据日在未来（直接拒绝）/ 数据日回退（默认拒绝）/ 明细湖覆盖异常。返回 false 表示不要写。 */
  async function confirmSummary(summary) {
    // 数据日在未来不是「确认」而是「拒绝」：它会把结算日推到未来，且没有单日回滚入口
    if (!rejectFutureDataDate(summary?.dataDate)) return false
    if (!(await rejectBackwardDataDate(summary?.dataDate))) return false
    if (!(await confirmShortSalesRange(resolveSalesRange(summary)))) return false
    if (!(await confirmLedgerShrink(summary?.ledger))) return false
    return true
  }

  async function applySummary(summary, { skipConfirm = false } = {}) {
    if (!summary?.inventory || !summary?.sales) {
      ElMessage.error('需要同时导入总表与销售表')
      return
    }
    if (!skipConfirm && !(await confirmSummary(summary))) return

    const previousDataDate = await resolveDataDateBaseline()
    const { persisted, diff } = applySourceImport(inventoryStore, summary, {
      purchaseStore,
      ledgerShards: summary.ledgerShards ?? null,
      ledgerKeepFrom: summary.ledgerKeepFrom ?? '',
    })

    // 基准外的新 SKU：可换算的自动补进系统字典覆盖（不改内置 JSON），从下次导入起就是正式字典 SKU。
    // 码单位缺出码率 / 拿不到单位的不能写（否则「缺出码率」面板看不到它）；写失败不影响本次导入。
    const acceptedNewSkus = Array.isArray(summary.newSkus?.accepted) ? summary.newSkus.accepted : []
    if (acceptedNewSkus.length) {
      try {
        const applied = await applyDictionaryPatch({
          colors: acceptedNewSkus.map((item) => ({
            品名: item.product,
            颜色: item.color,
            单位: item.unit || '公斤',
            树形分类: item.treeCategory || '',
          })),
          sourceFiles: ['导入自动补入'],
        })
        summary.dictionaryWrite = { ok: true, count: applied.addedSku }
      } catch (error) {
        summary.dictionaryWrite = {
          ok: false,
          count: 0,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }

    // 启用窗口里还缺的天：这些天按 0 计，会让加权月销量偏低，导入结果里要说出来
    summary.ledgerGaps = await readLedgerGaps(summary.dataDate)

    // 调试模式只是「放行一次回退」：数据日追上「本机日期 − 1」就自动关掉，别让人忘了它还开着。
    if (debugMode.value) {
      if (previousDataDate && previousDataDate > String(summary.dataDate ?? '')) {
        summary.dataDateRollback = { from: previousDataDate, to: summary.dataDate }
      }
      const target = addDaysToDateKey(localDateKey(), -1)
      if (summary.dataDate && summary.dataDate >= target) {
        setDebugMode(false)
        ElMessage.info('数据日已追平本机日期，调试模式已自动关闭')
      }
    }

    // 留一份「库存结存 / 欠货 / 生产排单」的原始行：以后只有历史明细时，补导靠它凑齐 5 张表重算。
    // 写失败不影响这次导入（补导退化为「只并湖」），所以不 await、不报错。
    if (summary.sourceSnapshot) {
      void writeSplitSourceSnapshot({
        dataDate: summary.dataDate,
        sources: summary.sourceSnapshot,
      }).catch((error) => console.warn('保存分表快照失败，补导将只能并湖', error))
    }

    onApplied?.(summary, diff)

    // 快照压缩落库要一两秒，不阻塞界面；失败时明确提示，避免「界面说导入成功、刷新后没了」。
    void persisted.then((snapshotId) => {
      if (!snapshotId) {
        ElMessage.error('导入的数据没能存到本机（浏览器禁用了存储或空间不足），刷新后会丢失，请先导出留底')
      }
    })
  }

  return { applySummary, confirmSummary }
}
