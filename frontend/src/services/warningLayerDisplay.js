import L from 'leaflet'
import { apiUrl, fetchWithAccount } from '@/utils/urls.js'
import { createPublicationRasterLayer } from '@/services/publicationRasterLayer.js'

const root = (region, id) => `/warning-management/regions/${encodeURIComponent(region)}/layers/${encodeURIComponent(id)}`
export const activeWarningLayers = layers => layers.filter(layer => layer.active === true).slice().sort((a, b) => (a.order || 0) - (b.order || 0))
const versionQuery = version => Number.isSafeInteger(version) && version > 0 ? `?version=${version}` : ''
export async function readWarningLayer(region, id, signal, version) {
  const response = await fetchWithAccount(apiUrl(`${root(region, id)}/data${versionQuery(version)}`), { signal, cache: 'no-store' })
  const body = await response.json()
  if (!response.ok || !body.success) throw new Error(body.message || '圖層無法讀取')
  return body.data
}
async function readTile(region, id, coords, signal, version) {
  const { z, x, y } = coords
  const response = await fetchWithAccount(apiUrl(`${root(region, id)}/tiles/${z}/${x}/${y}.png${versionQuery(version)}`), { signal, cache: 'no-store' })
  if (!response.ok) throw new Error('影像圖磚無法讀取')
  return response.blob()
}
const safeColor = value => /^#[a-f\d]{6}$/i.test(value || '') ? value : '#0d9488'
const isMilestone = feature => feature.geometry?.type === 'Point' && Boolean(feature.properties?.里程數)

export class WarningLayerDisplay {
  constructor(map, { onError = () => {}, onInSAR = () => {}, onVisibility = () => {} } = {}) {
    this.map = map
    this.onError = onError
    this.onInSAR = onInSAR
    this.onVisibility = onVisibility
    this.groups = new Map()
    this.cache = new Map()
    this.visibility = new Map()
  }

  clear() {
    this.controller?.abort()
    this.controller = null
    this.control?.remove()
    this.control = null
    this.groups.forEach(({ group }) => group.remove())
    this.groups.clear()
    this.cache.clear()
  }

  update(region, layers, primaryRoadId) {
    if (this.region !== region) { this.visibility.clear(); this.fitPending = true }
    this.clear()
    this.region = region
    const controller = new AbortController()
    this.controller = controller
    this.control = L.control.layers({}, {}, { collapsed: true, position: 'topright' }).addTo(this.map)
    let index = 0
    for (const layer of activeWarningLayers(layers)) {
      const zIndex = 220 + index++
      const group = L.layerGroup()
      const entry = { group, layer, loaded: false, loading: false }
      this.groups.set(layer.id, entry)
      const name = document.createElement('span')
      name.textContent = layer.name
      this.control.addOverlay(group, name.outerHTML)
      group.on('add', async () => {
        this.visibility.set(layer.id, true)
        if (!controller.signal.aborted) this.onVisibility(layer.purpose, true)
        if (entry.loaded || entry.loading || controller.signal.aborted) return
        entry.loading = true
        try {
          const body = await this.data(layer.id, controller)
          if (controller.signal.aborted || !this.map.hasLayer(group)) return
          let display
          const opacity = Number.isFinite(layer.opacity) ? layer.opacity : 1
          if (body.kind === 'raster') {
            display = createPublicationRasterLayer(body.bounds, (coords, signal) => readTile(region, layer.id, coords, signal, layer.publishedVersion), controller.signal,
              () => this.onError(`${layer.name}：影像圖磚無法讀取`))
            display.setOpacity(opacity)
            display.setZIndex(zIndex)
          } else {
            if (body.geojson?.type !== 'FeatureCollection') throw new Error('圖層格式不正確')
            display = L.geoJSON(body.geojson, {
              filter: feature => layer.id !== primaryRoadId || !isMilestone(feature),
              style: { color: safeColor(layer.color), weight: 3, opacity, fillOpacity: .18 * opacity },
              pointToLayer: (_feature, latlng) => L.circleMarker(latlng, { radius: 5, color: safeColor(layer.color), opacity, fillOpacity: opacity, weight: 2 }),
              onEachFeature: (feature, item) => {
                const label = document.createElement('span')
                label.textContent = feature.properties?.__geoport_label || feature.properties?.name || layer.name
                item.bindTooltip(label)
                const details = document.createElement('dl')
                for (const [key, value] of Object.entries(feature.properties || {}).slice(0, 30)) {
                  const term = document.createElement('dt'), definition = document.createElement('dd')
                  term.textContent = key
                  definition.textContent = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
                  definition.style.overflowWrap = 'anywhere'
                  details.append(term, definition)
                }
                item.bindPopup(details, { maxWidth: 320 })
                if (layer.purpose === 'insar') item.on('click', () => this.onInSAR(feature))
              }
            })
          }
          display.addTo(group)
          entry.loaded = true
          const bounds = display.getBounds?.()
          if (this.fitPending && bounds?.isValid()) { this.map.fitBounds(bounds, { padding: [24, 24], maxZoom: 17 }); this.fitPending = false }
        } catch (error) { if (!controller.signal.aborted) this.onError(`${layer.name}：${error.message || '圖層載入失敗'}`) }
        finally { entry.loading = false }
      })
      group.on('remove', () => {
        if (!controller.signal.aborted) {
          this.visibility.set(layer.id, false)
          this.onVisibility(layer.purpose, [...this.groups.values()].some(entry => entry.layer.purpose === layer.purpose && this.map.hasLayer(entry.group)))
        }
      })
      if (this.visibility.get(layer.id) ?? layer.defaultVisible !== false) group.addTo(this.map)
    }
  }

  data(id, controller = this.controller) {
    if (!this.cache.has(id)) {
      const pending = readWarningLayer(this.region, id, controller.signal, this.groups.get(id)?.layer.publishedVersion).catch(error => {
        if (this.controller === controller) this.cache.delete(id)
        throw error
      })
      this.cache.set(id, pending)
    }
    return this.cache.get(id)
  }

  setPurposeVisible(purpose, visible) {
    this.groups.forEach(({ layer, group }) => {
      if (layer.purpose !== purpose) return
      if (visible) group.addTo(this.map)
      else group.remove()
    })
  }
}
