import { buildFactSnapshot } from './persistence.js'
import { commitImportBundle } from './importCommit.js'

// 手动改事实层（添加 SKU / 手改库存）：和导入走同一条原子提交路径，
// 只是 replaceActive=true —— 覆盖当前快照，不新建一条历史快照。
// 好处：文件 tmp→rename、单事务、factVersion+1、SSE 广播都由同一套已验证的逻辑负责；
// 失败会抛错，调用方必须提示，不能弹「已添加」假成功。
export async function saveManualSnapshot(inventoryStore, { source = 'manual' } = {}) {
  const snapshot = await buildFactSnapshot(inventoryStore, { source })
  return commitImportBundle({ snapshot, replaceActive: true })
}
