import { ElMessage, ElMessageBox } from 'element-plus'
import { useInventoryStore } from '@/stores/inventory'
import { usePurchaseStore } from '@/stores/purchase'
import { applySourceImport } from '@/utils/applySourceImport'
import { addDaysToDateKey, localDateKey } from '@/utils/dayRange'

// 导入写入：分表清洗（useSplitImport）拿到总表 + 销售表后直接写库，不再弹预览确认框。
// 只有两种情况会在写入前拦一道：销售窗口不足一年、数据日晚于系统日期。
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

  // 数据日晚于系统日期：业务日会走到未来，订单时间戳与「今日已下单」都会落在未来。
  async function confirmFutureDataDate(dataDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dataDate ?? ''))) return true
    if (dataDate <= localDateKey()) return true
    try {
      await ElMessageBox.confirm(
        `本次数据日是 ${dataDate}，晚于系统日期 ${localDateKey()}，业务日（${addDaysToDateKey(
          dataDate,
          1,
        )}）会落在未来。确认继续导入？`,
        '数据日晚于系统日期',
        { confirmButtonText: '继续导入', cancelButtonText: '取消', type: 'warning' },
      )
      return true
    } catch {
      return false
    }
  }

  async function applySummary(summary) {
    if (!summary?.inventory || !summary?.sales) {
      ElMessage.error('需要同时导入总表与销售表')
      return
    }

    const monthKeys = Array.isArray(summary.sales.monthKeys) ? summary.sales.monthKeys : []
    const salesRange =
      summary.salesRange ??
      summary.sales.salesRange ??
      (monthKeys.length
        ? { from: monthKeys[0], to: monthKeys[monthKeys.length - 1], months: monthKeys.length }
        : null)
    if (!(await confirmShortSalesRange(salesRange))) return
    if (!(await confirmFutureDataDate(summary.dataDate))) return

    const { persisted, diff } = applySourceImport(inventoryStore, summary, { purchaseStore })

    onApplied?.(summary, diff)

    // 快照压缩落库要一两秒，不阻塞界面；失败时明确提示，避免「界面说导入成功、刷新后没了」。
    void persisted.then((snapshotId) => {
      if (!snapshotId) {
        ElMessage.error('导入的数据没能存到本机（浏览器禁用了存储或空间不足），刷新后会丢失，请先导出留底')
      }
    })
  }

  return { applySummary }
}
