// ECharts 只注册弹窗统计图真正用到的图表与组件，避免把整包 charts/components（含 Pie/Map/Geo/DataZoom 等）都打进 chunk。
// 用静态具名导入，Rollup 可以 tree-shake 掉未使用的图表/组件；模块级单例，避免每个弹窗实例重复 use()。
import { init, use } from 'echarts/core'
import { BarChart, LineChart } from 'echarts/charts'
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'

use([BarChart, LineChart, GridComponent, LegendComponent, TooltipComponent, CanvasRenderer])

export { init }
export default init