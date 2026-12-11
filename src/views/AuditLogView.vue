<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import PanelNavigation from '@/components/PanelNavigation.vue'
import { fetchAudit, fetchUsers } from '@/data/adminApi'
import { saveWorkbook } from '@/utils/xlsxWrite'
import { MAIN_PANEL } from '@/data/panels'

// 操作历史（审计）：只读、不能删（§3.13）。
// 服务端按时间倒序分页，筛选与关键词都在服务端做，导出走当前筛选。
const PAGE_SIZE = 50
const EXPORT_LIMIT = 5000

const router = useRouter()

const ACTION_LABELS = {
  login: '登录',
  login_failed: '登录失败',
  'plans.update': '修改需安排',
  'plans.undo': '撤销需安排',
  'draft.save': '保存草稿',
  'order.submit': '确认下单',
  'order.update': '修改订单',
  'order.cancel': '撤销订单',
  'order.receipt': '登记到货',
  'order.receipt.void': '撤回到货',
  'order.receipt.restore': '恢复到货',
  'order.receipt.remove': '删除到货',
  'order.delete': '删除分订单',
  'order.batch.delete': '删除批次',
  'config.update': '修改配置',
  'manualSku.upsert': '保存手工 SKU',
  'manualSku.delete': '删除手工 SKU',
  'snapshot.update': '覆盖快照',
  'snapshot.activate': '切换快照',
  'snapshot.delete': '删除快照',
  'workspace.reset': '清空数据',
  'import.commit': '导入数据',
  'user.create': '新建账号',
  'user.update': '修改账号',
  'user.resetPassword': '重置密码',
  'user.changePassword': '修改自己的密码',
  'transfer.export': '导出备份',
  'transfer.restore': '恢复备份',
  'danger.password_failed': '危险操作密码错误',
}

const TARGET_LABELS = {
  sku: 'SKU',
  plans: '需安排',
  plans_undo: '需安排撤销',
  batch: '批次',
  order: '分订单',
  document: '配置',
  snapshot: '快照',
  workspace: '工作区',
  user: '账号',
  manualSku: '手工 SKU',
  danger: '危险操作',
}

const filters = reactive({ from: '', to: '', userId: '', action: '', keyword: '' })
const rows = ref([])
const total = ref(0)
const offset = ref(0)
const loading = ref(false)
const errorText = ref('')
const actions = ref([])
const users = ref([])
const expanded = ref(new Set())

const pageCount = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)))
const pageIndex = computed(() => Math.floor(offset.value / PAGE_SIZE) + 1)

function actionLabel(action) {
  return ACTION_LABELS[action] ?? action
}

function targetLabel(type) {
  return TARGET_LABELS[type] ?? type
}

function formatMoment(iso) {
  const date = new Date(iso ?? '')
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

// 摘要只讲要点：数量 / 批次号 / 前几个 SKU，避免把整份 detail 塞进表格
function detailSummary(row) {
  const detail = row.detail ?? null
  if (!detail || typeof detail !== 'object') return ''
  const parts = []
  if (detail.batchCode) parts.push(`批次 ${detail.batchCode}`)
  if (detail.dataDate) parts.push(`数据日 ${detail.dataDate}`)
  if (detail.businessDate) parts.push(`业务日 ${detail.businessDate}`)
  if (detail.shards !== undefined) parts.push(`${detail.shards} 个月分片`)
  if (detail.count !== undefined) parts.push(`${detail.count} 条`)
  if (detail.entries !== undefined) parts.push(`${detail.entries} 条草稿`)
  if (detail.removed !== undefined) parts.push(`移除 ${detail.removed} 条`)
  if (detail.quantity !== undefined) parts.push(`${detail.quantity} 公斤`)
  if (detail.totalKg !== undefined) parts.push(`合计 ${detail.totalKg} 公斤`)
  if (detail.qty !== undefined) parts.push(`${detail.qty} 公斤`)
  if (detail.skus?.length) parts.push(`SKU：${detail.skus.join('、')}`)
  if (detail.skuIds?.length) parts.push(`SKU：${detail.skuIds.join('、')}`)
  if (detail.username) parts.push(detail.username)
  if (detail.enabled !== undefined) parts.push(detail.enabled ? '启用' : '停用')
  if (detail.passwordReset) parts.push('已重置密码')
  if (detail.orders !== undefined) parts.push(`${detail.orders} 张订单`)
  if (detail.ledgerShards !== undefined) parts.push(`${detail.ledgerShards} 个月明细湖`)
  if (detail.plans !== undefined) parts.push(`${detail.plans} 个 SKU 需安排`)
  if (detail.documents !== undefined) parts.push(`${detail.documents} 份配置`)
  if (detail.autoVoided) parts.push(`自动作废 ${detail.autoVoided} 单`)
  if (detail.factVersion !== undefined) parts.push(`版本 ${detail.factVersion}`)
  if (detail.replaced) parts.push('覆盖当前快照')
  if (detail.size) parts.push(`${Math.round(detail.size / 1024)} KB`)
  if (!parts.length) {
    const keys = Object.keys(detail)
    if (!keys.length) return row.targetId || ''
    return keys.map((key) => `${key}=${JSON.stringify(detail[key])}`).join(' · ')
  }
  return parts.join(' · ')
}

function toggleDetail(id) {
  const next = new Set(expanded.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expanded.value = next
}

async function load(reset = false) {
  if (reset) offset.value = 0
  loading.value = true
  errorText.value = ''
  try {
    const result = await fetchAudit({ ...filters, limit: PAGE_SIZE, offset: offset.value })
    rows.value = result.items ?? []
    total.value = result.total ?? 0
    if (Array.isArray(result.actions)) actions.value = result.actions
  } catch (error) {
    if (error?.status === 401) {
      router.push({ name: 'login', query: { redirect: MAIN_PANEL.auditPath } })
      return
    }
    errorText.value = error?.message || String(error)
    rows.value = []
    total.value = 0
  } finally {
    loading.value = false
  }
}

function resetFilters() {
  filters.from = ''
  filters.to = ''
  filters.userId = ''
  filters.action = ''
  filters.keyword = ''
  void load(true)
}

function goPage(delta) {
  const next = offset.value + delta * PAGE_SIZE
  if (next < 0 || next >= total.value) return
  offset.value = next
  void load()
}

async function handleExport() {
  loading.value = true
  const collected = []
  try {
    for (let cursor = 0; cursor < EXPORT_LIMIT; cursor += 200) {
      const result = await fetchAudit({ ...filters, limit: 200, offset: cursor })
      const items = result.items ?? []
      collected.push(...items)
      if (items.length < 200 || collected.length >= (result.total ?? 0)) break
    }
  } catch (error) {
    ElMessage.error(`导出失败：${error?.message || error}`)
    loading.value = false
    return
  }
  loading.value = false
  if (!collected.length) {
    ElMessage.warning('当前筛选没有可导出的记录')
    return
  }
  const header = ['时间', '操作人', '动作', '对象类型', '对象', '摘要', 'IP', '原始 detail']
  const data = collected.map((row) => [
    formatMoment(row.at),
    row.userName,
    actionLabel(row.action),
    targetLabel(row.targetType),
    row.targetId,
    detailSummary(row),
    row.ip,
    row.detail ? JSON.stringify(row.detail) : '',
  ])
  saveWorkbook(
    [{ name: '操作历史', rows: [header, ...data], widths: [20, 14, 16, 12, 22, 40, 16, 60] }],
    `操作历史-${filters.from || '最早'}_${filters.to || '最新'}.xlsx`,
  )
  ElMessage.success(
    collected.length >= EXPORT_LIMIT
      ? `已导出前 ${EXPORT_LIMIT} 条（筛选范围内还有更多，请缩小日期范围）`
      : `已导出 ${collected.length} 条`,
  )
}

onMounted(async () => {
  document.title = '操作历史 · 备货决策系统'
  void load(true)
  try {
    const result = await fetchUsers()
    users.value = result.users ?? []
  } catch {
    users.value = []
  }
})
</script>

<template>
  <main class="audit-page">
    <PanelNavigation />

    <section class="panel audit-panel">
      <div class="panel__head">
        <h2 class="panel__title">操作历史</h2>
        <span class="panel__head-hint">
          谁在什么时候改了什么；审计只能查与导出，任何人（含管理员）都不能在界面里删除。
        </span>
      </div>

      <div class="panel__body audit-body">
        <div class="page-toolbar audit-filters">
          <label class="field audit-field">
            <span class="audit-field__label">起</span>
            <input v-model="filters.from" class="input" type="date" @change="load(true)" />
          </label>
          <label class="field audit-field">
            <span class="audit-field__label">止</span>
            <input v-model="filters.to" class="input" type="date" @change="load(true)" />
          </label>
          <label class="field audit-field">
            <span class="audit-field__label">操作人</span>
            <select v-model="filters.userId" class="input" @change="load(true)">
              <option value="">全部</option>
              <option v-for="user in users" :key="user.id" :value="user.id">
                {{ user.displayName }}
              </option>
            </select>
          </label>
          <label class="field audit-field">
            <span class="audit-field__label">动作</span>
            <select v-model="filters.action" class="input" @change="load(true)">
              <option value="">全部</option>
              <option v-for="item in actions" :key="item.action" :value="item.action">
                {{ actionLabel(item.action) }}（{{ item.count }}）
              </option>
            </select>
          </label>
          <label class="field audit-field audit-field--grow">
            <span class="audit-field__label">关键词</span>
            <input
              v-model="filters.keyword"
              class="input"
              type="search"
              placeholder="动作 / 对象 / 操作人"
              @keyup.enter="load(true)"
            />
          </label>
          <span class="toolbar__end audit-actions">
            <button type="button" class="btn btn--sm" :disabled="loading" @click="load(true)">查询</button>
            <button type="button" class="btn btn--sm btn--text" :disabled="loading" @click="resetFilters">
              重置
            </button>
            <button type="button" class="btn btn--sm btn--primary" :disabled="loading" @click="handleExport">
              导出 Excel
            </button>
          </span>
        </div>

        <p v-if="errorText" class="form__note form__note--error">读取失败：{{ errorText }}</p>

        <div class="audit-table-wrap">
          <table class="audit-table">
            <thead>
              <tr>
                <th class="audit-col-time">时间</th>
                <th class="audit-col-user">操作人</th>
                <th class="audit-col-action">动作</th>
                <th class="audit-col-target">对象</th>
                <th>摘要</th>
                <th class="audit-col-ip">IP</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="row in rows" :key="row.id">
                <tr class="audit-row" :class="{ 'is-open': expanded.has(row.id) }" @click="toggleDetail(row.id)">
                  <td class="audit-col-time">{{ formatMoment(row.at) }}</td>
                  <td class="audit-col-user">{{ row.userName || '—' }}</td>
                  <td class="audit-col-action">
                    <span class="audit-action">{{ actionLabel(row.action) }}</span>
                  </td>
                  <td class="audit-col-target">
                    <span class="audit-target-type">{{ targetLabel(row.targetType) }}</span>
                    <span v-if="row.targetId" class="audit-target-id">{{ row.targetId }}</span>
                  </td>
                  <td class="audit-summary">{{ detailSummary(row) || '—' }}</td>
                  <td class="audit-col-ip">{{ row.ip || '—' }}</td>
                </tr>
                <tr v-if="expanded.has(row.id)" class="audit-detail-row">
                  <td colspan="6">
                    <pre class="audit-detail">{{ row.detail ? JSON.stringify(row.detail, null, 2) : '（无附加信息）' }}</pre>
                  </td>
                </tr>
              </template>
              <tr v-if="!rows.length && !loading">
                <td colspan="6" class="audit-empty">
                  没有符合条件的记录。换一段时间或清掉筛选再看看。
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="audit-pager">
          <span class="audit-pager__total">共 {{ total.toLocaleString('zh-CN') }} 条</span>
          <span class="audit-pager__spacer" />
          <button type="button" class="btn btn--sm" :disabled="loading || pageIndex <= 1" @click="goPage(-1)">
            上一页
          </button>
          <span class="audit-pager__page">第 {{ pageIndex }} / {{ pageCount }} 页</span>
          <button
            type="button"
            class="btn btn--sm"
            :disabled="loading || offset + PAGE_SIZE >= total"
            @click="goPage(1)"
          >
            下一页
          </button>
        </div>
      </div>
    </section>
  </main>
</template>

<style scoped>
.audit-page {
  display: flex;
  flex-direction: column;
  height: 100vh;
  padding: 8px 14px 12px;
  overflow: hidden;
  color: var(--industrial-text);
  background: var(--industrial-page);
}

.audit-panel {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.panel__head-hint {
  color: var(--industrial-muted);
  font-size: 12.5px;
}

.audit-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  gap: 8px;
}

.audit-filters {
  align-items: flex-end;
  gap: 8px;
}

.audit-field {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.audit-field--grow {
  flex: 1;
  min-width: 160px;
}

.audit-field__label {
  font-size: 12px;
  color: var(--industrial-muted);
}

.audit-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.audit-table-wrap {
  flex: 1;
  min-height: 0;
  overflow: auto;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
}

.audit-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.audit-table thead th {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 8px 10px;
  text-align: left;
  font-weight: 600;
  white-space: nowrap;
  background: var(--industrial-surface, #f3f6f8);
  border-bottom: 1px solid var(--industrial-grid);
}

.audit-row {
  cursor: pointer;
}

.audit-row:hover td {
  background: var(--industrial-hover, #f7fafc);
}

.audit-row.is-open td {
  background: var(--industrial-hover, #f7fafc);
  border-bottom: none;
}

.audit-table td {
  padding: 7px 10px;
  vertical-align: top;
  border-bottom: 1px solid var(--industrial-grid-light);
}

.audit-col-time {
  width: 150px;
  white-space: nowrap;
  color: var(--industrial-muted);
  font-variant-numeric: tabular-nums;
}

.audit-col-user {
  width: 110px;
  white-space: nowrap;
}

.audit-col-action {
  width: 140px;
  white-space: nowrap;
}

.audit-action {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 10px;
  background: var(--industrial-tag, #eef3f7);
  font-size: 12px;
}

.audit-col-target {
  width: 220px;
}

.audit-target-type {
  color: var(--industrial-muted);
  font-size: 12px;
  margin-right: 6px;
}

.audit-target-id {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  word-break: break-all;
}

.audit-summary {
  color: var(--industrial-text);
}

.audit-col-ip {
  width: 130px;
  white-space: nowrap;
  color: var(--industrial-muted);
  font-size: 12px;
}

.audit-detail-row td {
  padding: 0 10px 10px;
  background: var(--industrial-hover, #f7fafc);
}

.audit-detail {
  margin: 0;
  padding: 8px 10px;
  max-height: 220px;
  overflow: auto;
  border-radius: 3px;
  background: #fff;
  border: 1px solid var(--industrial-grid-light);
  font-size: 12px;
  line-height: 1.5;
}

.audit-empty {
  padding: 28px 10px;
  text-align: center;
  color: var(--industrial-muted);
}

.audit-pager {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12.5px;
  color: var(--industrial-muted);
}

.audit-pager__spacer {
  flex: 1;
}

@media (max-width: 720px) {
  .audit-page {
    padding: 8px;
  }

  .audit-col-ip,
  .audit-col-target {
    display: none;
  }
}
</style>
