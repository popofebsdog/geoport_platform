import Papa from 'papaparse'
import api from '@/services/api.js'

export function parseCoordinateText(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('請輸入座標')
  const result = Papa.parse(text, {
    delimitersToGuess: [',', '\t'], skipEmptyLines: true,
    dynamicTyping: false, preview: 1002
  })
  if (result.errors.length) throw new Error('座標 CSV 或 Tab 格式不正確')
  const rows = result.data
  if (rows[0]?.length === 2 && rows[0].every((value, index) => value.trim().toUpperCase() === ['X', 'Y'][index])) rows.shift()
  if (!rows.length || rows.length > 1000 || result.meta.truncated) throw new Error('座標須包含 1 至 1000 點')
  return rows.map((row, index) => {
    if (row.length !== 2) throw new Error(`第 ${index + 1} 列須恰有 X、Y 兩欄`)
    return row.map(value => {
      const text = value.trim()
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) || !Number.isFinite(Number(text))) {
        throw new Error(`第 ${index + 1} 列須填入有限數值`)
      }
      return Number(text)
    })
  })
}

const root = pid => `/gis/${encodeURIComponent(String(pid))}/tools`

async function data(request) {
  const response = await request
  if (!response?.success) {
    const error = new Error(response?.message || '操作失敗，請重試')
    error.status = response?.status
    throw error
  }
  return response.data
}

export const gisGeometryApi = {
  coordinates: (pid, payload, signal) => data(api.post(`${root(pid)}/coordinates`, payload, { signal, timeout: 0 })),
  measure: (pid, payload, signal) => data(api.post(`${root(pid)}/measure`, payload, { signal, timeout: 0 }))
}
