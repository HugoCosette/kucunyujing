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
import { isServerMode } from './data/repo'
import { loadSession } from './data/session'
import { connectServerEvents } from './data/serverSync'
import { primeInventoryState, useInventoryStore } from './stores/inventory'
import { usePurchaseStore } from './stores/purchase'
import { useStockingConfigStore } from './stores/stocking'

const app = createApp(App)

app.use(createPinia())

function mount() {
  app.use(router)
  app.mount('#app')
}

// 先把服务端 / IndexedDB 里的快照、需安排与订单读回内存，再挂载路由与页面。
// 读失败不影响启动：退回演示种子数据，页面照常可用（但要让人知道读失败过）。
async function start() {
  // server 模式：先确认登录态；没登录就只挂登录页，首屏数据等登录后整页重开再取
  if (isServerMode) {
    const user = await loadSession()
    if (!user) {
      mount()
      return
    }
  }

  try {
    const result = await bootstrapPersistence()
    // 首屏直接用读回来的库存 / 需安排 / 导入状态，不先渲染一遍演示种子。
    if (result?.prime) primeInventoryState(result.prime)
    mount()
    // 别人改了计划 / 订单 / 配置，服务端会推事件过来（store 由这里注入，数据层不 import store）
    if (isServerMode) {
      connectServerEvents({
        inventory: useInventoryStore(),
        purchase: usePurchaseStore(),
        stocking: useStockingConfigStore(),
      })
    }
    if (result?.failed) {
      ElMessage.error(
        `数据读取失败：${result.failed.message || result.failed}（本次以默认数据启动，处理后刷新即可恢复）`,
      )
    }
  } catch (error) {
    console.warn('持久化数据加载失败', error)
    mount()
    ElMessage.error(
      `数据读取失败：${error.message || error}（本次以默认数据启动，处理后刷新即可恢复）`,
    )
  }
}

void start()
