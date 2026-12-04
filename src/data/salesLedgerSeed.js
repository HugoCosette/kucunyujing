import seedUrl from '../../tools/cleaning/cache/ledgerSeed.json.gz?url'
import seedMetaUrl from '../../tools/cleaning/cache/ledgerSeedMeta.json?url'
import { clearSalesLedger, readSalesLedgerSummary } from './salesLedger'
import { refreshSalesCoverage } from './salesCoverage'

// 内置明细湖种子：和产品资料 / 出码率一样随代码发布（tools/cleaning/cache/），只读。
// 湖为空时灌一次（首启、清空本机数据之后），让「每天只导昨天一天」从第一天就成立。
// 边界：只填湖，不推进业务日、不写导入态、不建快照 —— 要出报表仍需要一次正常导入（它会回放湖）。

let running = null
let metaPromise = null

export function loadSeedMeta() {
  if (!metaPromise) {
    metaPromise = fetch(seedMetaUrl)
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null)
  }
  return metaPromise
}

function seedUrlAbsolute() {
  try {
    return new URL(seedUrl, globalThis.document?.baseURI ?? globalThis.location?.href ?? '/').href
  } catch {
    return seedUrl
  }
}

function runSeedWorker(mode = 'seed') {
  return new Promise((resolve) => {
    let worker
    try {
      worker = new Worker(new URL('../workers/ledgerSeedWorker.js', import.meta.url), {
        type: 'module',
      })
    } catch (error) {
      resolve({ seeded: false, error })
      return
    }
    const finish = (payload) => {
      worker.terminate()
      worker = null
      resolve(payload)
    }
    worker.onmessage = (event) => {
      const data = event.data ?? {}
      if (data.type === 'progress') return
      if (data.type === 'error') {
        finish({ seeded: false, error: new Error(data.message) })
        return
      }
      if (data.type === 'done') {
        finish({ seeded: true, ...data })
      }
    }
    worker.onerror = (event) => finish({ seeded: false, error: new Error(event.message || '灌入失败') })
    worker.postMessage({ type: 'seed', mode, url: seedUrlAbsolute() })
  })
}

/**
 * 湖为空时灌内置种子；已有数据一律跳过（绝不覆盖用户数据）。
 * 失败只 record 到 console，不影响启动。
 */
export async function ensureSalesLedgerSeed() {
  if (running) return running
  running = (async () => {
    try {
      const summary = await readSalesLedgerSummary()
      if (summary.rowCount) return { seeded: false, reason: 'non-empty' }
      const result = await runSeedWorker()
      if (result.seeded) await refreshSalesCoverage()
      else if (result.error) console.warn('灌入内置销售明细失败，本次以空湖启动', result.error)
      return result
    } finally {
      running = null
    }
  })()
  return running
}

/** 「恢复内置种子」：清空湖后重灌（内部分片结构与正常导入一致） */
export async function restoreSalesLedgerSeed() {
  await clearSalesLedger()
  const result = await runSeedWorker()
  if (result.seeded) await refreshSalesCoverage()
  return result
}

/**
 * 「补入更早的历史」：只把种子里有、湖里没有的天写进去（老库升级用）。
 * 与「恢复内置明细」的区别：那个是清空重灌，这个是纯增量，已有天一行都不动。
 */
export async function importMissingSalesLedgerDays() {
  const result = await runSeedWorker('missing')
  if (result.seeded) await refreshSalesCoverage()
  return result
}
