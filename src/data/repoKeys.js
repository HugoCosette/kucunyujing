// 数据访问契约里用到的键名与统计口径常量：两个适配器（本机 IndexedDB / 内存）共用一份，
// 避免同一份 key 在两个实现里各写一遍而漂移。服务端适配器（阶段二）也用这里的 key 做 documents.key。
//
// 只放「键名」和「段名」，不放任何读写实现。

export const META_KEY_WORKSPACE = 'workspace'
export const META_KEY_SNAPSHOT_INDEX = 'snapshots'

// 订单与草稿体积最大，单独成一份文档；设置类（下单设置 / 备货方案 / 手动清单 / 屏蔽清单）
// 仍是小体量，走 settings 段（本机 localStorage、服务端另存文档）。
export const DOC_KEY_ORDERS = 'purchaseOrders'

// 导入状态：只记最后一次结算日期（YYYY-MM-DD），防止同一天重复导入时把已进排期的单再判一次作废。
export const DOC_KEY_IMPORT_STATE = 'importState'

// 「SKU 数据变动」：每次导入后跟上一份比出来的差异（只留变动的行 + 汇总）。
// 这是报表而不是事实层，独立一份文档，不进快照、不随快照回滚。
export const DOC_KEY_IMPORT_DIFF = 'importDiff'

// 清洗字典的本机覆盖：设置页单独导入产品资料 / 出码率后写入，优先于随代码发布的内置字典。
export const DOC_KEY_CLEANING_DICTIONARY = 'cleaningDictionary'

// 销售明细湖的分片索引：每片一个月，只存元信息（行数 / 有行的日 / 首末日 / 体积），
// 日期清单与「补入 / 覆盖」核对靠它秒算，不用解压任何分片。分片本身在 ledger 段里。
export const DOC_KEY_SALES_LEDGER_INDEX = 'salesLedgerIndex'

// 缺天忽略清单：只压「日期监测清单」的告警（春节等连续休假确实没有出库），
// 不进清洗引擎、不从统计窗口里剔除，有数据的天自动失效。
export const DOC_KEY_SALES_LEDGER_IGNORE = 'salesLedgerIgnore'

// 节假日清单：连续停产（春节等）没出库是正常的，按「自动忽略」处理（只压提醒）。
// 可在「销售明细湖 → 节假日」维护；没配过时用代码里的默认值。
export const DOC_KEY_SALES_LEDGER_HOLIDAYS = 'salesLedgerHolidays'

// 分表快照：正常导入成功后把「库存结存 / 欠货 / 生产排单」的原始行留一份，
// 补导（只有历史明细、没有当天分表）时用它凑齐 5 张表的输入重跑引擎。
export const DOC_KEY_SPLIT_SOURCE_SNAPSHOT = 'splitSourceSnapshot'
