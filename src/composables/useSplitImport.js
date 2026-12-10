import { computed, onBeforeUnmount, reactive, ref, shallowRef } from 'vue'
import { ElMessage } from 'element-plus'
import { pushLedgerToCloud } from '@/data/salesLedger'
import { CLEANING_CACHE_ROLE_IDS, readCleaningCacheStatus } from '@/utils/cleaningCache'
import { SPLIT_TABLE_ROLES, matchSplitTableFiles } from '@/utils/splitTableImport'
import { readSheetHeader } from '@/utils/xlsxStream'

// 表头预读上限：只读小文件（排期 / 库存结存 / 产品资料 / 出码率 / 欠货）；
// 出入库明细这类几十 MB 的流水表解压后上百 MB，留到清洗前用表头断言拒绝。
const HEADER_PROBE_MAX_BYTES = 8 * 1024 * 1024

// 导入分表：出入库明细 / 库存结存表 / 生产排期必选；产品资料 / 出码率默认走系统字典，
// 字典为空时退回必选（就地初始化，只对本次生效）；欠货可选（不导则整列 0）。
// 清洗得到总表 + 销售表后直接写入。选文件时先读小文件的表头，
// 按「这张表该有的列」校验：文件名对但内容不对（比如回货表被改名成 productionScheduling）直接拒绝。
// sourceImport 由主面板传入同一个实例，清洗结果直接交给它落库。
export function useSplitImport({ sourceImport }) {
  const dialogVisible = ref(false)
  const pickedFiles = shallowRef([])
  // 小文件（≤ 8MB）的表头预读结果。出入库明细这类几十 MB 的流水表解压后上百 MB，
  // 不在选择时预读，改由清洗前的 assertSourceHeader 兜底（同样是写库前失败）。
  const headers = shallowRef(new Map())
  // rows 记录每张分表自己的清洗进度（0-100），用于对话列表里的逐行进度条
  const progress = reactive({ running: false, percent: 0, message: '', activeId: '', rows: {} })
  // 系统字典状态：产品资料 / 出码率的条数与「码单位缺出码率」数，对话框只读展示
  const cacheStatus = shallowRef(null)
  let worker = null

  // 字典里确实有数据的缓存角色才算「已就绪」；没读到之前先按可用处理，避免一开框就闪「缺 2 张」
  const availableCacheRoles = computed(() => {
    const status = cacheStatus.value
    if (!status) return CLEANING_CACHE_ROLE_IDS
    return [
      status.productMaster > 0 ? '产品资料' : '',
      status.rates > 0 ? 'rates' : '',
    ].filter(Boolean)
  })

  const matching = computed(() =>
    matchSplitTableFiles(pickedFiles.value, headers.value, availableCacheRoles.value),
  )
  const roles = computed(() =>
    SPLIT_TABLE_ROLES.map((role) => ({
      ...role,
      fileName: matching.value.assigned[role.id]?.name ?? '',
      cachedReady: role.cached ? availableCacheRoles.value.includes(role.id) : false,
    })),
  )

  async function loadCacheStatus() {
    try {
      cacheStatus.value = await readCleaningCacheStatus()
    } catch (error) {
      console.warn('读取系统字典失败', error)
      cacheStatus.value = null
    }
  }

  // 预读小文件的表头：识别「这张文件是不是它名字说的那张表」。失败（加密 / 异常）就按文件名认领，
  // 缺列的错误交给清洗前的 assertSourceHeader 报。
  async function probeHeaders(files) {
    const targets = files.filter(
      (file) => /\.xlsx$/i.test(file.name) && (file.size ?? 0) <= HEADER_PROBE_MAX_BYTES,
    )
    if (!targets.length) return new Map()
    const entries = await Promise.all(
      targets.map(async (file) => {
        try {
          return [file, await readSheetHeader(file)]
        } catch (error) {
          console.warn('读取表头失败', file.name, error)
          return null
        }
      }),
    )
    return new Map(entries.filter(Boolean))
  }

  function resetProgress() {
    progress.percent = 0
    progress.message = ''
    progress.activeId = ''
    progress.rows = {}
  }

  function open() {
    if (progress.running) return
    resetProgress()
    dialogVisible.value = true
    // 每次打开都刷一遍字典状态：用户可能刚在配置板块更新过字典
    void loadCacheStatus()
  }

  function cancel() {
    if (progress.running) return
    dialogVisible.value = false
    pickedFiles.value = []
    headers.value = new Map()
    resetProgress()
  }

  async function select(files) {
    if (progress.running) return
    const list = Array.from(files ?? []).filter((file) => /\.xlsx$/i.test(file.name))
    pickedFiles.value = list
    headers.value = new Map()
    resetProgress()
    headers.value = await probeHeaders(list)
  }

  function clear() {
    if (progress.running) return
    pickedFiles.value = []
    headers.value = new Map()
  }

  function disposeWorker() {
    worker?.terminate()
    worker = null
  }

  // 切换页面或面板时释放 Worker，避免大文件解析还在后台跑。
  onBeforeUnmount(disposeWorker)

  function finish() {
    disposeWorker()
    progress.running = false
  }

  function start() {
    if (progress.running) return

    const { assigned, missing, unmatched, retired, mismatched } = matching.value
    if (mismatched.length) {
      ElMessage.error(
        `表头不符，已拒绝导入：${mismatched
          .map(({ file, role, missing: lack }) => `${file.name} 不像「${role.label}」（缺 ${lack.join('、')}）`)
          .join('；')}`,
      )
      return
    }
    if (missing.length) {
      ElMessage.error(`还需要选择：${missing.map((role) => role.label).join('、')}`)
      return
    }
    if (unmatched.length) {
      ElMessage.error(`无法识别的文件：${unmatched.map((file) => file.name).join('、')}`)
      return
    }
    if (retired.length) {
      ElMessage.info(
        `已忽略 ${retired.map((file) => file.name).join('、')}：排期已经是当日快照，不再需要回货流水`,
      )
    }

    progress.running = true
    resetProgress()
    progress.message = '准备清洗…'

    worker = new Worker(new URL('../workers/cleanMergeWorker.js', import.meta.url), {
      type: 'module',
    })
    worker.onmessage = (event) => {
      const data = event.data ?? {}
      if (data.type === 'progress') {
        progress.percent = data.percent ?? 0
        progress.message = data.message ?? ''
        if (data.sourceId) {
          progress.activeId = data.sourceId
          progress.rows[data.sourceId] = data.sourcePercent ?? 0
        }
        return
      }
      if (data.type === 'error') {
        finish()
        ElMessage.error(`分表清洗失败：${data.message}`)
        return
      }
      // 清洗完成但还没落湖：先把「不足一年 / 数据日在未来 / 覆盖行数异常」问完，再决定要不要写。
      if (data.type === 'ready') {
        void handleReady(data)
        return
      }
      if (data.type === 'aborted') {
        finish()
        dialogVisible.value = false
        pickedFiles.value = []
        return
      }
      if (data.type === 'done') {
        finish()
        dialogVisible.value = false
        sourceImport.applySummary(data.summary, { skipConfirm: true })
        // 分片是 Worker 写的，云端推送只能在主线程补：Worker 里没有 window，
        // cloudEnabled 恒为 false，pushShard / writeDocument 全是空操作。
        // 不补推的表现就是「导入的人看得到，别人数据日跟上了却还报缺 N 天」。
        void syncLedgerToCloud(data.summary?.ledger)
      }
    }
    worker.onerror = (event) => {
      finish()
      ElMessage.error(`分表清洗失败：${event.message || '未知错误'}`)
    }
    worker.postMessage({ files: assigned })
  }

  // 确认阶段：任何一项被取消，都让 Worker 丢掉这次结果，湖里与主面板都不会被写入。
  async function handleReady(data) {
    const confirmed = await sourceImport.confirmSummary({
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

  // 补推明细湖：只推本次动过的月份 + 索引，失败不影响本机数据（本机是已经落好盘的）。
  async function syncLedgerToCloud(ledger) {
    if (!ledger?.committed) return
    try {
      const result = await pushLedgerToCloud({
        months: ledger.months ?? [],
        deleted: ledger.deleted ?? [],
      })
      if (!result.done) {
        ElMessage.warning('明细湖已存本机，但还没传完云端：网络恢复后会自动补传')
      }
    } catch (error) {
      console.warn('补推明细湖失败', error)
      ElMessage.warning('明细湖已存本机，补推云端失败：可到「本机数据存储」点「重推明细湖」')
    }
  }

  return {
    dialogVisible,
    roles,
    matching,
    progress,
    cacheStatus,
    open,
    cancel,
    select,
    clear,
    start,
  }
}
