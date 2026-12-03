import { onBeforeUnmount, ref, shallowRef } from 'vue'
import { loadCleaningCache } from '@/utils/cleaningCache'
import { readSalesLedgerIndex } from '@/data/salesLedger'

// 差异对照的状态与结果缓存：湖或字典没变就不重算（进面板秒开），点「重算」强制刷新。
export function useDictionaryDiff() {
  const result = shallowRef(null)
  const loading = ref(false)
  const error = ref('')
  const progress = ref({ percent: 0, message: '' })
  const meta = ref({ months: 0, rowCount: 0, dictSource: '', dictUpdatedAt: '' })

  let worker = null
  let cachedKey = ''
  let pending = null

  async function stampOf() {
    const [entries, dict] = await Promise.all([readSalesLedgerIndex(), loadCleaningCache()])
    const ledgerStamp = entries
      .map((entry) => `${entry.month}:${entry.rowCount ?? 0}:${entry.updatedAt ?? ''}`)
      .join(',')
    return {
      key: `${ledgerStamp}#${dict.source}#${dict.meta?.updatedAt ?? 'bundled'}#${dict.productMaster?.length ?? 0}#${dict.rates?.length ?? 0}`,
      dict,
      months: entries.length,
    }
  }

  function ensureWorker() {
    if (worker) return worker
    worker = new Worker(new URL('../workers/dictDiffWorker.js', import.meta.url), { type: 'module' })
    return worker
  }

  function dispose() {
    worker?.terminate()
    worker = null
  }

  async function refresh({ force = false } = {}) {
    if (pending) return pending
    const { key, dict, months } = await stampOf()
    meta.value = {
      months,
      rowCount: meta.value.rowCount,
      dictSource: dict.source ?? '',
      dictUpdatedAt: dict.meta?.updatedAt ?? '',
    }
    if (!months) {
      cachedKey = key
      result.value = null
      return null
    }
    if (!force && cachedKey === key && result.value) return result.value

    loading.value = true
    error.value = ''
    progress.value = { percent: 0, message: '准备比对…' }
    pending = new Promise((resolve) => {
      const instance = ensureWorker()
      instance.onmessage = (event) => {
        const payload = event.data ?? {}
        if (payload.type === 'progress') {
          progress.value = { percent: payload.percent ?? 0, message: payload.message ?? '' }
          return
        }
        if (payload.type === 'error') {
          error.value = payload.message ?? '差异对照计算失败'
          loading.value = false
          pending = null
          resolve(null)
          return
        }
        if (payload.type === 'done') {
          result.value = payload.result ?? null
          meta.value = {
            ...meta.value,
            months: payload.months ?? 0,
            rowCount: payload.rowCount ?? 0,
          }
          cachedKey = key
          loading.value = false
          progress.value = { percent: 100, message: '' }
          pending = null
          resolve(result.value)
        }
      }
      instance.onerror = (event) => {
        error.value = event.message || '差异对照计算失败'
        loading.value = false
        pending = null
        resolve(null)
      }
      instance.postMessage({
        type: 'audit',
        productMaster: dict.productMaster ?? [],
        rates: dict.rates ?? [],
      })
    })
    return pending
  }

  onBeforeUnmount(dispose)

  return { result, loading, error, progress, meta, refresh, dispose }
}
