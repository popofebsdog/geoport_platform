import Papa from 'papaparse'
import { apiUrl, fetchWithAccount } from '@/utils/urls.js'

export const TIME_FORMATS = ['auto', 'YYYY-MM-DD', 'YYYY/MM/DD', 'YYYY-MM-DD HH:mm:ss', 'YYYY/MM/DD HH:mm:ss', 'YYYYMMDD']
const MAX_BYTES = 10 * 1024 * 1024
const segment = value => encodeURIComponent(String(value))
const abort = signal => signal?.throwIfAborted()
const writable = target => { if (target.shareToken) throw new Error('分享附件為唯讀') }

function attachmentPath(target, suffix = '') {
  const root = target.shareToken ? '/shared-project/gis' : `/gis/${segment(target.projectId)}`
  const query = target.featureId == null ? '' : `?featureId=${segment(target.featureId)}`
  return `${root}/layers/${segment(target.layerId)}/attachments${suffix}${query}`
}

async function request(target, suffix, options = {}, binary = false) {
  const url = apiUrl(attachmentPath(target, suffix))
  const settings = { ...options, cache: 'no-store' }
  const response = target.shareToken
    ? await fetch(url, { ...settings, credentials: 'omit', headers: { 'X-Share-Token': target.shareToken } })
    : await fetchWithAccount(url, settings)
  if (binary && response.ok) return response.blob()
  const result = await response.json().catch(() => ({}))
  if (!response.ok || result.success === false) {
    const error = new Error(result.message || `附件操作失敗 (${response.status})`)
    error.status = response.status
    throw error
  }
  return result.data ?? result
}

function validateFile(file, kind) {
  if (!file || !file.size || file.size > MAX_BYTES) throw new Error('檔案不可為空且須小於或等於 10 MiB')
  if (kind === 'chart' && !/\.csv$/i.test(file.name)) throw new Error('請選擇 CSV 檔案')
  if (kind === 'photo' && !/^image\/(jpeg|png|webp|gif)$/.test(file.type)) throw new Error('請選擇 JPEG、PNG、WebP 或 GIF 照片')
  if (!['chart', 'photo'].includes(kind)) throw new Error('不支援的附件類型')
}

export function validateAttachmentConfig(config, headers) {
  if (!config || !headers.includes(config.xColumn)) throw new Error('請選擇 X 軸欄位')
  if (!['datetime', 'number', 'category'].includes(config.xType)) throw new Error('X 軸類型無效')
  if (!TIME_FORMATS.includes(config.timeFormat)) throw new Error('日期格式無效')
  if (!Array.isArray(config.yColumns) || !config.yColumns.length || config.yColumns.length > 6 ||
    new Set(config.yColumns).size !== config.yColumns.length ||
    config.yColumns.some(column => column === config.xColumn || !headers.includes(column))) throw new Error('請選擇 1 至 6 個不同的數值欄位')
  if (typeof config.unit !== 'string' || config.unit.length > 100) throw new Error('單位最多 100 字元')
  return { xColumn: config.xColumn, yColumns: [...config.yColumns], xType: config.xType, timeFormat: config.timeFormat, unit: config.unit }
}

export async function parseAttachmentCSV(file, signal) {
  abort(signal)
  validateFile(file, 'chart')
  const text = await file.text()
  abort(signal)
  const rows = []
  let headers = null
  let failure = null
  // Stream the bounded local text so an over-limit file stops at the first invalid row.
  Papa.parse(text, {
    skipEmptyLines: 'greedy', dynamicTyping: false,
    step(result, parser) {
      const fail = message => { failure = new Error(message); parser.abort() }
      if (result.errors.some(error => error.code !== 'UndetectableDelimiter')) return fail('CSV 格式不正確')
      if (!headers) {
        headers = result.data.map(value => value.trim())
        if (headers.length > 64) return fail('CSV 最多 64 欄')
        if (headers.some(value => !value) || new Set(headers).size !== headers.length) return fail('CSV 欄名不可空白或重複')
      } else {
        if (rows.length >= 50000) return fail('CSV 最多 50000 列')
        if (result.data.length !== headers.length) return fail('CSV 每列欄位數必須一致')
        rows.push(result.data)
      }
    }
  })
  abort(signal)
  if (failure) throw failure
  if (!headers || !rows.length) throw new Error('CSV 必須包含欄名與資料列')
  return { headers, rows, rowCount: rows.length }
}

export const gisAttachmentApi = {
  list: (target, signal) => request(target, '', { signal }),
  chart: (target, id, signal) => request(target, `/${segment(id)}/chart`, { signal }),
  async file(target, item, signal) {
    if (target.shareToken && item.kind !== 'photo') throw new Error('公開分享不提供 CSV 下載')
    return request(target, `/${segment(item.id)}/file`, { signal }, true)
  },
  async upload(target, draft, signal) {
    writable(target)
    validateFile(draft.file, draft.kind)
    const form = new FormData()
    for (const key of ['file', 'kind', 'name', 'description']) form.append(key, draft[key] ?? '')
    if (target.featureId != null) form.append('featureId', target.featureId)
    if (draft.kind === 'chart') form.append('config', JSON.stringify(draft.config))
    return request(target, '', { method: 'POST', body: form, signal })
  },
  async update(target, item, payload, signal) {
    writable(target)
    const body = { revision: item.revision, name: payload.name, description: payload.description }
    if (payload.config) body.config = payload.config
    return request(target, `/${segment(item.id)}`, { method: 'PATCH', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, signal })
  },
  async remove(target, item, signal) {
    writable(target)
    return request(target, `/${segment(item.id)}`, { method: 'DELETE', signal })
  }
}
