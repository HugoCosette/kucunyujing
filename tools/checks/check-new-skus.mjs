// 导表新 SKU 自检：node tools/checks/check-new-skus.mjs（任意目录执行均可）
// 覆盖：公斤 / 码+出码率 追加进总表；码缺出码率、无单位不进行并回传；同品名继承单位/分类；
// 排期单独出现无单位剔除；明细湖回放不算新 SKU；字典内缺率 SKU 不误报成新 SKU。
import { runCleaning } from '../cleaning/engine.mjs'

const failures = []
function check(label, actual, expected) {
  if (actual !== expected) failures.push(`${label}：期望 ${expected}，实际 ${actual}`)
}
function near(label, actual, expected) {
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > 0.01) {
    failures.push(`${label}：期望 ${expected}，实际 ${actual}`)
  }
}
function rowOf(table, skuId) {
  const { columns, rows } = table
  const idAt = columns.indexOf('唯一标识')
  const at = rows.findIndex((row) => row[idAt] === skuId)
  if (at < 0) return null
  return Object.fromEntries(columns.map((name, index) => [name, rows[at][index]]))
}
async function clean(tables, { ledger } = {}) {
  return runCleaning({
    ledger,
    readRecords: async (source, fields, handle) => {
      const rows = source.label === '出入库明细' ? tables['出入库明细'] ?? [] : tables[source.label] ?? []
      for (const row of rows) handle(row)
    },
  })
}
const baseRow = (品名, 颜色, 单位, 树形分类 = '') => ({ 品名, 颜色, 单位, 树形分类 })

// 1. 公斤单位新 SKU（库存结存 + 出入库）：追加进总表，带分类 / 公斤系数 1
{
  const out = await clean({
    产品资料: [baseRow('旧品', '红', '公斤', '旧分类')],
    出码率: [],
    库存结存表: [{ 品名: '新品G', 颜色: '测试色G', 数量: 500, 单位: '公斤', 树形分类: '新分类' }],
    出入库明细: [
      { 品名: '新品G', 颜色: '测试色G', 单位: '公斤', 出库数量: 80, 做账日期: '2026-12-20' },
    ],
    欠货: [],
    生产排单: [],
  })
  const row = rowOf(out.tables['总表'], '新品G|测试色G')
  check('公斤新 SKU · 进总表', Boolean(row), true)
  check('公斤新 SKU · 树形分类取库存结存', row?.['树形分类'], '新分类')
  near('公斤新 SKU · 公斤系数', Number(row?.['公斤系数']), 1)
  near('公斤新 SKU · 在仓库存', Number(row?.['在仓库存']), 500)
  near('公斤新 SKU · 周销量', Number(row?.['周销量']), 80)
  check('公斤新 SKU · accepted 1', out.newSkus.accepted.length, 1)
  check('公斤新 SKU · accepted 品名', out.newSkus.accepted[0].product, '新品G')
}

// 2. 码单位新 SKU、同品名有出码率（新颜色）：继承单位 / 分类 / 出码率，公斤系数 = 1 / 率
{
  const out = await clean({
    产品资料: [baseRow('有率品', '老色', '码', '码分类')],
    出码率: [{ 品名: '有率品', 出码率: 100 }],
    库存结存表: [{ 品名: '有率品', 颜色: '新色', 数量: 220, 单位: '码' }],
    出入库明细: [],
    欠货: [],
    生产排单: [],
  })
  const row = rowOf(out.tables['总表'], '有率品|新色')
  check('码+率新颜色 · 进总表', Boolean(row), true)
  check('码+率新颜色 · 继承分类', row?.['树形分类'], '码分类')
  near('码+率新颜色 · 公斤系数 0.01', Number(row?.['公斤系数']), 0.01)
  check('码+率新颜色 · accepted 1', out.newSkus.accepted.length, 1)
  check('码+率新颜色 · accepted 单位', out.newSkus.accepted[0].unit, '码')
}

// 3. 码单位新品名、缺出码率：不进行，回传 missingRate（带 inLedger 标记）
{
  const out = await clean({
    产品资料: [baseRow('旧品', '红', '公斤')],
    出码率: [],
    库存结存表: [{ 品名: '缺率品', 颜色: '新色', 数量: 330, 单位: '码', 树形分类: '缺率分类' }],
    出入库明细: [
      { 品名: '缺率品', 颜色: '新色', 单位: '码', 出库数量: 10, 做账日期: '2026-12-20' },
    ],
    欠货: [],
    生产排单: [],
  })
  check('码缺率 · 不进总表', rowOf(out.tables['总表'], '缺率品|新色'), null)
  check('码缺率 · missingRate 1', out.newSkus.missingRate.length, 1)
  check('码缺率 · 品名', out.newSkus.missingRate[0].product, '缺率品')
  check('码缺率 · inLedger', out.newSkus.missingRate[0].inLedger, true)
  check('码缺率 · accepted 0', out.newSkus.accepted.length, 0)
}

// 4. 拿不到单位：剔除并回传 unknownUnit
{
  const out = await clean({
    产品资料: [baseRow('旧品', '红', '公斤')],
    出码率: [],
    库存结存表: [{ 品名: '未知单位品', 颜色: '色', 数量: 10 }],
    出入库明细: [
      { 品名: '无单位新品', 颜色: '蓝', 单位: '', 出库数量: 5, 做账日期: '2026-12-20' },
    ],
    欠货: [],
    生产排单: [],
  })
  check('无单位 · 不进总表(库存)', rowOf(out.tables['总表'], '未知单位品|色'), null)
  check('无单位 · 不进总表(明细)', rowOf(out.tables['总表'], '无单位新品|蓝'), null)
  check('无单位 · unknownUnit 2', out.newSkus.unknownUnit.length, 2)
  check('无单位 · accepted 0', out.newSkus.accepted.length, 0)
}

// 5. 新颜色没写单位：继承同品名字典的单位 / 树形分类
{
  const out = await clean({
    产品资料: [baseRow('有率品', '老色', '码', '码分类')],
    出码率: [{ 品名: '有率品', 出码率: 100 }],
    库存结存表: [],
    出入库明细: [
      { 品名: '有率品', 颜色: '继承色', 单位: '', 出库数量: 50, 做账日期: '2026-12-20' },
    ],
    欠货: [],
    生产排单: [],
  })
  const row = rowOf(out.tables['总表'], '有率品|继承色')
  check('继承单位 / 分类 · 进总表', Boolean(row), true)
  check('继承单位 / 分类 · 分类', row?.['树形分类'], '码分类')
  near('继承单位 / 分类 · 公斤系数 0.01', Number(row?.['公斤系数']), 0.01)
}

// 6. 生产排单单独出现的新品名（没有单位可继承）：剔除并回传 unknownUnit
{
  const out = await clean({
    产品资料: [baseRow('旧品', '红', '公斤')],
    出码率: [],
    库存结存表: [],
    出入库明细: [],
    欠货: [],
    生产排单: [
      { 品名: '排期新品', 颜色: '绿', 实际胚布用量: 200, 生产卡号: 'C1', 下单日期: '2026-12-20', 进仓日期: '', 染厂名称: 'F' },
    ],
  })
  check('排期新品无单位 · 不进总表', rowOf(out.tables['总表'], '排期新品|绿'), null)
  check('排期新品无单位 · unknownUnit 1', out.newSkus.unknownUnit.length, 1)
  check('排期新品无单位 · unknownUnit 品名', out.newSkus.unknownUnit[0].product, '排期新品')
}

// 7. 明细湖回放的历史行不算「本次导表新 SKU」；本次文件里的新 SKU 才算
{
  const out = await clean(
    {
      产品资料: [baseRow('旧品', '红', '公斤')],
      出码率: [],
      库存结存表: [],
      出入库明细: [
        { 品名: '文件新品', 颜色: '红', 单位: '公斤', 出库数量: 10, 做账日期: '2026-12-20' },
      ],
      欠货: [],
      生产排单: [],
    },
    {
      ledger: {
        collect() {},
        async replay({ handle }) {
          handle({ 品名: '湖里旧行', 颜色: '蓝', 单位: '公斤', 出库数量: 10, 做账日期: '2026-12-19' })
        },
      },
    },
  )
  check('回放不算新 SKU · 文件新品进总表', Boolean(rowOf(out.tables['总表'], '文件新品|红')), true)
  check('回放不算新 SKU · 湖里旧行不进总表', rowOf(out.tables['总表'], '湖里旧行|蓝'), null)
  check('回放不算新 SKU · accepted 1', out.newSkus.accepted.length, 1)
}

// 8. 字典里本来就有、只是码单位缺出码率被剔除的 SKU：不算「新 SKU」（由既有 missingSkuCount 报）
{
  const out = await clean({
    产品资料: [baseRow('字典缺率品', '色', '码')],
    出码率: [],
    库存结存表: [{ 品名: '字典缺率品', 颜色: '色', 数量: 100, 单位: '码' }],
    出入库明细: [
      { 品名: '字典缺率品', 颜色: '色', 单位: '码', 出库数量: 5, 做账日期: '2026-12-20' },
    ],
    欠货: [],
    生产排单: [],
  })
  check('字典缺率 · 不算新 SKU accepted', out.newSkus.accepted.length, 0)
  check('字典缺率 · 不算新 SKU missingRate', out.newSkus.missingRate.length, 0)
  check('字典缺率 · 不算新 SKU unknownUnit', out.newSkus.unknownUnit.length, 0)
  check('字典缺率 · 仍记 base.skippedRows', out.stats.base.skippedRows, 1)
}

if (failures.length) {
  console.error(`✗ 导表新 SKU 自检未通过（${failures.length} 项）：`)
  for (const failure of failures) console.error(`  · ${failure}`)
  process.exitCode = 1
} else {
  console.log('✓ 导表新 SKU 自检全部通过')
}
