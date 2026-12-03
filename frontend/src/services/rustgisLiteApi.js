import api from '@/services/api.js'
import { apiUrl, fetchWithAccount } from '@/utils/urls.js'
import { getFeatureId } from '@/utils/mapGeoUtils.js'

const segment = value => encodeURIComponent(String(value))
const root = pid => `/gis/${segment(pid)}`
const layerPath = (pid, id) => `${root(pid)}/layers/${segment(id)}`
async function data(request) {
  const response = await request
  if (!response?.success) {
    const error = new Error(response?.message || '操作失敗，請重試')
    error.status = response?.status
    throw error
  }
  return response.data
}

export function validateImportFiles(files) {
  if (!files.length) throw new Error('請選擇圖資檔案')
  const sets = new Map()
  for (const file of files) {
    const match = file.name.match(/^(.*)\.(kml|geojson|json|zip|shp|dbf|shx|prj|cpg|tif|tiff)$/i)
    if (!match) throw new Error('僅接受 KML、GeoJSON、SHP 或 GeoTIFF')
    const [, name, extension] = match
    const ext = extension.toLowerCase()
    if (['shp', 'dbf', 'shx', 'prj', 'cpg'].includes(ext)) {
      const key = name.toLowerCase()
      if (!sets.has(key)) sets.set(key, new Set())
      sets.get(key).add(ext)
    }
  }
  for (const [name, extensions] of sets) {
    if (!['shp', 'dbf', 'shx', 'prj'].every(ext => extensions.has(ext))) {
      throw new Error(`${name} 缺少同名 .shp / .dbf / .shx / .prj 配套檔案`)
    }
  }
}

export const editorId = feature => String(feature?.properties?.__geoport_uid ?? feature?.properties?.ProfileId ?? '')

export function prepareGeoJSON(input) {
  if (input?.type !== 'FeatureCollection' || !Array.isArray(input.features)) throw new Error('圖層不是有效的 FeatureCollection')
  const geojson = JSON.parse(JSON.stringify(input))
  let changed = false
  const ids = new Set()
  for (const feature of geojson.features) {
    feature.properties ||= {}
    if (feature.properties.__geoport_uid != null && typeof feature.properties.__geoport_uid !== 'string') throw new Error('圖徵編輯識別碼格式不正確')
    const previous = feature.properties.ProfileId
    const id = String(previous ?? getFeatureId(feature, crypto.randomUUID()))
    feature.properties.ProfileId = id
    const key = editorId(feature)
    if (!id.trim() || !key.trim() || ids.has(key)) throw new Error('圖層含空白或重複的編輯識別碼 (ProfileId)，請修正來源圖資')
    ids.add(key)
    changed ||= previous !== id
  }
  return { geojson, changed }
}

export function createFeature(geometry, annotation = false) {
  return { type: 'Feature', geometry, properties: {
    ProfileId: crypto.randomUUID(), __geoport_label: '',
    ...(annotation ? { __geoport_annotation: true } : {})
  } }
}

export const rustgisLiteApi = {
  list: (pid, signal) => data(api.get(root(pid), { signal })),
  get: (pid, id, signal) => data(api.get(layerPath(pid, id), { signal, timeout: 0 })),
  import(pid, files, signal) {
    validateImportFiles(files)
    const form = new FormData()
    files.forEach(file => form.append('files', file))
    return data(api.post(`${root(pid)}/import`, form, { signal, timeout: 0 }))
  },
  create: (pid, payload, signal) => data(api.post(`${root(pid)}/layers`, payload, { signal, timeout: 0 })),
  update: (pid, id, payload, signal) => data(api.put(layerPath(pid, id), payload, { signal, timeout: 0 })),
  remove: (pid, id, signal) => data(api.delete(layerPath(pid, id), { signal })),
  photos: (fileId, featureId, signal) => data(api.get(`/data/feature/${segment(fileId)}/${segment(featureId)}`, { signal })),
  attachPhoto(fileId, feature, file, name, signal, description = '') {
    if (!/^image\/(jpeg|png|webp|gif)$/.test(file.type)) throw new Error('請選擇 JPEG、PNG、WebP 或 GIF 照片')
    if (typeof description !== 'string' || description.length > 4000) throw new Error('照片敘述最多 4000 字元')
    const form = new FormData()
    form.append('file', file)
    form.append('data_files_id', fileId)
    form.append('feature_id', feature.properties.ProfileId)
    form.append('upload_name', name || file.name)
    form.append('upload_description', description.trim())
    form.append('feature_properties', JSON.stringify(feature.properties))
    return data(api.post('/data/feature/upload', form, { signal, timeout: 0 }))
  },
  deletePhoto: (id, signal) => data(api.delete(`/data/feature/${segment(id)}`, { signal })),
  updatePhoto(id, description, signal) {
    if (typeof description !== 'string' || description.length > 4000) throw new Error('照片敘述最多 4000 字元')
    return data(api.patch(`/data/feature/${segment(id)}`, { upload_description: description.trim() }, { signal }))
  },
  async download(pid, id, format, signal) {
    if (!['geojson', 'kml', 'shp', 'original'].includes(format)) throw new Error('不支援的匯出格式')
    const response = await fetchWithAccount(apiUrl(`${layerPath(pid, id)}/export?format=${format}`), { signal, cache: 'no-store' })
    if (!response.ok) throw new Error(`匯出失敗 (${response.status})`)
    let warning = response.headers.get('X-GeoPort-Warning') || ''
    try { warning = decodeURIComponent(warning) } catch { /* Keep malformed server warnings visible. */ }
    return { blob: await response.blob(), warning }
  }
}
