// 云服务接入点：一个应用只有一个环境，客户端只初始化一次。
// publicConfig 来自平台开通结果，前端可公开（服务端按 Origin 校验），但不要写进日志。
import { createWorkBuddyCloud } from '@tencent-ai/workbuddy-cloud-sdk'

export const cloudConfig = {
  endpoint: 'https://fabric-stocking.app.workbuddy.host',
  oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
  publishableKey: 'wbpk_dIly5SxBcC7zWw364bipvl_FW8FIlX11NcOXTxwxucAGbjiHujceD1Q',
}

// 桌面离线版（--mode desktop）完全走本地 IndexedDB，不连云。
export const cloudEnabled =
  import.meta.env?.MODE !== 'desktop' &&
  typeof window !== 'undefined' &&
  typeof indexedDB !== 'undefined'

export const cloud = cloudEnabled ? createWorkBuddyCloud(cloudConfig) : null
