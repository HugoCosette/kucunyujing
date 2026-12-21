import { SPU_GRADE_TONES } from '@/stocking/spuGrades'

// 库位看板展示格式化：只处理数字、日期、标签的显示，不做业务计算。

const rawNumber = (value) => {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

export function formatInt(value) {
  const number = rawNumber(value)
  if (number === null) return '—'
  return Math.round(number).toLocaleString('zh-CN')
}

export function formatQty(value) {
  const number = rawNumber(value)
  if (number === null) return '—'
  if (number === 0) return '0'
  const absolute = Math.abs(number)
  const digits = absolute >= 100 ? 0 : absolute >= 10 ? 1 : 2
  return number.toLocaleString('zh-CN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  })
}

export function formatSlot(value) {
  const number = rawNumber(value)
  if (number === null) return '—'
  const rounded = Number(number.toFixed(1))
  if (Math.abs(rounded - Math.round(rounded)) < 0.05) {
    return Math.round(rounded).toLocaleString('zh-CN')
  }
  return rounded.toLocaleString('zh-CN', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })
}

export function formatPercent(value, digits = 1) {
  const number = rawNumber(value)
  if (number === null) return '—'
  return `${(number * 100).toFixed(digits)}%`
}

export function formatSignedInt(value) {
  const number = rawNumber(value)
  if (number === null) return '—'
  const rounded = Math.round(number)
  if (rounded === 0) return '0'
  const text = Math.abs(rounded).toLocaleString('zh-CN')
  return `${rounded > 0 ? '+' : '-'}${text}`
}

export function formatSignedQty(value) {
  const number = rawNumber(value)
  if (number === null) return '—'
  if (Math.abs(number) < 0.005) return '0'
  return `${number > 0 ? '+' : '-'}${formatQty(Math.abs(number))}`
}

export function formatSignedSlot(value) {
  const number = rawNumber(value)
  if (number === null) return '—'
  const rounded = Number(number.toFixed(1))
  if (Math.abs(rounded) < 0.05) return '0'
  return `${rounded > 0 ? '+' : '-'}${formatSlot(Math.abs(rounded))}`
}

export function formatShortDate(value) {
  const text = String(value ?? '').trim()
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  return matched ? `${matched[2]}-${matched[3]}` : ''
}

export function formatDateRange(from, to) {
  const start = formatShortDate(from)
  const end = formatShortDate(to)
  if (!start && !end) return '—'
  if (!end || start === end) return start || end
  return `${start} — ${end}`
}

export function formatFirstIn(value) {
  const text = String(value ?? '').trim()
  if (!text) return '—'
  return text.length > 16 ? text.slice(0, 16) : text
}

export function gradeToneClass(gradeKey) {
  return SPU_GRADE_TONES[gradeKey] ?? 'gray'
}

export function statusClass(status) {
  const key = typeof status === 'string' ? status : status?.key
  if (key === 'over') return 'over'
  if (key === 'tight') return 'tight'
  return 'ok'
}

export function statusLabel(status) {
  if (typeof status === 'string') {
    return { ok: '正常', tight: '紧张', over: '超仓' }[status] ?? '正常'
  }
  return status?.label ?? '正常'
}

export function formatRuleValue(rule) {
  const keyword = String(rule?.keyword ?? '').trim()
  return `${keyword || '默认'}：${Number(rule?.kgPerRoll) || 0} 公斤/条`
}
