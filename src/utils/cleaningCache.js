import ratesUrl from '../../tools/cleaning/cache/rates.json?url'
import metaUrl from '../../tools/cleaning/cache/meta.json?url'
import productMasterUrl from '../../tools/cleaning/cache/productMaster.json?url'
import { readCleaningDictionaryOverride } from '@/data/cleaningDictionary'

// 出码率 / 产品资料是清洗口径的「稳定字典」，分两层：
//   ① 内置字典：跟着 tools/cleaning/cache/ 随代码发布（只读）；
//   ② 本机覆盖：配置板块「SKU 字典与出码率」单独导入后写入 IndexedDB，刷新/重启都在。
// 导入分表时没选这两个文件，就用「本机覆盖优先，否则内置」的生效字典。
// ?url 让它们作为独立资源按需加载，不会内联进主 bundle。
export const CLEANING_CACHE_ROLE_IDS = ['产品资料', 'rates']

let bundledPromise = null
let effectivePromise = null

async function fetchJson(url, label) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`清洗缓存「${label}」读取失败（${response.status}）`)
  return response.json()
}

/** 随代码发布的内置字典：{ rates, productMaster, meta, source: 'bundled' } */
export function loadBundledCleaningCache() {
  if (!bundledPromise) {
    bundledPromise = Promise.all([
      fetchJson(ratesUrl, '出码率'),
      fetchJson(productMasterUrl, '产品资料'),
      fetchJson(metaUrl, '元信息').catch(() => null),
    ])
      .then(([rates, productMaster, meta]) => ({
        rates: Array.isArray(rates) ? rates : [],
        productMaster: Array.isArray(productMaster) ? productMaster : [],
        meta: meta ?? null,
        source: 'bundled',
      }))
      .catch((error) => {
        bundledPromise = null
        throw error
      })
  }
  return bundledPromise
}

async function loadOverrideCleaningCache() {
  try {
    return await readCleaningDictionaryOverride()
  } catch (error) {
    // IndexedDB 不可用（隐私模式 / 老浏览器）时退回内置字典，不影响正常导入。
    console.warn('读取本机清洗字典失败，改用内置字典', error)
    return null
  }
}

/** 生效字典：本机覆盖优先，否则内置。{ rates, productMaster, meta, source: 'bundled'|'override' } */
export function loadCleaningCache() {
  if (!effectivePromise) {
    effectivePromise = Promise.all([loadBundledCleaningCache(), loadOverrideCleaningCache()])
      .then(([bundled, override]) => {
        if (!override) return bundled
        return {
          rates: override.rates,
          productMaster: override.productMaster,
          meta: {
            updatedAt: override.updatedAt,
            rates: override.rates.length,
            productMaster: override.productMaster.length,
            sourceFiles: override.sourceFiles,
          },
          source: 'override',
        }
      })
      .catch((error) => {
        effectivePromise = null
        throw error
      })
  }
  return effectivePromise
}

/** 写入 / 恢复本机字典后调用，让下一次清洗和面板刷新读到新值 */
export function invalidateCleaningCache() {
  effectivePromise = null
}

export function isCachedRole(roleId) {
  return CLEANING_CACHE_ROLE_IDS.includes(roleId)
}

/**
 * 字典体检：条数、来源，以及「码单位但没有出码率」的 SKU 数
 * （这些 SKU 清洗时会被剔除，界面要提前说一句，而不是等用户发现少了 SKU）。
 * @returns {Promise<{productMaster: number, rates: number, source: string, updatedAt: string, missingRateSkuCount: number}>}
 */
export async function readCleaningCacheStatus() {
  const cache = await loadCleaningCache()
  const rateNames = new Set(
    (cache.rates ?? []).map((row) => String(row?.品名 ?? '').trim()).filter(Boolean),
  )
  let missingRateSkuCount = 0
  for (const row of cache.productMaster ?? []) {
    if (String(row?.单位 ?? '').trim() !== '码') continue
    if (!rateNames.has(String(row?.品名 ?? '').trim())) missingRateSkuCount += 1
  }
  return {
    productMaster: cache.productMaster?.length ?? 0,
    rates: cache.rates?.length ?? 0,
    source: cache.source ?? '',
    updatedAt: cache.meta?.updatedAt ?? '',
    missingRateSkuCount,
  }
}
