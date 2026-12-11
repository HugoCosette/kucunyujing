<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { changeOwnPassword } from '@/data/adminApi'
import { currentUser, logout } from '@/data/session'
import { MAIN_PANEL } from '@/data/panels'

// 顶部导航最右侧的账号入口（只在服务端模式出现）：
// 显示当前账号、改自己的密码、看操作历史 / 账号管理、退出登录。
const router = useRouter()
const open = ref(false)
const panel = ref(null)

const user = computed(() => currentUser())
const label = computed(() => user.value?.displayName || user.value?.username || '账号')

const form = ref({ currentPassword: '', newPassword: '', confirmPassword: '' })
const saving = ref(false)

function close() {
  open.value = false
  form.value = { currentPassword: '', newPassword: '', confirmPassword: '' }
}

function toggle() {
  open.value = !open.value
  if (!open.value) close()
}

function onDocumentClick(event) {
  if (!open.value) return
  if (panel.value?.contains(event.target)) return
  close()
}

onMounted(() => document.addEventListener('click', onDocumentClick))
onBeforeUnmount(() => document.removeEventListener('click', onDocumentClick))

async function savePassword() {
  if (saving.value) return
  const { currentPassword, newPassword, confirmPassword } = form.value
  if (!currentPassword || !newPassword) {
    ElMessage.warning('当前密码与新密码都要填')
    return
  }
  if (newPassword.length < 8) {
    ElMessage.warning('新密码至少 8 位')
    return
  }
  if (newPassword !== confirmPassword) {
    ElMessage.warning('两次输入的新密码不一致')
    return
  }
  saving.value = true
  try {
    await changeOwnPassword(currentPassword, newPassword)
    ElMessage.success('密码已更新，其它设备上的登录已失效')
    close()
  } catch (error) {
    ElMessage.error(`修改失败：${error?.message || error}`)
  } finally {
    saving.value = false
  }
}

async function handleLogout() {
  await logout()
  close()
  window.location.assign(MAIN_PANEL.path)
}

function openPage(name) {
  close()
  router.push({ name })
}
</script>

<template>
  <div ref="panel" class="user-menu">
    <button type="button" class="user-menu__trigger" :class="{ 'is-open': open }" @click.stop="toggle">
      <span class="user-menu__dot" />
      {{ label }}
    </button>

    <div v-if="open" class="user-menu__panel">
      <div class="user-menu__head">
        <strong>{{ user?.displayName }}</strong>
        <span class="user-menu__account">{{ user?.username }} · {{ user?.role }}</span>
      </div>

      <div class="user-menu__links">
        <button type="button" class="user-menu__link" @click="openPage(MAIN_PANEL.auditRouteName)">
          操作历史
        </button>
        <button type="button" class="user-menu__link" @click="openPage(MAIN_PANEL.usersRouteName)">
          账号管理
        </button>
      </div>

      <form class="user-menu__form" @submit.prevent="savePassword">
        <span class="user-menu__form-title">修改我的密码</span>
        <input
          v-model="form.currentPassword"
          class="input user-menu__input"
          type="password"
          autocomplete="current-password"
          placeholder="当前密码"
        />
        <input
          v-model="form.newPassword"
          class="input user-menu__input"
          type="password"
          autocomplete="new-password"
          placeholder="新密码（至少 8 位）"
        />
        <input
          v-model="form.confirmPassword"
          class="input user-menu__input"
          type="password"
          autocomplete="new-password"
          placeholder="再输一次新密码"
        />
        <button type="submit" class="btn btn--sm btn--primary" :disabled="saving">保存新密码</button>
      </form>

      <button type="button" class="user-menu__logout" @click="handleLogout">退出登录</button>
    </div>
  </div>
</template>

<style scoped>
.user-menu {
  position: relative;
  display: flex;
  align-items: flex-end;
}

.user-menu__trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--industrial-grid);
  border-radius: 15px;
  background: transparent;
  color: var(--industrial-text);
  font-size: 12.5px;
  cursor: pointer;
}

.user-menu__trigger:hover,
.user-menu__trigger.is-open {
  border-color: var(--industrial-primary);
  color: var(--industrial-primary);
}

.user-menu__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #2ea36b;
}

.user-menu__panel {
  position: absolute;
  top: 38px;
  right: 0;
  z-index: 30;
  width: 260px;
  padding: 10px;
  border: 1px solid var(--industrial-grid);
  border-radius: 4px;
  background: #fff;
  box-shadow: 0 8px 24px rgb(0 0 0 / 12%);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.user-menu__head {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 13px;
}

.user-menu__account {
  color: var(--industrial-muted);
  font-size: 12px;
}

.user-menu__links {
  display: flex;
  gap: 6px;
}

.user-menu__link {
  flex: 1;
  padding: 5px 0;
  border: 1px solid var(--industrial-grid-light);
  border-radius: 3px;
  background: transparent;
  font-size: 12.5px;
  color: var(--industrial-text);
  cursor: pointer;
}

.user-menu__link:hover {
  border-color: var(--industrial-primary);
  color: var(--industrial-primary);
}

.user-menu__form {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--industrial-grid-light);
}

.user-menu__form-title {
  font-size: 12px;
  color: var(--industrial-muted);
}

.user-menu__input {
  height: 28px;
  font-size: 12.5px;
}

.user-menu__logout {
  padding: 5px 0;
  border: none;
  border-top: 1px solid var(--industrial-grid-light);
  background: transparent;
  color: #b0523a;
  font-size: 12.5px;
  cursor: pointer;
}
</style>
