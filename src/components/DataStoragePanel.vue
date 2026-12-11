<script setup>
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useInventoryStore } from '@/stores/inventory'
import { usePurchaseStore } from '@/stores/purchase'
import {
  MAX_SNAPSHOTS,
  deleteSnapshot,
  getStorageSummary,
  requestPersistence,
  switchSnapshot,
} from '@/data/persistence'
import { exportAllData, importAllData } from '@/data/transfer'
import { pushLedgerToCloud, readSalesLedgerSummary } from '@/data/salesLedger'
import { useSalesLedgerBackfill } from '@/composables/useSalesLedgerBackfill'
import { clearTeamLedger } from '@/cloud/sync'
import { cloudEnabled } from '@/cloud/client'

// 「登录即可看」= 打开页面就是上次的库存 + 需安排 + 订单，不再需要导入。
// 这一页只做透明度与兜底：占用多少、什么时候导入的、导出一份留底、彻底清空。
const inventoryStore = useInventoryStore()
const purchaseStore = usePurchaseStore()

// 团队级清空：本机湖先重建成纯种子 → 重算快照（列表回到种子状态）→ 最后清云端真实分片。
// 顺序不能反：先清云端的话，重算跑到一半就被别的端的版本变更触发的刷新打断。
const clearingTeam = ref(false)
const backfill = useSalesLedgerBackfill({
  // 清空必须等快照完整落盘并推到云端，再去清云端分片：否则别的端可能拿到「指针已换、快照没传完」。
  awaitSnapshot: true,
  onApplied: async () => {
    if (!clearingTeam.value) return
    clearingTeam.value = false
    try {
      await clearTeamLedger()
      ElMessage.success('销售湖已清空，已回到内置明细；其它端刷新后同步')
      window.setTimeout(() => window.location.reload(), 900)
    } catch (error) {
      ElMessage.error(`清空云端失败：${error?.message ?? error}`)
    }
  },
})

const summary = ref({
  supported: true,
  persistent: false,
  snapshots: [],
  activeSnapshotId: null,
  storage: null,
  error: '',
})
const fileInput = ref(null)
const pushing = ref(false)

async function refresh() {
  summary.value = await getStorageSummary()
}

onMounted(() => {
  void refresh()
  void loadLedgerSummary()
})

const itemCount = computed(() => inventoryStore.inventoryItems.length)
const skuCount = computed(() => {
  const ids = new Set()
  for (const item of inventoryStore.inventoryItems) {
    const skuId = String(item.skuId ?? '').trim()
    if (skuId) ids.add(skuId)
  }
  return ids.size
})
const plannedCount = computed(
  () => inventoryStore.inventoryItems.filter((item) => Number(item.planned) > 0).length,
)
const orderCount = computed(() => purchaseStore.orders.orders.length)
const draftSkuCount = computed(() => Object.keys(purchaseStore.orders.drafts ?? {}).length)

// 明细湖就是团队的真实数据，只分两个来源：内置历史（随包下发，团队共用一份）与用户导入。
// 卡片直接报总量，有导入时补一句「导入 N 月」——不把内置那部分说成演示数据。
const ledgerSummary = ref(null)
const ledgerText = computed(() => {
  const one = ledgerSummary.value
  if (!one || !one.months) return '待载入'
  const imported = one.realMonths ? ` · 导入 ${one.realMonths} 月` : ''
  const pending = one.pendingMonths?.length ? ` · ${one.pendingMonths.length} 月待上传` : ''
  return `${one.months} 个月 · ${one.rowCount.toLocaleString('zh-CN')} 行 · ${formatBytes(one.bytes)}${imported}${pending}`
})
const ledgerHint = computed(() => {
  const one = ledgerSummary.value
  if (!one || !one.months) return '销售明细湖还没有数据：内置历史会在打开页面时自动载入'
  const parts = [
    `覆盖 ${one.from} ~ ${one.to}，共 ${one.months} 个月 / ${one.rowCount.toLocaleString('zh-CN')} 行`,
  ]
  if (one.seedMonths) parts.push(`其中 ${one.seedMonths} 个月是内置历史（随程序下发，团队共用一份）`)
  if (one.realMonths) parts.push(`其中 ${one.realMonths} 个月来自导入`)
  if (one.pendingMonths?.length) parts.push(`${one.pendingMonths.length} 个月还没传到云端`)
  return parts.join('；')
})
const hasImportedLedger = computed(() => Boolean(ledgerSummary.value?.realMonths))

async function loadLedgerSummary() {
  try {
    ledgerSummary.value = await readSalesLedgerSummary()
  } catch (error) {
    console.warn('读取明细湖概览失败', error)
    ledgerSummary.value = null
  }
}

const statusText = computed(() => {
  if (!summary.value.supported) return '不可用'
  return summary.value.persistent ? '已持久化' : '本机保存（未申请持久配额）'
})

const usageText = computed(() => {
  const storage = summary.value.storage
  if (!storage || !storage.quota) return '未知'
  return `${formatBytes(storage.usage)} / ${formatBytes(storage.quota)}`
})

function formatBytes(size) {
  const value = Number(size)
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let index = 0
  let rest = value
  while (rest >= 1024 && index < units.length - 1) {
    rest /= 1024
    index += 1
  }
  return `${rest >= 10 || index === 0 ? Math.round(rest) : rest.toFixed(1)} ${units[index]}`
}

function formatTime(iso) {
  const date = new Date(iso ?? '')
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error ?? '未知错误')
}

async function requestPersist() {
  const granted = await requestPersistence()
  await refresh()
  if (granted) ElMessage.success('已获得持久化配额')
  else ElMessage.warning('浏览器暂时没有授予持久化配额，数据仍会保存，但请定期导出留底')
}

async function handleExport() {
  try {
    await exportAllData()
    ElMessage.success('已导出全量数据，可留作换机或清缓存前的备份')
  } catch (error) {
    ElMessage.error(`导出失败：${errorText(error)}`)
  }
}

function triggerImport() {
  fileInput.value?.click()
}

async function handleImportFile(event) {
  const file = event.target.files?.[0]
  event.target.value = ''
  if (!file) return

  try {
    await ElMessageBox.confirm(
      '导入会覆盖本机的导入数据、需安排与订单，确定继续？',
      '导入全部数据',
      { type: 'warning', confirmButtonText: '导入', cancelButtonText: '取消' },
    )
  } catch {
    return
  }

  try {
    await importAllData(await file.text())
    ElMessage.success('已导入，正在重新加载')
    window.setTimeout(() => window.location.reload(), 400)
  } catch (error) {
    ElMessage.error(`导入失败：${errorText(error)}`)
  }
}

async function handleSwitch(entry) {
  try {
    await ElMessageBox.confirm(
      `切回到 ${formatTime(entry.createdAt)} 导入的数据？需安排与订单不受影响。`,
      '切回历史快照',
      { type: 'warning', confirmButtonText: '切回', cancelButtonText: '取消' },
    )
  } catch {
    return
  }

  try {
    await switchSnapshot(entry.id)
    ElMessage.success('已切换，正在重新加载')
    window.setTimeout(() => window.location.reload(), 400)
  } catch (error) {
    ElMessage.error(`切回失败：${errorText(error)}`)
  }
}

async function handleDelete(entry) {
  try {
    await ElMessageBox.confirm(
      `删除 ${formatTime(entry.createdAt)} 的导入快照？需安排与订单不受影响。`,
      '删除快照',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }

  try {
    await deleteSnapshot(entry.id)
    await refresh()
    ElMessage.success('已删除')
  } catch (error) {
    ElMessage.error(`删除失败：${errorText(error)}`)
  }
}

async function handlePushLedger() {
  if (pushing.value) return
  pushing.value = true
  try {
    // 全量重推导入分片（本机导过的月份）。内置历史不走这条路：它在 kucun_seed_shards 里
    // 团队只有一份，由种子层同步负责，重推它只会白传 7 MB。
    const result = await pushLedgerToCloud({ all: true })
    if (result.done) {
      ElMessage.success(
        `已推送 ${result.months} 个月导入数据（${result.rows.toLocaleString('zh-CN')} 行）到云端，其它端刷新后即可看到`,
      )
    } else {
      ElMessage.warning('明细湖还在上传，会自动续传（关页面也不会丢，下次打开接着推）')
    }
    await Promise.all([loadLedgerSummary(), refresh()])
  } catch (error) {
    ElMessage.error(`推送失败：${errorText(error)}`)
  } finally {
    pushing.value = false
  }
}

/**
 * 团队级清空：所有人回到「内置基线」。
 *   1. 分表快照换成内置的库存结存 / 生产排期，湖重建成纯内置历史（种子层只读，不动）；
 *   2. 日期三件套回退到基线（数据日 = 快照数据日，业务日 = +1，已结算日 = 数据日）；
 *   3. 用「内置历史湖 + 内置基线快照」重算，列表 = 基线那天的结存；
 *   4. 重算完成后才清云端导入分片 —— 各端刷新时看到的就是同一份基线。
 * 日期必须跟着回退：只清湖不改日期，下一次导入会拿旧数据日当基准，把更早的表判成「回退」。
 */
async function handleClearTeam() {
  if (clearingTeam.value || backfill.progress.running) return
  try {
    await ElMessageBox.confirm(
      '会清空云端销售明细湖里由导入写入的数据，所有同事刷新后都会回到内置基线（销售明细到 2026-12-02、库存结存与生产排期取 2026-12-03 那份），并按它重算备货列表。内置数据是团队共用的只读资产，不会被删除；之后导入三张分表即可覆盖同期数据。确定继续？',
      '清空销售湖（影响所有人）',
      { type: 'warning', confirmButtonText: '清空并回到内置', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  clearingTeam.value = true
  try {
    await backfill.resetToBaseline()
    await backfill.recomputeAll()
    // 没有分表快照时 recomputeAll 会提示「先在需求表导入一次」，此时不会触发 onApplied，
    // 兜底把云端清掉并把标志复位，避免按钮永久卡住。
    if (clearingTeam.value && !backfill.progress.running) {
      clearingTeam.value = false
      await clearTeamLedger()
      ElMessage.warning('销售湖已清空并回到内置明细；本机没有可复用的分表快照，列表要等下次导入才更新')
    }
  } catch (error) {
    clearingTeam.value = false
    ElMessage.error(`清空失败：${error?.message ?? error}`)
  }
}
</script>

<template>
  <section class="panel">
    <div class="panel__head">
      <h2 class="panel__title">数据与同步</h2>
      <div class="panel__head-actions">
        <button type="button" class="btn btn--sm" @click="refresh">刷新</button>
      </div>
    </div>

    <div class="panel__body">
      <div class="storage-grid">
        <div class="storage-card">
          <span class="storage-card__label">存储状态</span>
          <strong class="storage-card__value">{{ statusText }}</strong>
        </div>
        <div class="storage-card">
          <span class="storage-card__label">站点占用</span>
          <strong class="storage-card__value">{{ usageText }}</strong>
        </div>
        <div class="storage-card">
          <span class="storage-card__label">库存数据</span>
          <strong class="storage-card__value">{{ itemCount }} 行 · {{ skuCount }} 个 SKU</strong>
        </div>
        <div class="storage-card">
          <span class="storage-card__label">需安排（待下单）</span>
          <strong class="storage-card__value">{{ plannedCount }} 个 SKU</strong>
        </div>
        <div class="storage-card">
          <span class="storage-card__label">分订单</span>
          <strong class="storage-card__value">{{ orderCount }} 张 · 草稿 {{ draftSkuCount }} 个 SKU</strong>
        </div>
        <div class="storage-card" :title="ledgerHint">
          <span class="storage-card__label">销售明细湖</span>
          <strong class="storage-card__value">{{ ledgerText }}</strong>
        </div>
      </div>

      <p v-if="!summary.supported" class="form__note">
        当前浏览器不支持 IndexedDB：数据只在本次会话有效，请先导出留底。
      </p>
      <p v-else-if="!summary.persistent" class="form__note">
        还没拿到持久化配额，磁盘紧张时浏览器可能清理这些数据。
        <button type="button" class="btn btn--text btn--sm" @click="requestPersist">申请持久化</button>
      </p>
      <p v-if="summary.error" class="form__note">最近一次保存失败：{{ summary.error }}</p>

      <div class="storage-actions">
        <button type="button" class="btn btn--sm" @click="handleExport">导出全部数据</button>
        <button type="button" class="btn btn--sm" @click="triggerImport">导入全部数据</button>
        <button
          v-if="cloudEnabled"
          type="button"
          class="btn btn--sm"
          :disabled="pushing || !hasImportedLedger"
          :title="'把本机导入的月份重新推到云端（内置历史在云端只有一份，不需要重推）'"
          @click="handlePushLedger"
        >
          {{ pushing ? '推送中…' : '重推导入数据' }}
        </button>
        <button
          v-if="cloudEnabled"
          type="button"
          class="btn btn--sm"
          :disabled="clearingTeam || backfill.progress.running"
          title="清空云端的导入数据，所有同事刷新后都会回到内置明细，并按内置明细重算列表"
          @click="handleClearTeam"
        >
          {{ clearingTeam ? backfill.progress.message || '处理中…' : '清空云端数据（回到内置）' }}
        </button>
        <input
          ref="fileInput"
          type="file"
          accept="application/json,.json"
          class="storage-file-input"
          @change="handleImportFile"
        />
      </div>

      <div class="storage-block">
        <div class="storage-block__head">
          <span class="storage-block__title">导入快照（最近 {{ MAX_SNAPSHOTS }} 份）</span>
          <span class="storage-block__hint">切回只回滚导入的库存与销售表，需安排和订单不动</span>
        </div>
        <p v-if="!summary.snapshots.length" class="form__note">
          还没有导入记录。当前用的是内置历史明细（随程序下发、团队共用一份，可直接当基线），导入总表后按自己的数据出报表。
        </p>
        <ul v-else class="snapshot-list">
          <li
            v-for="entry in summary.snapshots"
            :key="entry.id"
            class="snapshot-row"
            :class="{ 'is-active': entry.id === summary.activeSnapshotId }"
          >
            <span class="snapshot-row__time">{{ formatTime(entry.createdAt) }}</span>
            <span class="snapshot-row__meta">
              {{ entry.itemCount }} 行 · {{ entry.skuCount }} 个 SKU · 销售表 {{ entry.saleSkuCount }} 个
            </span>
            <span class="snapshot-row__size">{{ formatBytes(entry.size) }}</span>
            <span class="snapshot-row__ops">
              <span v-if="entry.id === summary.activeSnapshotId" class="snapshot-row__badge">使用中</span>
              <button v-else type="button" class="btn btn--text btn--sm" @click="handleSwitch(entry)">
                切回
              </button>
              <button
                type="button"
                class="btn btn--text btn--sm"
                :disabled="entry.id === summary.activeSnapshotId"
                @click="handleDelete(entry)"
              >
                删除
              </button>
            </span>
          </li>
        </ul>
      </div>
    </div>
  </section>
</template>

<style scoped>
.storage-file-input {
  display: none;
}

.storage-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 8px;
}

.storage-card {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
}

.storage-card__label {
  font-size: 12px;
  color: var(--industrial-muted);
}

.storage-card__value {
  font-size: 13px;
  font-weight: 600;
}

.storage-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.storage-block {
  margin-top: 16px;
}

.storage-block__head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 6px;
}

.storage-block__title {
  font-size: 12.5px;
  font-weight: 600;
}

.storage-block__hint {
  font-size: 12px;
  color: var(--industrial-muted);
}

.snapshot-list {
  margin: 0;
  padding: 0;
  list-style: none;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
}

.snapshot-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 6px 10px;
  font-size: 12.5px;
}

.snapshot-row + .snapshot-row {
  border-top: 1px solid var(--industrial-grid-light);
}

.snapshot-row.is-active {
  background: #eef4f7;
}

.snapshot-row__time {
  min-width: 132px;
  font-variant-numeric: tabular-nums;
}

.snapshot-row__meta {
  flex: 1 1 260px;
  color: var(--industrial-muted);
}

.snapshot-row__size {
  min-width: 70px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.snapshot-row__ops {
  display: flex;
  align-items: center;
  gap: 4px;
}

.snapshot-row__badge {
  padding: 1px 6px;
  border-radius: 3px;
  background: var(--industrial-primary);
  color: #fff;
  font-size: 11.5px;
}
</style>
