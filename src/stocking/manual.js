import fileManual from './manualSkus.json'
import { readSettingText, writeSettingText } from '@/data/repo.js'
import { AUTO_OVERRIDE_MODE_ID } from './constants.js'
import { normalizeConfig } from './validate.js'

// 手动清单：唯一标识 → { modeId, coefficients }。
// 它描述"人对商品的长期决定"，所以独立成一份数据，跨导入、跨刷新都有效；
// 写入走 repo 的 settings 段（本机 localStorage / 服务端文档），源文件只是默认值。
export const MANUAL_FILE_NAME = 'manualSkus.json'
export const MANUAL_STORAGE_KEY = 'stocking-manual:v1'

let currentManual = null

function toNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function normalizeEntry(entry, config) {
  if (!entry || typeof entry !== 'object') return null
  const modeId = String(entry.modeId ?? '').trim()
  if (!modeId) return null

  // 哨兵：专属品被人工显式改成「自动」，只记这一条，不代表任何手动模式。
  if (modeId === AUTO_OVERRIDE_MODE_ID) return { modeId }

  const modes = normalizeConfig(config).strategies.find((s) => s.behavior === 'manual')?.modes ?? []
  const mode = modes.find((item) => item.id === modeId)
  if (!mode) return null

  // 订单货不使用系数：只记模式归属，切换模式后不会残留上一次的系数。
  if (mode.behavior === 'order') return { modeId }

  const source = entry.coefficients ?? mode.defaultCoefficients ?? {}
  const coefficients = {
    redLine: toNumber(source.redLine),
    normal: toNumber(source.normal),
    peak: toNumber(source.peak),
  }
  return { modeId, coefficients }
}

// 归一化：丢弃无法识别的模式、补全结构，保证 items 一定是普通对象。
export function normalizeManualSkus(manual, config) {
  const source = manual && typeof manual === 'object' ? manual : {}
  const items = {}
  const rawItems = source.items && typeof source.items === 'object' ? source.items : {}

  for (const [skuId, entry] of Object.entries(rawItems)) {
    const key = String(skuId ?? '').trim()
    if (!key) continue
    const normalized = normalizeEntry(entry, config)
    if (normalized) items[key] = normalized
  }

  return {
    version: 1,
    updatedAt:
      typeof source.updatedAt === 'string' ? source.updatedAt : new Date().toISOString(),
    items,
  }
}

function readCache() {
  try {
    const raw = readSettingText(MANUAL_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return { ...parsed, updatedAt: parsed?.updatedAt }
  } catch (error) {
    console.warn('Failed to read cached manual skus', error)
    return null
  }
}

function writeCache(manual) {
  return writeSettingText(MANUAL_STORAGE_KEY, JSON.stringify(manual))
}

function stampOf(manual) {
  const stamp = Date.parse(manual?.updatedAt ?? '')
  return Number.isFinite(stamp) ? stamp : 0
}

export function loadManualSkus(config) {
  if (currentManual) return currentManual

  const fileSnapshot = normalizeManualSkus(fileManual, config)
  const cached = readCache()
  currentManual =
    cached && stampOf(cached) > stampOf(fileSnapshot)
      ? normalizeManualSkus(cached, config)
      : fileSnapshot
  return currentManual
}

// 保存：更新运行时并写入 repo 的 settings 段；written 恒为 false（不再回写源文件）。
export async function saveManualSkus(manual, config) {
  const next = normalizeManualSkus(
    { ...manual, updatedAt: new Date().toISOString() },
    config,
  )
  currentManual = next
  await writeCache(next)
  return { manual: next, written: false }
}

export function setManualRuntime(manual, config) {
  currentManual = normalizeManualSkus(manual, config)
  return currentManual
}

/** server 模式：别人改了手动清单，丢掉运行时缓存重读 */
export function refreshManualSkus(config) {
  currentManual = null
  return loadManualSkus(config)
}

export function exportManualFile(manual, config) {
  const target = normalizeManualSkus(manual, config)
  const blob = new Blob([`${JSON.stringify(target, null, 2)}\n`], {
    type: 'application/json',
  })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = MANUAL_FILE_NAME
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

// 导入后统计：清单里有、当前数据里已经不存在的唯一标识（悬空记录）。
export function findDanglingSkuIds(manual, items) {
  const existing = new Set(
    (items ?? []).map((item) => String(item?.skuId ?? '').trim()).filter(Boolean),
  )
  return Object.keys(manual?.items ?? {}).filter((skuId) => !existing.has(skuId))
}
