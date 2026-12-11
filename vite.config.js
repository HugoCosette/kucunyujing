import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 部署路径（base）可配置：
//   单机版构建沿用 GitHub Pages 子路径 /kucunyujing/；
//   服务器版用 `npm run build:server`（等价 --base=/）；
//   也可以用 VITE_BASE 覆盖。dev / preview 永远走根路径，避免影响日常开发。
//
// 以前这里还有一个「开发态把设置 / 订单写回 src/*.json」的中间件，已移除：
// 运行时的设置只落 repo 的 settings 段，源 JSON 只作默认值，不再被开发使用篡改。
export default defineConfig(({ command }) => ({
  base: process.env.VITE_BASE || (command === 'build' ? '/kucunyujing/' : '/'),
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  // 服务端模式：前端仍由 Vite 提供 HMR，/api 反代到本地 Node（同源，不需要 CORS）。
  // 联调远程机器时用 VITE_API_TARGET 指到 SSH 隧道，不要把 3000 暴露到公网。
  server: {
    proxy: {
      '/api': {
        target: process.env.VITE_API_TARGET || 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
    },
  },
  preview: {
    proxy: {
      '/api': {
        target: process.env.VITE_API_TARGET || 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
    },
  },
}))
