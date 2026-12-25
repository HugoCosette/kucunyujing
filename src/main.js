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

// 启动屏（index.html 里的静态占位）：数据读取 / 解析阶段在这里更新阶段文案。
// Vue 挂载时会把 #app 的启动屏清掉，拿不到节点说明已经挂载过了，直接忽略。
function setBootStage(text) {
  const stage = document.getElementById('boot-stage')
  if (stage) stage.textContent = text
}

// 让浏览器把刚改的文案先画到屏幕上，再进入同步重活（解压 / 解析 / 建行），
// 否则主线程一直被占着，浏览器没有机会绘制提示。
function nextPaint() {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') {
      setTimeout(resolve, 0)
      return
    }
    requestAnimationFrame(() => setTimeout(resolve, 0))
  })
}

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
    setBootStage('正在验证登录状态…')
    const user = await loadSession()
    if (!user) {
      mount()
      return
    }
  }

  try {
    setBootStage(isServerMode ? '正在读取工作区数据与数据快照…' : '正在读取本地数据…')
    const result = await bootstrapPersistence({
      // 快照解压 + 解析是同步重活：先把「正在解析」画出来再开始
      beforeParse: async () => {
        setBootStage('正在解析数据快照…')
        await nextPaint()
      },
    })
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
