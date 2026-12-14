import { apiUrl, fetchWithAccount } from '@/utils/urls.js'

export const WARNING_KINDS = [
  { key: 'rainfall', label: '雨量' },
  { key: 'earthquake', label: '地震' },
  { key: 'microseismic', label: '微地動' }
]

export function createDefaultWarningConfig() {
  const timing = () => ({ triggerSeconds: 0, recoverySeconds: 0 })
  return {
    rules: {
      rainfall: { enabled: false, metric: 'accumulated', windowHours: 24, yellow: null, red: null, ...timing() },
      earthquake: { enabled: false, metric: 'pga', yellow: null, red: null, ...timing() },
      microseismic: { enabled: false, warningTypes: [], alertTypes: [], ...timing() }
    },
    sources: Object.fromEntries(WARNING_KINDS.map(({ key }) => [key, {
      enabled: false, endpoint: '', pollSeconds: 60, staleSeconds: 1200,
      credentialEnv: '', stationCode: '', stationName: '', latitude: null, longitude: null
    }]))
  }
}

export function warningPermissions(canEdit, user) {
  const edit = canEdit === true && ['admin', 'editor'].includes(user?.role)
  return { edit, publish: edit && user.role === 'admin' }
}

const finite = value => typeof value === 'number' && Number.isFinite(value)
const integerIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max
export function validateWarningConfig(config) {
  const errors = []
  for (const { key, label } of WARNING_KINDS) {
    const rule = config.rules[key], source = config.sources[key]
    if (!integerIn(rule.triggerSeconds, 0, 86400) || !integerIn(rule.recoverySeconds, 0, 86400)) errors.push(`${label}：觸發與解除持續時間須為 0 至 86400 秒的整數。`)
    if (key !== 'microseismic') {
      if ((rule.enabled || rule.yellow !== null) && (!finite(rule.yellow) || rule.yellow < 0)) errors.push(`${label}：黃色門檻須為非負數。`)
      if ((rule.enabled || rule.red !== null) && (!finite(rule.red) || rule.red < 0)) errors.push(`${label}：紅色門檻須為非負數。`)
      if (finite(rule.yellow) && finite(rule.red) && rule.red <= rule.yellow) errors.push(`${label}：紅色門檻須大於黃色門檻。`)
    } else if (rule.enabled && !rule.warningTypes.length && !rule.alertTypes.length) errors.push('微地動：至少設定一種警告或警戒類型。')
    if (key === 'rainfall' && (!integerIn(rule.windowHours, 1, 168) || !['accumulated', 'hourly'].includes(rule.metric))) errors.push('雨量：時間窗須為 1 至 168 小時，並選擇有效指標。')
    if (!integerIn(source.pollSeconds, 30, 86400)) errors.push(`${label}：擷取間隔須為 30 至 86400 秒的整數。`)
    if (!integerIn(source.staleSeconds, source.pollSeconds, 604800)) errors.push(`${label}：過期時間須不小於擷取間隔，且不超過 604800 秒。`)
    if (source.credentialEnv && !/^WARNING_SOURCE_TOKEN_[A-Z0-9_]+$/.test(source.credentialEnv)) errors.push(`${label}：憑證參照須為 WARNING_SOURCE_TOKEN_* 環境變數名稱。`)
    if (source.endpoint || source.enabled) {
      try {
        const url = new URL(source.endpoint)
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || url.search || url.pathname !== '/') throw new Error()
      } catch { errors.push(`${label}：端點須為 HTTP(S) 來源主機，不可含路徑、查詢參數或帳密。`) }
    }
    if (source.latitude !== null && (!finite(source.latitude) || Math.abs(source.latitude) > 90)) errors.push(`${label}：緯度須介於 -90 與 90。`)
    if (source.longitude !== null && (!finite(source.longitude) || Math.abs(source.longitude) > 180)) errors.push(`${label}：經度須介於 -180 與 180。`)
  }
  return errors
}

export function importRainfallDraft(config, thresholds) {
  if (!finite(thresholds?.yellow) || !finite(thresholds?.red) || thresholds.yellow < 0 || thresholds.red <= thresholds.yellow) throw new Error('瀏覽器雨量門檻無效。')
  const draft = JSON.parse(JSON.stringify(config))
  Object.assign(draft.rules.rainfall, { yellow: thresholds.yellow, red: thresholds.red })
  return draft
}

export function managementError(error) {
  const status = error?.status ?? error?.response?.status
  if (status === 409) return '版本衝突，尚未儲存的內容已保留。請核對最新版本後重新載入。'
  if (status === 403) return '目前帳號沒有此操作權限，內容已保留。'
  if (status === 401) return '登入已失效，內容已保留。'
  if (status === 413) return '檔案超過服務允許的大小，內容已保留。'
  if (status === 415) return '不支援此檔案格式，內容已保留。'
  if (status === 422) return '圖資內容或座標系統無法辨識，內容已保留。'
  if (status === 429) return '來源測試忙碌中，請稍後重試。'
  if (status === 404 || status === 503) return '管理服務尚未就緒或資料不存在，內容已保留。'
  return '操作未完成，內容已保留。請檢查欄位與服務狀態後重試。'
}

const segment = value => encodeURIComponent(String(value))
const root = id => `/warning-management/regions/${segment(id)}`
async function request(path, method = 'GET', body, signal, binary = false) {
  const multipart = body instanceof FormData
  const response = await fetchWithAccount(apiUrl(path), {
    method, signal, cache: 'no-store',
    ...(body === undefined ? {} : { body: multipart ? body : JSON.stringify(body) }),
    headers: multipart || body === undefined ? {} : { 'Content-Type': 'application/json' }
  })
  if (!response.ok) throw Object.assign(new Error('Warning management request failed'), { status: response.status })
  if (binary === 'download') {
    const header = response.headers.get('Content-Disposition') || ''
    const encoded = header.match(/filename\*=UTF-8''([^;]+)/i)
    const quoted = header.match(/filename="((?:[^"\\]|\\.)*)"/i)
    let filename = quoted?.[1]?.replace(/\\(.)/g, '$1') || header.match(/filename=([^;\s]+)/i)?.[1] || 'original'
    try { if (encoded) filename = decodeURIComponent(encoded[1]) } catch { /* Keep the ASCII fallback for malformed extended names. */ }
    return { blob: await response.blob(), filename: filename.replace(/[\\/\u0000-\u001f\u007f]/g, '_') }
  }
  if (binary) return response.blob()
  const result = await response.json()
  if (!result.success) throw new Error('Warning management request failed')
  return result.data
}
function fileBody(files, fields) {
  const body = new FormData()
  for (const file of files) body.append('files[]', file)
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) body.append(key, String(value))
  return body
}

export const warningManagementApi = {
  getSettings: (id, signal) => request(`${root(id)}/settings`, 'GET', undefined, signal),
  saveSettings: (id, revision, config, reason, signal) => request(`${root(id)}/settings`, 'PUT', { revision, config, reason }, signal),
  publish: (id, revision, reason, signal) => request(`${root(id)}/publish`, 'POST', { revision, reason }, signal),
  rollback: (id, revision, version, reason, signal) => request(`${root(id)}/rollback`, 'POST', { revision, version, reason }, signal),
  versions: (id, signal) => request(`${root(id)}/versions`, 'GET', undefined, signal),
  version: (id, version, signal) => request(`${root(id)}/versions/${segment(version)}`, 'GET', undefined, signal),
  trial: (id, revision, config, signal) => request(`${root(id)}/trial`, 'POST', { revision, config }, signal),
  testSource: (id, kind, source, signal) => request(`${root(id)}/sources/${segment(kind)}/test`, 'POST', { source }, signal),
  monitoring: (id, signal) => request(`${root(id)}/monitoring`, 'GET', undefined, signal),
  damanTrafficLight: (id, signal) => request(`${root(id)}/daman/traffic-light`, 'GET', undefined, signal),
  bindDamanTrafficLight: (id, lightId, sourceUrl, signal) => request(`${root(id)}/daman/traffic-light/locations/${segment(lightId)}`, 'PUT', { sourceUrl }, signal),
  unbindDamanTrafficLight: (id, lightId, signal) => request(`${root(id)}/daman/traffic-light/locations/${segment(lightId)}`, 'DELETE', undefined, signal),
  layers: (id, signal) => request(`${root(id)}/layers`, 'GET', undefined, signal),
  layer: (id, layerId, signal) => request(`${root(id)}/layers/${segment(layerId)}`, 'GET', undefined, signal),
  importLayer: (id, files, fields, signal) => request(`${root(id)}/layers`, 'POST', fileBody(files, fields), signal),
  uploadLayerVersion: (id, layerId, revision, files, signal) => request(`${root(id)}/layers/${segment(layerId)}/versions`, 'POST', fileBody(files, { revision }), signal),
  updateLayer: (id, layerId, revision, changes, signal) => request(`${root(id)}/layers/${segment(layerId)}`, 'PATCH', { revision, ...changes }, signal),
  publishLayer: (id, layerId, revision, reason, signal) => request(`${root(id)}/layers/${segment(layerId)}/publish`, 'POST', { revision, reason }, signal),
  rollbackLayer: (id, layerId, revision, version, reason, signal) => request(`${root(id)}/layers/${segment(layerId)}/rollback`, 'POST', { revision, version, reason }, signal),
  disableLayer: (id, layerId, revision, signal) => request(`${root(id)}/layers/${segment(layerId)}`, 'DELETE', { revision }, signal),
  layerVersions: (id, layerId, signal) => request(`${root(id)}/layers/${segment(layerId)}/versions`, 'GET', undefined, signal),
  layerData: (id, layerId, draft, signal) => request(`${root(id)}/layers/${segment(layerId)}/data${draft ? '?draft=true' : ''}`, 'GET', undefined, signal),
  layerTile: (id, layerId, coords, draft, signal) => request(`${root(id)}/layers/${segment(layerId)}/tiles/${coords.z}/${coords.x}/${coords.y}.png${draft ? '?draft=true' : ''}`, 'GET', undefined, signal, true),
  downloadLayer: (id, layerId, signal) => request(`${root(id)}/layers/${segment(layerId)}/download`, 'GET', undefined, signal, 'download')
}
