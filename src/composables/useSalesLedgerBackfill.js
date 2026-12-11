import { onBeforeUnmount, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useInventoryStore } from '@/stores/inventory'
import { usePurchaseStore } from '@/stores/purchase'
import { useSourceImport } from '@/composables/useSourceImport'
import { getStorageSummary, switchSnapshot, writeImportState } from '@/data/persistence'
import { createSalesLedgerSession, readSalesLedgerSummary } from '@/data/salesLedger'
import { readLedgerGaps } from '@/data/ledgerGaps'
import { refreshSalesCoverage } from '@/data/salesCoverage'
import { readSplitSourceSnapshot } from '@/data/splitSourceSnapshot'
import { installBaselineSnapshot, readBaselineMeta } from '@/data/baselineSnapshot'
import { baselineImportState } from '@/data/baselineDates'
import { rebuildLedgerFromSources } from '@/data/seedLedger'
import { applySourceImport } from '@/utils/applySourceImport'
import { mergeLedgerFile } from '@/utils/cleanMerge'
import { flushNow } from '@/cloud/sync'

// 补导（兜底）：手上只有历史出入库明细、没有当天的库存结存 / 排期 / 欠货 时，
// 用上次正常导入留下的分表快照顶上，重跑一次完整清洗并当场重算。
//
// 与正常导入的区别：不结算、不新建快照（原地更新）、不生成「SKU 数据变动」、业务日不动。
// 没有分表快照时退化为「只并湖」：清单立刻变绿，但页面数字要等下次正常导入才更新。
export function useSalesLedgerBackfill({ onApplied, awaitSnapshot = false } = {}) {
  const inventoryStore = useInventoryStore()
  const purchaseStore = usePurchaseStore()
  // 只借它的「写入前确认」（不足一年 / 数据日在未来 / 覆盖行数异常），不重复实现一遍弹窗。
  const { confirmSummary } = useSourceImport({})
  const progress = reactive({ running: false, percent: 0, message: '' })
  const lastResult = ref(null)
  let worker = null
  // 重算跑完（含快照落盘）后 resolve，调用方 await recomputeAll() 才真正等到结果。
  let settleRun = null
  // 本次 run 是否要等快照传完云端（清空 / 回到基线时必须；普通补导不必等）。
  let awaitThisRun = false

  function finish() {
    worker?.terminate()
    worker = null
    progress.running = false
    progress.percent = 0
    progress.message = ''
  }

  function settle() {
    const done = settleRun
    settleRun = null
    awaitThisRun = false
    done?.()
  }

  onBeforeUnmount(finish)

  // 正在看历史快照时，补导会基于「最新一次导入」重算——先问一句要不要切回最新。
  async function ensureLatestSnapshot() {
    const summary = await getStorageSummary()
    const latest = summary.snapshots?.[0] ?? null
    const active = summary.activeSnapshotId
    if (!latest || !active || active === latest.id) return true
    if (!summary.snapshots.some((entry) => entry.id === active)) return true
    try {
      await ElMessageBox.confirm(
        '当前正在查看历史快照。补导会基于最新一次导入重算，需要先切回最新数据（切回后要重新选一次文件）。',
        '补导会重算最新一次导入',
        { type: 'warning', confirmButtonText: '切回最新', cancelButtonText: '取消' },
      )
    } catch {
      return false
    }
    try {
      await switchSnapshot(latest.id)
      ElMessage.success('已切回最新数据，正在重新加载')
      window.setTimeout(() => window.location.reload(), 400)
    } catch (error) {
      ElMessage.error(`切回失败：${error?.message ?? error}`)
    }
    return false
  }

  async function mergeOnly(file) {
    progress.running = true
    progress.percent = 0
    progress.message = '并入明细湖…'
    try {
      const session = createSalesLedgerSession()
      const { days, cutoff } = await mergeLedgerFile(file, session)
      const committed = await session.commit()
      await refreshSalesCoverage()
      const skipped = cutoff?.droppedRows ? `；跳过 ${cutoff.droppedRows} 行当天未完成数据` : ''
      const gaps = await readLedgerGaps(inventoryStore.dataDate)
      const late = gaps?.lateDays?.length
        ? `；其中 ${gaps.lateDays.length} 天晚于数据日，要等数据日追平后才参与计算`
        : ''
      const remain = gaps?.count ? `；启用窗口内仍缺 ${gaps.count} 天` : ''
      ElMessage.success(
        !committed
          ? '明细湖没有写入（浏览器禁用了存储或空间不足），请先导出留底'
          : days.length
            ? `已补入明细湖 ${days.length} 天${skipped}${late}${remain}；主面板数字要等下次正常导入才更新`
            : `文件里没有可并入的完整天${skipped}${remain}；主面板数字要等下次正常导入才更新`,
      )
    } catch (error) {
      ElMessage.error(`并入明细湖失败：${error?.message ?? error}`)
    } finally {
      progress.running = false
      progress.percent = 0
      progress.message = ''
    }
  }

  async function applyDone(summary) {
    const { persisted } = applySourceImport(inventoryStore, summary, {
      purchaseStore,
      recompute: true,
    })
    lastResult.value = summary
    void refreshSalesCoverage()
    if (awaitThisRun || awaitSnapshot) {
      // 清空 / 回到基线：快照必须先完整落盘并推到云端，再去清云端数据，
      // 否则别的端刷新时可能拿到「指针指向的快照还没传完」→ 退回内置演示列表。
      const snapshotId = await persisted
      if (!snapshotId) ElMessage.error('重算结果没能存到本机，刷新后会回到重算前的数字，请先导出留底')
      else await flushNow()
      onApplied?.(summary)
    } else {
      onApplied?.(summary)
      void persisted.then((snapshotId) => {
        if (!snapshotId) {
          ElMessage.error('重算结果没能存到本机，刷新后会回到重算前的数字，请先导出留底')
        }
      })
    }
    const ledger = summary.ledger ?? {}
    const added = ledger.addedDays ?? 0
    const replaced = ledger.replacedDays ?? 0
    const skipped = summary.ledgerCutoff?.droppedRows ?? 0
    const merged = added + replaced > 0
    const skippedText = skipped ? `跳过 ${skipped} 行当天未完成数据` : ''
    // 补导之后仍然缺 / 仍然超前：让人知道还差哪一段，不用自己翻日历
    const gaps = await readLedgerGaps(summary.dataDate)
    const remainText = gaps?.count
      ? `；启用窗口内仍缺 ${gaps.count} 天（${gaps.from} ~ ${gaps.to}），可再补一份含这几天的明细`
      : ''
    const lateText = gaps?.lateDays?.length
      ? `；湖内另有 ${gaps.lateDays.length} 天晚于数据日，只存档、不参与计算`
      : ''
    ElMessage.success(
      merged
        ? `补导完成：明细湖补入 ${added} 天${replaced ? `、覆盖 ${replaced} 天` : ''}${
            skippedText ? `、${skippedText}` : ''
          }，主面板与销售表已按最新明细重算${remainText}${lateText}`
        : skipped
          ? `补导完成：文件里没有可并入的完整天（${skippedText}），主面板已按现有明细重算${remainText}${lateText}`
          : `补导完成：文件里没有新的日期，主面板已按现有明细重算${remainText}${lateText}`,
    )
  }

  // 清洗完成但还没落湖：先把「不足一年 / 数据日在未来 / 覆盖行数异常」问完，再决定要不要写。
  async function handleReady(data) {
    const confirmed = await confirmSummary({
      dataDate: data.dataDate,
      salesRange: data.salesRange,
      ledger: data.ledger,
    })
    if (!worker) return
    if (!confirmed) {
      worker.postMessage({ type: 'abort' })
      return
    }
    progress.message = '写入销售明细湖…'
    progress.percent = Math.max(progress.percent, 99)
    worker.postMessage({ type: 'commit' })
  }

  /**
   * 回到「内置基线」：分表快照 = 内置的库存结存/生产排期，湖 = 内置历史，
   * 日期三件套（数据日 / 业务日 / 已结算日）一起回退到基线的那一天。
   *
   * 清空销售湖必须走这里：只清湖不改日期，导入校验会拿旧数据日当基准拒绝补导；
   * 只改数据日不改已结算日，下一次导入又不会结算。三件事拆开做都会留下半残状态。
   */
  async function resetToBaseline() {
    const installed = await installBaselineSnapshot({ force: true, push: true })
    await rebuildLedgerFromSources([])
    const meta = await readBaselineMeta().catch(() => null)
    let day = String(meta?.dataDate ?? '')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      // 基线元信息读不到（例如资源被缓存成旧版）时退回湖内最新天，宁可晚一天也别写错。
      const summary = await readSalesLedgerSummary()
      day = /^\d{4}-\d{2}-\d{2}$/.test(String(summary.to ?? '')) ? String(summary.to) : ''
    }
    const dates = baselineImportState(day)
    inventoryStore.setImportState(dates)
    await writeImportState(dates)
    await flushNow()
    await refreshSalesCoverage()
    return { installed, dates }
  }

  /**
   * 跑一次「重算」：Worker 里完整清洗 + 当场重算，不结算、不新建快照、不生成变动报表。
   * @param {File|null} file 补导时给一份历史出入库明细；字典更新后的重算不给文件（全靠回放湖）
   */
  async function runRecompute(file) {
    let snapshot = await readSplitSourceSnapshot()
    if (!snapshot) {
      // 没有分表快照时先用内置基线兜底（本地写、不推云端，避免旧标签页覆盖团队那份）。
      try {
        const installed = await installBaselineSnapshot({ force: false, push: false })
        if (installed?.installed) snapshot = await readSplitSourceSnapshot()
      } catch (error) {
        console.warn('安装内置基线失败，退回原有兜底', error)
      }
    }
    if (!snapshot) {
      if (!file) {
        awaitThisRun = false
        ElMessage.warning('还没有可复用的分表快照，请先在需求表做一次正常导入')
        return
      }
      try {
        await ElMessageBox.confirm(
          '还没有可复用的分表快照（要先做过一次正常导入）。现在只能把这份明细并进明细湖：日期清单会立刻变绿，但主面板与销售表的数字要等下次正常导入才更新。',
          '只并入明细湖',
          { type: 'warning', confirmButtonText: '并入明细湖', cancelButtonText: '取消' },
        )
      } catch {
        return
      }
      await mergeOnly(file)
      return
    }

    if (!file) {
      // 没有新文件时全靠回放湖：湖里一条明细都没有就把销售表清空了，必须先拦住。
      const summary = await readSalesLedgerSummary()
      if (!summary.rowCount) {
        awaitThisRun = false
        ElMessage.warning('明细湖里还没有出入库明细，无法重算；请先在需求表导入一次分表')
        return
      }
    }

    progress.running = true
    progress.percent = 0
    progress.message = '准备清洗…'
    const run = new Promise((resolve) => { settleRun = resolve })
    worker = new Worker(new URL('../workers/cleanMergeWorker.js', import.meta.url), {
      type: 'module',
    })
    worker.onmessage = (event) => {
      const data = event.data ?? {}
      if (data.type === 'progress') {
        progress.percent = data.percent ?? 0
        progress.message = data.message ?? ''
        return
      }
      if (data.type === 'error') {
        finish()
        settle()
        ElMessage.error(`重算失败：${data.message}`)
        return
      }
      if (data.type === 'ready') {
        void handleReady(data)
        return
      }
      if (data.type === 'aborted') {
        finish()
        settle()
        return
      }
      if (data.type === 'done') {
        finish()
        void applyDone(data.summary).finally(settle)
      }
    }
    worker.onerror = (event) => {
      finish()
      settle()
      ElMessage.error(`重算失败：${event.message || '未知错误'}`)
    }
    // 出入库明细没给文件时，Worker 只回放湖里已有的明细；其余当日快照分表一律用快照行顶上
    worker.postMessage({
      type: 'backfill',
      files: file ? { 出入库明细: file } : {},
      snapshot: snapshot.sources,
    })
    return run
  }

  /**
   * 补导入口：传一份出入库明细文件。
   * 有分表快照 → 完整清洗 + 当场重算；没有 → 只并湖。
   */
  async function backfill(file, { awaitSnapshot: wait = false } = {}) {
    if (!file || progress.running) return
    if (!(await ensureLatestSnapshot())) return
    awaitThisRun = awaitSnapshot || wait
    await runRecompute(file)
  }

  /** 字典更新后的重算：没有新文件，全靠明细湖回放 + 上次导入的分表快照。 */
  async function recomputeAll({ awaitSnapshot: wait = false } = {}) {
    if (progress.running) return
    if (!(await ensureLatestSnapshot())) return
    awaitThisRun = awaitSnapshot || wait
    await runRecompute(null)
  }

  return { progress, lastResult, backfill, recomputeAll, resetToBaseline }
}
