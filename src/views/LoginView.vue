<script setup>
import { onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { ElButton, ElInput, ElMessage } from 'element-plus'
import { login } from '@/data/session'
import { MAIN_PANEL } from '@/data/panels'

// 服务端版的登录页：本机模式（单机版 / 开发降级）不会走到这里。
const route = useRoute()
const username = ref('')
const password = ref('')
const submitting = ref(false)
const errorText = ref('')

onMounted(() => {
  document.title = `登录 · 备货决策系统`
  document.body.classList.add('login-page')
})

async function submit() {
  if (submitting.value) return
  errorText.value = ''
  if (!username.value.trim() || !password.value) {
    errorText.value = '请输入账号与密码'
    return
  }
  submitting.value = true
  try {
    await login(username.value.trim(), password.value)
    // 登录成功后整页重开：首屏数据、SSE 都按「已登录」重新初始化一次，避免半初始化状态
    const redirect = typeof route.query.redirect === 'string' ? route.query.redirect : MAIN_PANEL.path
    ElMessage.success('登录成功')
    window.location.assign(redirect || MAIN_PANEL.path)
  } catch (error) {
    errorText.value = error?.message || '登录失败，请重试'
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <div class="login-shell">
    <form class="login-card" @submit.prevent="submit">
      <h1>备货决策系统</h1>
      <p class="login-hint">多人共享版 · 请输入你的账号</p>

      <label class="login-field">
        <span>账号</span>
        <el-input v-model="username" autocomplete="username" placeholder="例如 admin" />
      </label>

      <label class="login-field">
        <span>密码</span>
        <el-input
          v-model="password"
          type="password"
          show-password
          autocomplete="current-password"
          placeholder="请输入密码"
          @keyup.enter="submit"
        />
      </label>

      <p v-if="errorText" class="login-error">{{ errorText }}</p>

      <el-button type="primary" native-type="submit" :loading="submitting" class="login-submit">
        登录
      </el-button>

      <p class="login-foot">忘记密码请找管理员在服务器上重置</p>
    </form>
  </div>
</template>

<style scoped>
.login-shell {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #f5f7fa;
}

.login-card {
  width: 360px;
  padding: 32px 28px 24px;
  border-radius: 12px;
  background: #fff;
  box-shadow: 0 8px 32px rgb(0 0 0 / 8%);
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.login-card h1 {
  margin: 0;
  font-size: 20px;
  color: #1f2d3d;
}

.login-hint {
  margin: 0 0 6px;
  font-size: 13px;
  color: #7a8899;
}

.login-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
  color: #4a5666;
}

.login-error {
  margin: 0;
  font-size: 13px;
  color: #d93a3a;
}

.login-submit {
  width: 100%;
}

.login-foot {
  margin: 4px 0 0;
  font-size: 12px;
  color: #9aa7b5;
  text-align: center;
}
</style>
