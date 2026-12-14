const options = { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
const minuteFormat = new Intl.DateTimeFormat('zh-TW', options)
const secondFormat = new Intl.DateTimeFormat('zh-TW', { ...options, second: '2-digit' })

export function formatDateTime(value, { seconds = false } = {}) {
  if (value == null || value === '' || typeof value === 'boolean') return '未提供'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '未提供' : (seconds ? secondFormat : minuteFormat).format(date).replace(/\s+/g, ' ')
}
