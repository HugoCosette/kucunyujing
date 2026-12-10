// 销售明细：种子层与湖层。
//
// 为什么要分两层：分片表以 month 为主键，一个月只有一行。种子（2025-09 ~ 2026-12-02，
// 16 个月内置历史）如果直接写进湖里，导入一覆盖同一个月，种子那一版就永久没了 ——
// 之后「清空湖」只能回到空，回不到种子。所以：
//
//   种子层 STORE_SEED        只读，随代码 / 云端下发，永不因为导入或清空而改变；
//   湖层   STORE_SALES_LEDGER  = 种子 ⊕ 真实导入（按日合并，同一天真实优先）。
//
// 「清空数据」= 丢掉真实部分 → 湖重新由种子合成 → 所有人看到 2025-09~2026-12-02。
// 云端对应两张表：kucun_seed_shards（种子，只读）与 kucun_shards（真实分片，可清空）。
import { gunzipSync, gzipSync, strFromU8, strToU8 } from 'fflate'
import { SALES_LEDGER_FIELDS } from '@/cleaning/engine'
import { STORE_SEED, STORE_SALES_LEDGER, dbClear, dbGetAll, dbPut } from './db.js'
import {
  LEDGER_ORIGIN_IMPORT,
  LEDGER_ORIGIN_SEED,
  rebuildLedgerIndexLocal,
} from './ledgerIndex.js'

const DAY_INDEX = SALES_LEDGER_FIELDS.indexOf('做账日期')

/** 行数组 → 分片记录（与 salesLedger.writeSalesLedgerShard 同构，便于互换） */
export function shardOf(month, rows, origin = LEDGER_ORIGIN_IMPORT) {
  const ordered = [...rows].sort((left, right) => {
    const a = left[DAY_INDEX] ?? ''
    const b = right[DAY_INDEX] ?? ''
    return a < b ? -1 : a > b ? 1 : 0
  })
  const days = [...new Set(ordered.map((values) => values[DAY_INDEX]).filter(Boolean))].sort()
  const bytes = gzipSync(strToU8(JSON.stringify(ordered)), { level: 6 })
  return {
    month,
    rows: bytes,
    rowCount: ordered.length,
    days,
    minDay: days[0] ?? '',
    maxDay: days[days.length - 1] ?? '',
    bytes: bytes.length,
    origin,
    dirty: false,
    updatedAt: new Date().toISOString(),
  }
}

/** 分片记录 → 行数组。rows 可能是 Uint8Array（本机）或已解压的行数组。 */
export function rowsOf(record) {
  const raw = record?.rows
  if (Array.isArray(raw)) return raw
  if (!raw) return []
  try {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
    return JSON.parse(strFromU8(gunzipSync(bytes)))
  } catch (error) {
    console.warn(`明细分片 ${record?.month ?? '?'} 解压失败，按空处理`, error)
    return []
  }
}

// ---- 种子层 ----

export async function readSeedShards() {
  return (await dbGetAll(STORE_SEED)) ?? []
}

export async function hasSeedShards() {
  return (await readSeedShards()).length > 0
}

export async function writeSeedShards(records = []) {
  let written = 0
  for (const record of records) {
    if (!record?.month) continue
    await dbPut(STORE_SEED, {
      month: record.month,
      rows: record.rows,
      rowCount: record.rowCount ?? record.row_count ?? 0,
      days: record.days ?? [],
      minDay: record.minDay ?? record.min_day ?? '',
      maxDay: record.maxDay ?? record.max_day ?? '',
      bytes: record.bytes ?? 0,
      updatedAt: record.updatedAt ?? record.updated_at ?? new Date().toISOString(),
    })
    written += 1
  }
  return written
}

export async function clearSeedShards() {
  await dbClear(STORE_SEED)
}

// ---- 合成 ----

/**
 * 湖 = 种子 ⊕ 真实分片。
 *
 * 规则（纯函数，便于单测）：
 *   - 只有真实没有种子的月 → 原样用真实（新增的月份）；
 *   - 只有种子没有真实的月 → 原样用种子压缩字节（不用解压，省钱）；
 *   - 两边都有 → 解压合并：真实出现过的「天」整段替换种子，种子其余天保留。
 *     同一天以导入为准：导入的是本团队的最新流水，内置历史是随包下发的基线。
 *
 * @returns {{month:string, rows:Uint8Array, rowCount:number, days:string[], minDay:string, maxDay:string, bytes:number, origin:string, dirty:boolean, updatedAt:string}[]}
 */
export function composeShards(seedRecords = [], realRecords = []) {
  const byMonth = new Map()
  for (const seed of seedRecords) {
    if (seed?.month) byMonth.set(seed.month, { seed, real: null })
  }
  for (const real of realRecords) {
    if (!real?.month) continue
    const slot = byMonth.get(real.month)
    if (slot) slot.real = real
    else byMonth.set(real.month, { seed: null, real })
  }

  const out = []
  for (const [month, { seed, real }] of byMonth) {
    if (!real) {
      out.push({
        month,
        rows: seed.rows,
        rowCount: seed.rowCount ?? 0,
        days: seed.days ?? [],
        minDay: seed.minDay ?? '',
        maxDay: seed.maxDay ?? '',
        bytes: seed.bytes ?? 0,
        origin: LEDGER_ORIGIN_SEED,
        dirty: false,
        updatedAt: seed.updatedAt ?? null,
      })
      continue
    }
    if (!seed) {
      // 种子里没有这个月（后来新增的月份）：直接用真实字节，不用解压重压。
      out.push({
        month,
        rows: real.rows,
        rowCount: real.rowCount ?? 0,
        days: real.days ?? [],
        minDay: real.minDay ?? '',
        maxDay: real.maxDay ?? '',
        bytes: real.bytes ?? 0,
        origin: LEDGER_ORIGIN_IMPORT,
        dirty: false,
        updatedAt: real.updatedAt ?? null,
      })
      continue
    }
    const realRows = rowsOf(real)
    const realDays = new Set(realRows.map((values) => values[DAY_INDEX]).filter(Boolean))
    const seedRows = rowsOf(seed).filter((values) => !realDays.has(values[DAY_INDEX]))
    out.push(shardOf(month, [...seedRows, ...realRows], LEDGER_ORIGIN_IMPORT))
  }
  return out.sort((left, right) => String(left.month).localeCompare(String(right.month)))
}

/**
 * 按「种子 + 真实分片」重建本机湖并重建索引。
 *
 * 用于两处：
 *   1. 拉取云端后（云端真实分片是唯一真源）；
 *   2. 清空数据后（真实分片为空 → 湖 = 纯种子）。
 * 不推云端：湖是派生物，云端只存种子与真实分片两份源数据。
 */
export async function rebuildLedgerFromSources(realRecords = []) {
  const seeds = await readSeedShards()
  const composed = composeShards(seeds, realRecords)
  await dbClear(STORE_SALES_LEDGER)
  for (const record of composed) await dbPut(STORE_SALES_LEDGER, record)
  await rebuildLedgerIndexLocal()
  return composed.length
}

/**
 * 用「本机种子 + 本机真实分片」重组湖。
 * 迁移 / 种子刚灌完时用：本机湖里还是旧的混装数据，重算一遍就归到两层模型上。
 */
export async function rebuildFromLocal() {
  const records = (await dbGetAll(STORE_SALES_LEDGER)) ?? []
  const real = records.filter((record) => record?.origin === LEDGER_ORIGIN_IMPORT)
  return rebuildLedgerFromSources(real)
}
