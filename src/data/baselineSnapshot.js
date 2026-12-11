import { gunzipSync, strFromU8 } from 'fflate'
import baselineUrl from '../../tools/cleaning/cache/baselineSnapshot.json.gz?url'
import metaUrl from '../../tools/cleaning/cache/baselineSnapshotMeta.json?url'
import { readSplitSourceSnapshot, writeSplitSourceSnapshot } from './splitSourceSnapshot.js'
import { withoutPush } from '../cloud/sync.js'

// 内置基线：把「某天早上导入昨天截至的三张分表」里的另外两张（库存结存 / 生产排期）固化下来。
//
// 为什么需要它：销售明细已经内置成 ledgerSeed，但内置历史只有销售，没有库存结存与生产排期。
// 「清空云端数据（回到内置）」之后，系统只能拿上一次导入的库存去拼列表 ——
// 于是湖回到 12-02、库存还停在 12-09、importState 也停在 12-09，三处各说各话，
// 再导 12-02 的表会被「数据日回退」拦住。
//
// 有了这份快照，清空 = 回到一个**完整**的基线：
//   湖 = 内置历史（到 12-02）、分表快照 = 内置的库存结存/生产排期、
//   重算后的列表 = 12-03 早上的结存、数据日 12-02、业务日 12-03。
//
// 产品资料不进快照（与正常导入一致）：回放时引擎按「没给文件就走字典缓存」取当前字典。

let metaPromise = null
let payloadPromise = null

/** 基线元信息：数据日 / 业务日 / 行数 / 来源文件，界面与自检都用它 */
export function readBaselineMeta() {
  if (!metaPromise) {
    metaPromise = fetch(metaUrl)
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null)
  }
  return metaPromise
}

/** 基线分表原始行：{ dataDate, sources: { 库存结存表, 生产排单 }, counts } */
export function loadBaselineSnapshot() {
  if (!payloadPromise) {
    payloadPromise = fetch(baselineUrl)
      .then(async (response) => {
        if (!response.ok) throw new Error(`读取内置基线失败：HTTP ${response.status}`)
        const bytes = new Uint8Array(await response.arrayBuffer())
        // 静态服务器对 .gz 通常会自动加 Content-Encoding: gzip，浏览器已经解压过一次；
        // 少数环境不加，拿到的是原始 gzip。按魔数判断，两种情况都能读。
        const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b
        const text = gzipped ? strFromU8(gunzipSync(bytes)) : new TextDecoder().decode(bytes)
        return JSON.parse(text)
      })
      .catch((error) => {
        payloadPromise = null
        throw error
      })
  }
  return payloadPromise
}

/**
 * 把内置基线写成分表快照。
 * @param {{ force?: boolean, push?: boolean }} [options]
 *   force：已有快照也覆盖（清空时用；默认只在没有快照时安装）
 *   push：是否推到云端（清空时推，其他端刷新即得到同一份；补算兜底时不推，避免旧标签页覆盖云端）
 */
export async function installBaselineSnapshot({ force = false, push = true } = {}) {
  if (!force) {
    const existing = await readSplitSourceSnapshot()
    if (existing) return { installed: false, reason: 'existing', counts: existing.counts }
  }
  const payload = await loadBaselineSnapshot()
  const write = () =>
    writeSplitSourceSnapshot({ dataDate: payload.dataDate, sources: payload.sources })
  const written = push ? await write() : await withoutPush(write)
  return { installed: Boolean(written), ...written }
}
