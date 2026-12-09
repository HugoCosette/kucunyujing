import './assets/main.css'
import 'element-plus/es/components/table/style/css'
import 'element-plus/es/components/table-column/style/css'
import 'element-plus/es/components/button/style/css'
import 'element-plus/es/components/dialog/style/css'
import 'element-plus/es/components/form/style/css'
import 'element-plus/es/components/form-item/style/css'
import 'element-plus/es/components/message/style/css'
import 'element-plus/es/components/input-number/style/css'
import 'element-plus/es/components/input/style/css'
import 'element-plus/es/components/select/style/css'
import 'element-plus/es/components/switch/style/css'
import 'element-plus/es/components/tag/style/css'
import 'element-plus/es/components/tooltip/style/css'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/es/components/checkbox/style/css'

import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { ElMessage } from 'element-plus'

import App from './App.vue'
import router from './router'
import { bootstrapPersistence } from './data/bootstrap'
import { cloudEnabled } from './cloud/client.js'
import { readAccount } from './cloud/account.js'
import { hideLogin, showLogin } from './cloud/loginUI.js'
import { initSync, startPolling } from './cloud/sync.js'

const app = createApp(App)

app.use(createPinia())

// 先把本机副本（或云端共享数据）读回内存，再挂载路由与页面。
async function start() {
  try {
    if (cloudEnabled) {
      // 本机记住过用户名就直接进；没有就先登录（用户名随意，密码全团队统一）。
      const account = readAccount()
      if (!account) {
        await showLogin()
      }
      hideLogin()
      await initSync()
      startPolling()
    }
    const result = await bootstrapPersistence().catch((error) => {
      console.warn('持久化数据加载失败', error)
      return { failed: error }
    })
    app.use(router)
    app.mount('#app')
    if (result?.failed) {
      ElMessage.error(
        `数据读取失败：${result.failed.message || result.failed}（本次以默认数据启动，处理后刷新即可恢复）`,
      )
    }
  } catch (error) {
    console.error('应用启动失败', error)
    showLogin(`启动失败：${error?.message || error}。请刷新重试或联系管理员。`)
  }
}

void start()
