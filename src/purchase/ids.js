// 唯一标识生成器：所有「运行时新建」的 id 都从这里出。
//
// 现在是本机生成（改造前的格式原样保留）。服务器版改由服务端发号
// （订单 PO-YYYYMMDD-NN、批次 / 分订单 / 到货记录 ULID），到时只改这一个文件 ——
// store 与页面只认这里的函数名，不自己拼 id。
//
// 注意：时间戳不在这里。订单 / 到货 / 撤销的时间取 `businessNowIso()`（业务日），
// 不是系统时间；服务端版由服务端打时间并回传。

function seed() {
  return Date.now().toString(36)
}

/** 一批订单共用的种子：batchId 与这批订单的 id 用同一个种子，便于按批归组 */
export function newBatchSeed() {
  return seed()
}

export function batchIdOf(batchSeed) {
  return `bt-${batchSeed}`
}

export function orderIdOf(batchSeed, index) {
  return `so-${batchSeed}-${index}`
}

/** 到货记录：同一次操作里的多条用 index 区分 */
export function newReceiptId(index = 1) {
  return `rc-${seed()}-${index}`
}

/** 分订单草稿条目（还不是订单；确认下单时才用 orderIdOf 生成正式 id） */
export function newDraftEntryId(index = 1) {
  return `so-${seed()}-${index}`
}

/** 幂等键：确认下单防双击 / 重试重复建单 */
export function newIdempotencyKey() {
  const api = globalThis.crypto
  if (api?.randomUUID) return api.randomUUID()
  return `idem-${seed()}-${Math.random().toString(36).slice(2, 8)}`
}

/** 事实层快照 */
export function newSnapshotId() {
  return `snap-${seed()}-${Math.random().toString(36).slice(2, 6)}`
}

/** 备货方案（stocking-config 里的一套配置） */
export function newProfileId() {
  return `profile-${seed()}`
}
