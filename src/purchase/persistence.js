import fileSettings from './settings.json'
import fileOrders from './orders.json'
import {
  flushNow,
  logDiag,
  pushDrafts,
  pushOrders,
  pushSetting,
  pushSubmitOrder,
} from '../cloud/sync.js'
import { normalizeOrders, normalizeSettings } from './validate.js'
import { defaultSkuAliases } from '@/data/inventoryItems'
import { DOC_KEY_ORDERS, writeDocument } from '@/data/repo.js'

// 与 src/stocking 同一套持久化策略：JSON 源文件是默认值，开发态设置写回磁盘，
// 构建产物里的设置走 localStorage；订单与草稿体积会涨到几十 MB，一律走 IndexedDB
// （localStorage 单源约 5 MB，装不下就会静默丢单）。
// orders.json 是出厂种子且必须为空（updatedAt 固定在 epoch，任何本机文档都比它新）；
// 开发态回写只写 orders.dev.json 这份调试镜像，不参与启动读取 —— 否则种子里会带着
// 上一个浏览器 / 端口下的真实订单，新 origin 一打开就继承别人的下单记录。

export const SETTINGS_FILE_NAME = 'purchaseSettings.json'
export const SETTINGS_SAVE_ENDPOINT = '/__purchase-settings/save'
export const SETTINGS_STORAGE_KEY = 'purchase-settings:v1'

export const ORDERS_FILE_NAME = 'purchaseOrders.json'
export const ORDERS_SAVE_ENDPOINT = '/__purchase-orders/save'
export const ORDERS_STORAGE_KEY = 'purchase-orders:v1'
// 订单只在小体量时留一份 localStorage 副本，超过就只认 IndexedDB。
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
    const raw = window.localStorage.getItem(storageKey)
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
    // 超过上限的文档不写 localStorage：IndexedDB 才是它的存储介质。
    if (limit > 0 && text.length > limit) {
      window.localStorage.removeItem(storageKey)
      return
    }
    window.localStorage.setItem(storageKey, text)
  } catch (error) {
    console.warn(`Failed to cache ${storageKey}`, error)
  }
}

function stampOf(value) {
  const stamp = Date.parse(value?.updatedAt ?? '')
  return Number.isFinite(stamp) ? stamp : 0
}

async function writeJsonFile(endpoint, value) {
  if (!import.meta.env.DEV) return false

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: `${JSON.stringify(value, null, 2)}\n`,
    })
    return response.ok
  } catch (error) {
    console.warn(`Failed to write ${endpoint}`, error)
    return false
  }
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
  // 启动时以读回的文档作为 diff 基线，避免把已有订单误判成"新增"推上去。
  seedOrderBaseline(currentOrders)
  return currentOrders
}

// 保存：先更新运行时与本地缓存，开发态再写回 src/purchase/settings.json。
export async function saveSettings(settings) {
  const next = normalizeSettings({ ...settings, updatedAt: new Date().toISOString() })
  currentSettings = next
  writeCache(SETTINGS_STORAGE_KEY, next)
  pushSetting(SETTINGS_STORAGE_KEY, next)
  const written = await writeJsonFile(SETTINGS_SAVE_ENDPOINT, next)
  return { settings: next, written }
}

// 上次已推到云端的订单 / 草稿快照，用来做细粒度 diff（不整份覆盖）。
let pushedOrders = null
let pushedDrafts = null

export function seedOrderBaseline(orders) {
  pushedOrders = { ...(orders?.orders ?? []) }
  pushedDrafts = JSON.parse(JSON.stringify(orders?.drafts ?? {}))
}

// 把订单变化推到云端：改动的按 id 更新，删除的按 id 删；草稿按 skuId 覆盖。
// 确认下单那一次由 submitOrders 走 pushSubmitOrder 原子通道，这里跳过（submit: true）。
function pushOrderDiff(next, { submit = false, submittedSkus = [] } = {}) {
  if (submit) {
    pushSubmitOrder(next.orders ?? [], submittedSkus)
    pushedOrders = { ...(next.orders ?? []) }
    pushedDrafts = JSON.parse(JSON.stringify(next.drafts ?? {}))
    return
  }

  const currentById = new Map((next.orders ?? []).map((o) => [String(o.id), o]))
  const previousById = new Map((pushedOrders ?? []).map((o) => [String(o.id), o]))
  const updates = []
  const deleteIds = []
  for (const [id, order] of currentById) {
    if (JSON.stringify(order) !== JSON.stringify(previousById.get(id))) updates.push(order)
  }
  for (const id of previousById.keys()) if (!currentById.has(id)) deleteIds.push(id)

  for (const [skuId, entries] of Object.entries(next.drafts ?? {})) {
    if (JSON.stringify(entries) !== JSON.stringify((pushedDrafts ?? {})[skuId])) {
      pushDrafts(skuId, entries)
    }
  }
  for (const skuId of Object.keys(pushedDrafts ?? {})) {
    if (!Object.prototype.hasOwnProperty.call(next.drafts ?? {}, skuId)) pushDrafts(skuId, [])
  }

  pushedOrders = { ...(next.orders ?? []) }
  pushedDrafts = JSON.parse(JSON.stringify(next.drafts ?? {}))
  if (updates.length || deleteIds.length) pushOrders(updates, deleteIds)
}

// 保存：先更新运行时，再落 IndexedDB（唯一真相），开发态顺手写回 src/purchase/orders.dev.json。
// persisted=false 表示本机数据没存住（例如隐私模式禁用 IndexedDB），调用方要提示用户。
export async function saveOrders(orders, options = {}) {
  const next = normalizePurchaseOrders({ ...orders, updatedAt: new Date().toISOString() })
  const previous = currentOrders
  currentOrders = next
  writeCache(ORDERS_STORAGE_KEY, next, { limit: ORDERS_CACHE_LIMIT })
  const persisted = await persistOrdersDocument(next)
  const written = await writeJsonFile(ORDERS_SAVE_ENDPOINT, next)
  // 首次运行还没有基线：用上一次运行时（种子 / 拉升时的文档）作为对比起点。
  if (pushedOrders === null && previous) seedOrderBaseline(previous)
  pushOrderDiff(next, options)
  return { orders: next, written, persisted }
}

// 删除订单：不等"差异比对"，直接把要删的 id 推上去并立刻冲刷。
// 差异比对依赖 pushedOrders 基线，一旦基线被别处的写入刷新过，
// 这次删除就会被判成"没有变化"而永远不上云（表现：本机删了，别人还在）。
export async function syncOrderDeletion(ids = []) {
  const list = [...new Set((ids ?? []).filter(Boolean).map(String))]
  if (!list.length) return true
  logDiag('delete-request', list.join(','))
  pushOrders([], list)
  const ok = await flushNow()
  if (!ok) logDiag('delete-unsynced', list.join(','))
  return ok
}

async function persistOrdersDocument(orders) {  try {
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
