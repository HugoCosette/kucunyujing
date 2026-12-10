import seedUrl from '../../tools/cleaning/cache/ledgerSeed.json.gz?url'
import seedMetaUrl from '../../tools/cleaning/cache/ledgerSeedMeta.json?url'
import {
  clearSalesLedger,
  pushLedgerToCloud,
  readSalesLedgerIgnore,
  readSalesLedgerSummary,
  writeSalesLedgerIgnore,
} from './salesLedger'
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
 * 种子灌完后由主线程补推云端。
 *
 * 为什么必须补推：灌种子跑在 ledgerSeedWorker（Worker 里没有 window，
 * cloud/sync.js 的 cloudEnabled 恒为 false），pushShard / writeDocument 全是空操作。
 * 结果就是「点了清空本机数据的那台有完整 16 个月，别的端只有零散几个月」——
 * 端2 缺 21 天（含春节 14 天没被忽略）、端3 缺 23 天（12 月整个没有）都是这个原因。
 *
 * 两条规则：
 *   1. 分片只补云端**没有的月**，云端已有月（真实导入）一律不碰；
 *   2. 忽略清单取「云端 ∪ 本机」的并集，别把别人手动标的忽略天盖掉。
 */
async function pushSeedToCloud() {
  try {
    const sync = await import('../cloud/sync.js')
    const cloudMonths = new Set(await sync.listCloudLedgerMonths())
    const summary = await readSalesLedgerSummary()
    const missing = summary.entries
      .map((entry) => entry.month)
      .filter((month) => month && !cloudMonths.has(month))
    if (missing.length) {
      const result = await pushLedgerToCloud({ months: missing, includeSeed: true })
      if (!result.done) console.warn('内置销售湖已存本机，云端补推未完成，稍后自动续传')
    }
    const localIgnore = await readSalesLedgerIgnore()
    if (localIgnore.length) {
      const cloud = await sync.readCloudDocument('salesLedgerIgnore')
      const cloudDays = Array.isArray(cloud?.days) ? cloud.days : []
      const merged = [...new Set([...cloudDays, ...localIgnore])].sort()
      // 长度不同才写：同值重写只会白抬一次云端版本号，让所有端白刷一次。
      if (merged.length !== cloudDays.length) await writeSalesLedgerIgnore(merged)
    }
  } catch (error) {
    console.warn('把内置销售湖同步到云端失败，下次轮询会重试', error)
  }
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
      if (result.seeded) {
        await refreshSalesCoverage()
        await pushSeedToCloud()
      } else if (result.error) console.warn('灌入内置销售明细失败，本次以空湖启动', result.error)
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
  if (result.seeded) {
    await refreshSalesCoverage()
    await pushSeedToCloud()
  }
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
