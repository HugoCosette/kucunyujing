<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import PanelNavigation from '@/components/PanelNavigation.vue'
import { createUser, fetchUsers, updateUser } from '@/data/adminApi'
import { currentUser } from '@/data/session'
import { MAIN_PANEL } from '@/data/panels'

// 账号管理：本期单角色（admin），但账号必须分开建——操作历史才知道「谁」。
// 停用 / 重置密码会立刻注销该账号的全部会话；不能停用自己。
const router = useRouter()

const users = ref([])
const loading = ref(false)
const errorText = ref('')
const form = reactive({ username: '', displayName: '', password: '' })
const submitting = ref(false)

const me = computed(() => currentUser())
const enabledCount = computed(() => users.value.filter((user) => user.enabled).length)

function formatMoment(iso) {
  const date = new Date(iso ?? '')
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

async function load() {
  loading.value = true
  errorText.value = ''
  try {
    const result = await fetchUsers()
    users.value = result.users ?? []
  } catch (error) {
    if (error?.status === 401) {
      router.push({ name: 'login', query: { redirect: MAIN_PANEL.usersPath } })
      return
    }
    errorText.value = error?.message || String(error)
  } finally {
    loading.value = false
  }
}

async function handleCreate() {
  if (submitting.value) return
  const username = form.username.trim()
  if (!username || !form.password) {
    ElMessage.warning('账号与初始密码都要填')
    return
  }
  if (form.password.length < 6) {
    ElMessage.warning('初始密码至少 6 位')
    return
  }
  submitting.value = true
  try {
    await createUser({
      username,
      displayName: form.displayName.trim() || username,
      password: form.password,
    })
    ElMessage.success(`已创建账号 ${username}，请把初始密码单独告诉 TA`)
    form.username = ''
    form.displayName = ''
    form.password = ''
    await load()
  } catch (error) {
    ElMessage.error(`新建失败：${error?.message || error}`)
  } finally {
    submitting.value = false
  }
}

async function handleRename(user) {
  let value = ''
  try {
    const result = await ElMessageBox.prompt(`修改 ${user.username} 的显示名（操作历史里显示这个名字）`, '修改显示名', {
      confirmButtonText: '保存',
      cancelButtonText: '取消',
      inputValue: user.displayName,
      inputValidator: (input) => (String(input ?? '').trim() ? true : '显示名不能为空'),
    })
    value = String(result.value ?? '').trim()
  } catch {
    return
  }
  try {
    await updateUser(user.id, { displayName: value })
    ElMessage.success('已保存')
    await load()
  } catch (error) {
    ElMessage.error(`保存失败：${error?.message || error}`)
  }
}

async function handleResetPassword(user) {
  let value = ''
  try {
    const result = await ElMessageBox.prompt(
      `给 ${user.username} 设一个新的初始密码（至少 6 位）。保存后 TA 会被立即踢下线，用新密码重新登录。`,
      '重置密码',
      {
        confirmButtonText: '重置',
        cancelButtonText: '取消',
        inputType: 'password',
        inputPlaceholder: '新密码',
        inputValidator: (input) =>
          String(input ?? '').length >= 6 ? true : '密码至少 6 位',
      },
    )
    value = String(result.value ?? '')
  } catch {
    return
  }
  try {
    await updateUser(user.id, { password: value })
    ElMessage.success(`已重置 ${user.username} 的密码`)
    await load()
  } catch (error) {
    ElMessage.error(`重置失败：${error?.message || error}`)
  }
}

async function handleToggle(user) {
  const next = !user.enabled
  try {
    await ElMessageBox.confirm(
      next
        ? `启用 ${user.username}？启用后 TA 可以立刻登录。`
        : `停用 ${user.username}？该账号的全部会话会立刻失效，正在用的人下次操作会被退回登录页。`,
      next ? '启用账号' : '停用账号',
      { type: 'warning', confirmButtonText: next ? '启用' : '停用', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await updateUser(user.id, { enabled: next })
    ElMessage.success(next ? '已启用' : '已停用')
    await load()
  } catch (error) {
    ElMessage.error(`操作失败：${error?.message || error}`)
  }
}

onMounted(() => {
  void load()
})
</script>

<template>
  <main class="users-page">
    <PanelNavigation />

    <section class="panel users-panel">
      <div class="panel__head">
        <h2 class="panel__title">账号管理</h2>
        <span class="panel__head-hint">
          每个用系统的人各建一个账号（本期角色统一是 admin）；操作历史会记下「谁」做了哪一步。
        </span>
      </div>

      <div class="panel__body users-body">
        <p v-if="errorText" class="form__note form__note--error">读取失败：{{ errorText }}</p>

        <form class="user-create" @submit.prevent="handleCreate">
          <label class="field user-create__field">
            <span class="user-create__label">账号</span>
            <input
              v-model="form.username"
              class="input"
              type="text"
              autocomplete="off"
              placeholder="字母 / 数字 / . _ -"
            />
          </label>
          <label class="field user-create__field">
            <span class="user-create__label">显示名</span>
            <input v-model="form.displayName" class="input" type="text" placeholder="例如 张三（采购）" />
          </label>
          <label class="field user-create__field">
            <span class="user-create__label">初始密码</span>
            <input
              v-model="form.password"
              class="input"
              type="password"
              autocomplete="new-password"
              placeholder="至少 6 位"
            />
          </label>
          <button type="submit" class="btn btn--sm btn--primary" :disabled="submitting">新建账号</button>
        </form>

        <div class="users-table-wrap">
          <table class="users-table">
            <thead>
              <tr>
                <th class="users-col-name">账号</th>
                <th>显示名</th>
                <th class="users-col-state">状态</th>
                <th class="users-col-time">最近在线</th>
                <th class="users-col-session">在线会话</th>
                <th class="users-col-ops">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="user in users" :key="user.id" :class="{ 'is-off': !user.enabled }">
                <td class="users-col-name">
                  <span class="users-username">{{ user.username }}</span>
                  <span v-if="user.id === me?.id" class="users-me">当前登录</span>
                </td>
                <td>{{ user.displayName }}</td>
                <td class="users-col-state">
                  <span class="users-state" :class="user.enabled ? 'is-on' : 'is-off'">
                    {{ user.enabled ? '启用' : '停用' }}
                  </span>
                </td>
                <td class="users-col-time">{{ formatMoment(user.lastSeenAt) }}</td>
                <td class="users-col-session">{{ user.sessionCount }}</td>
                <td class="users-col-ops">
                  <button type="button" class="btn btn--text btn--sm" @click="handleRename(user)">改名</button>
                  <button type="button" class="btn btn--text btn--sm" @click="handleResetPassword(user)">
                    重置密码
                  </button>
                  <button
                    type="button"
                    class="btn btn--text btn--sm"
                    :disabled="user.id === me?.id || (user.enabled && enabledCount <= 1)"
                    :title="user.id === me?.id ? '不能停用当前登录的账号' : ''"
                    @click="handleToggle(user)"
                  >
                    {{ user.enabled ? '停用' : '启用' }}
                  </button>
                </td>
              </tr>
              <tr v-if="!users.length && !loading">
                <td colspan="6" class="users-empty">还没有账号（理论上至少有一个管理员，请联系部署同学）。</td>
              </tr>
            </tbody>
          </table>
        </div>

        <p class="form__note">
          忘记密码：有管理员账号的话在这里点「重置密码」；全部账号都进不去时，在服务器上跑
          <code>node server/scripts/create-admin.mjs --username admin</code> 重置。
        </p>
      </div>
    </section>
  </main>
</template>

<style scoped>
.users-page {
  display: flex;
  flex-direction: column;
  height: 100vh;
  padding: 8px 14px 12px;
  overflow: hidden;
  color: var(--industrial-text);
  background: var(--industrial-page);
}

.users-panel {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.panel__head-hint {
  color: var(--industrial-muted);
  font-size: 12.5px;
}

.users-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  gap: 10px;
}

.user-create {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
  background: var(--industrial-surface, #f7fafc);
}

.user-create__field {
  display: flex;
  flex: 1 1 160px;
  flex-direction: column;
  gap: 2px;
  min-width: 150px;
}

.user-create__label {
  font-size: 12px;
  color: var(--industrial-muted);
}

.users-table-wrap {
  flex: 1;
  min-height: 0;
  overflow: auto;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
}

.users-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.users-table thead th {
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

.users-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--industrial-grid-light);
}

.users-table tr.is-off td {
  color: var(--industrial-muted);
}

.users-col-name {
  width: 190px;
  white-space: nowrap;
}

.users-col-state {
  width: 80px;
}

.users-col-time {
  width: 150px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.users-col-session {
  width: 90px;
  text-align: center;
}

.users-col-ops {
  width: 220px;
  white-space: nowrap;
}

.users-username {
  font-weight: 600;
}

.users-me {
  margin-left: 8px;
  padding: 0 6px;
  border-radius: 9px;
  background: var(--industrial-tag, #eef3f7);
  color: var(--industrial-muted);
  font-size: 11.5px;
}

.users-state {
  font-size: 12px;
}

.users-state.is-on {
  color: #1f7a4d;
}

.users-state.is-off {
  color: #b0523a;
}

.users-empty {
  padding: 28px 10px;
  text-align: center;
  color: var(--industrial-muted);
}

@media (max-width: 720px) {
  .users-page {
    padding: 8px;
  }

  .users-col-time,
  .users-col-session {
    display: none;
  }
}
</style>
