import { computed, onBeforeUnmount, reactive, ref, shallowRef } from 'vue'
import { ElMessage } from 'element-plus'
import { SPLIT_TABLE_ROLES, matchSplitTableFiles } from '@/utils/splitTableImport'
import { readSheetHeader } from '@/utils/xlsxStream'

// 导入分表：选 6 张分表（含回货明细）做清洗（得到总表 + 销售表），清洗完成即写入，不再二次确认。
// 回货明细也是必选：它与生产排单同名（productionScheduling），选择文件时先读表头区分。
// sourceImport 由主面板传入同一个实例，清洗结果直接交给它落库。
export function useSplitImport({ sourceImport }) {
  const dialogVisible = ref(false)
  const pickedFiles = shallowRef([])
  // 同名文件的表头：只有 Scheduling / 回货 这类小文件需要预读，不能把 20MB 的出入库明细读两遍
  const headers = shallowRef(new Map())
  // rows 记录每张分表自己的清洗进度（0-100），用于对话列表里的逐行进度条
  const progress = reactive({ running: false, percent: 0, message: '', activeId: '', rows: {} })
  let worker = null

  const matching = computed(() => matchSplitTableFiles(pickedFiles.value, headers.value))
  const roles = computed(() =>
    SPLIT_TABLE_ROLES.map((role) => ({
      ...role,
      fileName: matching.value.assigned[role.id]?.name ?? '',
    })),
  )

  // 只预读可能同名的两张小表：生产排单 / 回货明细。失败就退回按文件名认领。
  async function probeHeaders(files) {
    const targets = files.filter(
      (file) => /\.xlsx$/i.test(file.name) && /scheduling|回货/i.test(file.name),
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

    const { assigned, missing, unmatched } = matching.value
    if (missing.length) {
      ElMessage.error(`还需要选择：${missing.map((role) => role.label).join('、')}`)
      return
    }
    if (unmatched.length) {
      ElMessage.error(`无法识别的文件：${unmatched.map((file) => file.name).join('、')}`)
      return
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
      if (data.type === 'done') {
        finish()
        dialogVisible.value = false
        sourceImport.applySummary(data.summary)
      }
    }
    worker.onerror = (event) => {
      finish()
      ElMessage.error(`分表清洗失败：${event.message || '未知错误'}`)
    }
    worker.postMessage({ files: assigned })
  }

  return {
    dialogVisible,
    roles,
    matching,
    progress,
    open,
    cancel,
    select,
    clear,
    start,
  }
}
