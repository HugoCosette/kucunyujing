import fileSettings from './settings.json'
import fileOrders from './orders.json'
import { normalizeOrders, normalizeSettings } from './validate.js'
import { defaultSkuAliases } from '@/data/inventoryItems'
import {
  DOC_KEY_ORDERS,
  readSettingText,
  removeSettingText,
  writeDocument,
  writeSettingText,
} from '@/data/repo.js'

// 与 src/stocking 同一套持久化策略：JSON 源文件是默认值，运行时的设置走 repo 的 settings 段
// （本机 localStorage / 服务端文档）；订单与草稿体积会涨到几十 MB，一律走 documents 段
// （localStorage 单源约 5 MB，装不下就会静默丢单）。
// orders.json 是出厂种子且必须为空（updatedAt 固定在 epoch，任何本机文档都比它新）；
// 开发态也不再回写任何 src/*.json，避免把种子写脏、误提交真实订单。

export const SETTINGS_FILE_NAME = 'purchaseSettings.json'
export const SETTINGS_STORAGE_KEY = 'purchase-settings:v1'

export const ORDERS_FILE_NAME = 'purchaseOrders.json'
export const ORDERS_STORAGE_KEY = 'purchase-orders:v1'
// 订单只在小体量时留一份 localStorage 副本，超过就只认 documents 段。
const ORDERS_CACHE_LIMIT = 1024 * 1024

let currentSettings = null
let currentOrders = null

function normalizePurchaseOrders(value, options) {
  if (!value || typeof value !== 'object') return normalizeOrders(value, options)

  const drafts = Object.fromEntries(
    Object.entries(value.drafts ?? {}).map(([skuId, entries]) => [
      defaultSkuAliases.get(skuId)?.skuId ?? skuId,
      entries,
    ]),
  )
  const orders = Array.isArray(value.orders)
    ? value.orders.map((order) => {
        const details = defaultSkuAliases.get(order?.skuId)
        return details
          ? {
              ...order,
              skuId: details.skuId,
              product: order.product || details.product,
              color: order.color || details.color,
            }
          : order
      })
    : value.orders

  return normalizeOrders({ ...value, drafts, orders }, options)
}

function readCache(storageKey, normalize) {
  try {
    const raw = readSettingText(storageKey)
    if (!raw) return null
    return normalize(JSON.parse(raw))
  } catch (error) {
    console.warn(`Failed to read cached ${storageKey}`, error)
    return null
  }
}

function writeCache(storageKey, value, { limit = 0 } = {}) {
  try {
    const text = JSON.stringify(value)
    // 超过上限的文档不写 settings 段：documents 段才是它的存储介质。
    if (limit > 0 && text.length > limit) {
      removeSettingText(storageKey)
      return
    }
    return writeSettingText(storageKey, text)
  } catch (error) {
    console.warn(`Failed to cache ${storageKey}`, error)
  }
}

function stampOf(value) {
  const stamp = Date.parse(value?.updatedAt ?? '')
  return Number.isFinite(stamp) ? stamp : 0
}

function downloadJson(fileName, value) {
  const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function loadSettings() {
  if (currentSettings) return currentSettings

  const fileSnapshot = normalizeSettings(fileSettings)
  const cached = readCache(SETTINGS_STORAGE_KEY, normalizeSettings)
  currentSettings = cached && stampOf(cached) > stampOf(fileSnapshot) ? cached : fileSnapshot
  return currentSettings
}

export function getSettings() {
  return loadSettings()
}

export function setSettingsRuntime(settings) {
  currentSettings = normalizeSettings(settings)
  return currentSettings
}

/** server 模式：别人改了下单设置，丢掉运行时缓存重读 */
export function refreshSettings() {
  currentSettings = null
  return loadSettings()
}

export function loadOrders() {
  if (currentOrders) return currentOrders

  // 种子恒为空：本机没有任何订单时才走到它，返回空文档（0 张分订单）。
  const fileSnapshot = normalizePurchaseOrders(fileOrders)
  const cached = readCache(ORDERS_STORAGE_KEY, normalizePurchaseOrders)
  currentOrders = cached && stampOf(cached) > stampOf(fileSnapshot) ? cached : fileSnapshot
  return currentOrders
}

export function getOrders() {
  return loadOrders()
}

export function setOrdersRuntime(orders) {
  currentOrders = normalizePurchaseOrders(orders)
  return currentOrders
}

// 保存：更新运行时并写入 repo 的 settings 段；written 恒为 false（不再回写源文件）。
export async function saveSettings(settings) {
  const next = normalizeSettings({ ...settings, updatedAt: new Date().toISOString() })
  currentSettings = next
  await writeCache(SETTINGS_STORAGE_KEY, next)
  return { settings: next, written: false }
}

// 保存：更新运行时，再落 documents 段（订单的唯一真相）。
// persisted=false 表示没存住（例如服务端不可用 / 配额不足），调用方要提示用户。
export async function saveOrders(orders) {
  const next = normalizePurchaseOrders({ ...orders, updatedAt: new Date().toISOString() })
  currentOrders = next
  writeCache(ORDERS_STORAGE_KEY, next, { limit: ORDERS_CACHE_LIMIT })
  const persisted = await persistOrdersDocument(next)
  return { orders: next, written: false, persisted }
}

async function persistOrdersDocument(orders) {
  try {
    await writeDocument(DOC_KEY_ORDERS, orders)
    return true
  } catch (error) {
    console.warn('Failed to persist purchase orders', error)
    return false
  }
}

export function exportSettingsFile(settings) {
  downloadJson(SETTINGS_FILE_NAME, normalizeSettings(settings))
}

export function importSettingsFile(textContent) {
  return normalizeSettings(JSON.parse(textContent))
}

export function exportOrdersFile(orders) {
  downloadJson(ORDERS_FILE_NAME, normalizePurchaseOrders(orders))
}
