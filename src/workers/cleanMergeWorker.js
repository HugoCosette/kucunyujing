import { createSalesLedgerSession } from '@/data/salesLedger'
import { runSplitTableImport } from '@/utils/splitTableImport'

// 分表清洗放在 Worker 里：出入库明细解压后近 150MB，主线程解析会把页面卡住。
// 销售明细湖也在这里读写：清洗时先收本次文件、再回放湖里其余天，得到与「导一整年」等价的结果。
//
// 两段式：清洗完先发 ready（只带确认所需的信息），主线程确认后才 commit 落湖、发 done。
// 这样「不足一年 / 数据日在未来 / 覆盖行数异常」都能拦在写湖之前，取消时湖里一行都不会动。
let pending = null

function errorText(error, fallback) {
  return error instanceof Error ? error.message : fallback
}

async function commitPending() {
  const job = pending
  pending = null
  if (!job) return
  const result = await job.session.commit()
  self.postMessage({
    type: 'done',
    summary: {
      ...job.summary,
      // months / deleted 交给主线程补推云端：Worker 里没有 window，推送在这里是空操作。
      ledger: {
        ...job.ledger,
        committed: Boolean(result),
        months: result?.months ?? [],
        deleted: result?.deleted ?? [],
      },
    },
  })
}

self.onmessage = async (event) => {
  const data = event.data ?? {}

  if (data.type === 'commit') {
    try {
      await commitPending()
    } catch (error) {
      console.error('Failed to commit sales ledger', error)
      self.postMessage({ type: 'error', message: errorText(error, '写入销售明细湖失败') })
    }
    return
  }

  if (data.type === 'abort') {
    pending = null
    self.postMessage({ type: 'aborted' })
    return
  }

  const session = createSalesLedgerSession()
  try {
    const summary = await runSplitTableImport(data.files ?? {}, {
      onProgress: (progress) => self.postMessage({ type: 'progress', ...progress }),
      ledger: session,
      // 补导（兜底）：只有出入库明细，其余当日快照分表用上次导入留下的行顶上
      snapshot: data.snapshot ?? null,
    })
    const ledger = session.summary()
    pending = { session, summary, ledger }
    self.postMessage({
      type: 'ready',
      ledger,
      dataDate: summary.dataDate,
      salesRange: summary.salesRange,
    })
  } catch (error) {
    console.error('Failed to clean split tables', error)
    self.postMessage({
      type: 'error',
      message: errorText(error, '分表清洗失败'),
    })
  }
}
