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
}))
