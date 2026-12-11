import { gunzipSync, gzipSync, strFromU8, strToU8 } from 'fflate'
import {
  DOC_KEY_SPLIT_SOURCE_SNAPSHOT,
  deleteDocument,
  isServerMode,
  readDocument,
  writeDocument,
} from './repo.js'

// 分表快照：正常导入成功后，把「库存结存 / 欠货 / 生产排单」这三张当日快照分表的原始行留一份。
// 补导（手上只有历史出入库明细、没有当天的其余分表）靠它把 5 张表的输入凑齐，重跑一次引擎。
//
// 产品资料 / 出码率**不进快照**：补导时取当前生效字典（loadCleaningCache），
// 这样「更新字典后重算」与「补导重算」用的是同一份字典，不会退回旧口径。
// 行按清洗引擎的字段名原样存（键 = 分表 label），回放不做字段映射。

/** 进快照的分表（键与清洗引擎的 source.label 一致）
 *  产品资料也在内：它决定总表的行集合（左连接主表），补导必须沿用上次导入的那一份，
 *  否则「只补明细」会把 SKU 全集悄悄换掉（例如上次导了部分产品资料、字典却是全量）。
 *  出码率**不进快照**：它是换算系数，更新后回放历史就该按新系数重算，这是刻意的口径。 */
export const SNAPSHOT_SOURCE_LABELS = ['产品资料', '库存结存表', '欠货', '生产排单']

/**
 * 读快照：`{ capturedAt, dataDate, sources: { 分表: 行[] }, counts, bytes }`；没有 / 全坏时返回 null。
 * 单张分表解压失败只丢那一张，不整份作废（缺「欠货」仍然能跑，缺另外两张会在清洗阶段报缺表）。
 */
export async function readSplitSourceSnapshot() {
  try {
    const document = await readDocument(DOC_KEY_SPLIT_SOURCE_SNAPSHOT)
    if (!document?.sources) return null
    const sources = {}
    const counts = {}
    for (const label of SNAPSHOT_SOURCE_LABELS) {
      const stored = document.sources[label]
      if (!stored) continue
      try {
        // 三种形态都要认：server 模式的行数组、本机模式的 gzip 字节、
        // 以及早先被 JSON 序列化成 {"0":31,…} 的字节对象。
        let rows = null
        if (Array.isArray(stored)) {
          rows = stored
        } else {
          const bytes =
            stored instanceof Uint8Array
              ? stored
              : Uint8Array.from(Object.values(stored).map((value) => Number(value)))
          rows = JSON.parse(strFromU8(gunzipSync(bytes)))
        }
        if (!Array.isArray(rows) || !rows.length) continue
        sources[label] = rows
        counts[label] = rows.length
      } catch (error) {
        console.warn(`分表快照「${label}」解压失败，补导时按缺失处理`, error)
      }
    }
    if (!Object.keys(sources).length) return null
    return {
      capturedAt: document.capturedAt ?? '',
      dataDate: document.dataDate ?? '',
      sources,
      counts,
      bytes: document.bytes ?? 0,
    }
  } catch (error) {
    console.warn('读取分表快照失败，补导按缺失处理', error)
    return null
  }
}

/**
 * 写快照：正常导入成功后调用。一张表都没有行时不写（例如欠货本来就不导）。
 * 只收「本次确实给了文件」的表：产品资料走字典时没有文件，就不快照，补导继续用当时生效的字典。
 * @returns {Promise<{capturedAt: string, dataDate: string, counts: object, bytes: number}|null>}
 */
export async function writeSplitSourceSnapshot({ dataDate = '', sources = {} } = {}) {
  const packed = {}
  const counts = {}
  let bytes = 0
  for (const label of SNAPSHOT_SOURCE_LABELS) {
    const rows = sources?.[label]
    if (!Array.isArray(rows) || !rows.length) continue
    // server 模式的文档是 JSON：直接存行数组（Uint8Array 经 JSON.stringify 会变成 {"0":31,…}）；
    // 本机模式仍存 gzip 字节，省 IndexedDB 空间。
    const payload = isServerMode ? rows : gzipSync(strToU8(JSON.stringify(rows)), { level: 6 })
    packed[label] = payload
    counts[label] = rows.length
    bytes += isServerMode ? JSON.stringify(rows).length : payload.length
  }
  if (!Object.keys(packed).length) return null
  const capturedAt = new Date().toISOString()
  await writeDocument(DOC_KEY_SPLIT_SOURCE_SNAPSHOT, {
    capturedAt,
    dataDate: String(dataDate ?? ''),
    sources: packed,
    counts,
    bytes,
  })
  return { capturedAt, dataDate: String(dataDate ?? ''), counts, bytes }
}

export async function clearSplitSourceSnapshot() {
  await deleteDocument(DOC_KEY_SPLIT_SOURCE_SNAPSHOT)
}
