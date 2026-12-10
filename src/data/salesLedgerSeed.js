import seedUrl from '../../tools/cleaning/cache/ledgerSeed.json.gz?url'
import seedMetaUrl from '../../tools/cleaning/cache/ledgerSeedMeta.json?url'
import { readSalesLedgerSummary } from './salesLedger'
import { hasSeedShards, rebuildFromLocal, rebuildLedgerFromSources } from './seedLedger'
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
 * 保证「种子层有种子、湖里能看到它」。
 *
 * 三层关系（见 data/seedLedger.js）：
 *   种子层（STORE_SEED / 云端 kucun_seed_shards）只读，永不因为导入或清空而改变；
 *   湖（STORE_SALES_LEDGER / 云端 kucun_shards）= 种子 ⊕ 真实导入。
 *
 * 所以这里只关心「种子从哪来」，湖由 rebuildFromLocal() 合成：
 *   1. 本机已有种子 → 湖空才重组（换设备 / 清过站点数据）；
 *   2. 本机没有 → 先从云端拉（团队只有一份，换电脑也能拿回来）；
 *   3. 云端也没有（首次部署）→ 用随代码发布的内置文件，灌完传上云端。
 *
 * 失败只记 console，不影响启动。
 */
export async function ensureSalesLedgerSeed() {
  if (running) return running
  running = (async () => {
    try {
      if (await hasSeedShards()) {
        const summary = await readSalesLedgerSummary()
        // 湖空 = 清过站点数据 / 第一次升级到两层模型，按种子重组一次。
        if (!summary.rowCount) await rebuildFromLocal()
        return { seeded: false, reason: 'present' }
      }
      const sync = await import('../cloud/sync.js')
      const pulled = await sync.pullSeedFromCloud()
      if (pulled) {
        await rebuildFromLocal()
        await refreshSalesCoverage()
        return { seeded: true, from: 'cloud', months: pulled }
      }
      const result = await runSeedWorker()
      if (result.seeded) {
        await rebuildFromLocal()
        await refreshSalesCoverage()
        // 本机先有、云端还没有：传上去，之后所有端读同一份。
        await sync.uploadSeedIfEmpty()
      } else if (result.error) {
        console.warn('灌入内置销售明细失败，本次以空湖启动', result.error)
      }
      return result
    } finally {
      running = null
    }
  })()
  return running
}

/**
 * 「恢复内置明细」：丢掉导入过的真实分片（本机 + 云端），湖回到纯种子。
 * 种子层是资产，**不删也不重灌** —— 以前这里是「清空湖后重灌」，那条路会把种子一起抹掉。
 */
export async function restoreSalesLedgerSeed() {
  if (!(await hasSeedShards())) {
    const result = await runSeedWorker()
    if (result.seeded) await rebuildFromLocal()
    return result
  }
  const { clearSalesLedger } = await import('./salesLedger.js')
  await clearSalesLedger()
  const months = await rebuildLedgerFromSources([])
  await refreshSalesCoverage()
  return { seeded: true, months, from: 'seed' }
}

/**
 * 「补入更早的历史」：只往**种子层**补它缺的天，然后重组湖。
 * 已有天一行都不动。
 */
export async function importMissingSalesLedgerDays() {
  const result = await runSeedWorker('missing')
  if (result.seeded) {
    await rebuildFromLocal()
    await refreshSalesCoverage()
  }
  return result
}
