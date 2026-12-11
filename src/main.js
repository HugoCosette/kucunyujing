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
import { primeInventoryState } from './stores/inventory'

const app = createApp(App)

app.use(createPinia())

// 先把 IndexedDB 里的快照、需安排与订单读回内存，再挂载路由与页面。
// 读失败不影响启动：退回演示种子数据，页面照常可用（但要让人知道读失败过）。
bootstrapPersistence()
  .catch((error) => {
    console.warn('持久化数据加载失败', error)
    return { failed: error }
  })
  .then((result) => {
    // 首屏直接用读回来的库存 / 需安排 / 导入状态，不先渲染一遍演示种子。
    if (result?.prime) primeInventoryState(result.prime)
    app.use(router)
    app.mount('#app')
    if (result?.failed) {
      ElMessage.error(
        `本机数据读取失败：${result.failed.message || result.failed}（本次以默认数据启动，处理后刷新即可恢复）`,
      )
    }
  })
