<template>
  <section class="shared-gis" aria-label="唯讀 GIS 圖面">
    <aside class="shared-gis-sidebar" aria-label="分享圖層">
      <header><span>唯讀圖面</span><h1>{{ snapshot.project.name }}</h1><p v-if="snapshot.project.description">{{ snapshot.project.description }}</p></header>
      <section class="shared-gis-layers">
        <h2>圖層 <span>{{ assets.length }}</span></h2>
        <p v-if="!assets.length" class="shared-gis-empty">尚無圖層</p>
        <div v-for="asset in assets" :key="asset.id" class="shared-gis-layer">
          <label><input type="checkbox" :checked="Boolean(displays[asset.id])" :disabled="pending[asset.id]" @change="toggle(asset, $event.target.checked)" /><i :style="{ backgroundColor: safeColor(asset.color) }"></i><span>{{ asset.name }}</span></label>
          <button type="button" :disabled="!displays[asset.id]" :title="`縮放至 ${asset.name}`" :aria-label="`縮放至 ${asset.name}`" @click="fit(asset.id)"><LocateFixed :size="17" /></button>
          <button type="button" class="shared-attachment-trigger" :aria-expanded="attachmentLayerId === asset.id" @click="attachmentLayerId = attachmentLayerId === asset.id ? '' : asset.id">照片與圖表</button>
          <GISAttachmentPanel v-if="attachmentLayerId === asset.id" class="shared-layer-attachments" :layer-id="asset.id" :share-token="shareToken" read-only />
          <small v-if="pending[asset.id]" role="status">載入中</small>
          <small v-if="errors[asset.id]" class="shared-gis-error" role="alert">{{ errors[asset.id] }}</small>
        </div>
      </section>
      <section v-if="selected" class="shared-gis-details">
        <header><h2>{{ selectedTitle }}</h2><button type="button" title="取消選取" aria-label="取消選取" @click="selected = null"><X :size="17" /></button></header>
        <span class="shared-gis-type">{{ selected.layerName }} · {{ geometryName(selected.feature.geometry?.type) }}</span>
        <dl><template v-for="[key, value] in properties" :key="key"><dt>{{ key }}</dt><dd>{{ value }}</dd></template></dl>
        <h3 v-if="selectedPhotos.length">照片 <span>{{ selectedPhotos.length }}</span></h3>
        <div class="shared-gis-photos">
          <button v-for="photo in selectedPhotos" :key="photo.id" type="button" :aria-label="`查看照片 ${photo.name}`" @click="openPhoto(photo)">
            <img v-if="photoUrls[photo.id]" :src="photoUrls[photo.id]" :alt="photo.name" />
            <span v-else class="shared-gis-photo-state">{{ photoErrors[photo.id] ? '照片無法讀取' : '載入照片中' }}</span>
            <strong>{{ photo.name }}</strong><p v-if="photo.description">{{ photo.description }}</p>
          </button>
        </div>
        <GISAttachmentPanel :key="`${selected.layerId}:${selectedEditorId}`" ref="featureAttachments" :layer-id="selected.layerId" :feature-id="selectedEditorId" :share-token="shareToken" read-only />
      </section>
      <section v-if="projectPhotos.length" class="shared-gis-project-photos">
        <h2>專案照片 <span>{{ projectPhotos.length }}</span></h2>
        <button v-for="photo in projectPhotos" :key="photo.id" type="button" :aria-label="`查看專案照片 ${photo.name}`" @click="openProjectPhoto(photo)"><Camera :size="18" /><span>{{ photo.name }}</span></button>
      </section>
      <p v-if="snapshot.warnings?.length" class="shared-gis-note" role="status">{{ snapshot.warnings.join('；') }}</p>
      <p v-if="galleryError" class="shared-gis-note" role="alert">{{ galleryError }}</p>
    </aside>
    <div class="shared-gis-canvas">
      <div ref="map" class="shared-gis-map"></div>
      <button type="button" class="shared-gis-fit" title="全部圖層" aria-label="縮放至全部圖層" @click="fitAll"><Scan :size="19" /></button>
      <div v-if="hoverPhoto" class="shared-gis-hover-preview" :style="{ left: `${hoverPhoto.left}px`, top: `${hoverPhoto.top}px`, width: `${hoverPhoto.width}px` }" role="status" aria-label="圖徵照片預覽">
        <div class="shared-hover-image"><img :src="hoverPhoto.url" :alt="hoverPhoto.name" @error="hideFeatureHover" /><span>{{ hoverPhoto.count }} 張</span></div>
        <div class="shared-hover-caption"><strong>{{ hoverPhoto.label }}</strong><p v-if="hoverPhoto.description">{{ hoverPhoto.description }}</p></div>
      </div>
    </div>
    <GISPhotoPreview v-if="preview" :photo="preview" :photos="gallery" :feature-name="galleryAssets.length ? snapshot.project.name : selectedTitle" @close="preview = null" />
  </section>
</template>

<script>
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { markRaw } from 'vue'
import { LocateFixed, X, Scan, Camera } from '@lucide/vue'
import GISPhotoPreview from './GISPhotoPreview.vue'
import GISAttachmentPanel from './GISAttachmentPanel.vue'
import { createPublicationRasterLayer } from '@/services/publicationRasterLayer.js'
import { gisAttachmentApi } from '@/services/gisAttachmentApi.js'

export default {
  name: 'SharedGISMap',
  components: { LocateFixed, X, Scan, Camera, GISPhotoPreview, GISAttachmentPanel },
  props: {
    snapshot: { type: Object, required: true }, assetLoader: { type: Function, required: true },
    layerLoader: { type: Function, required: true }, tileLoader: { type: Function, required: true }, shareToken: { type: String, default: '' }
  },
  data: () => ({ map: null, displays: {}, pending: {}, errors: {}, touched: markRaw(new Set()), selected: null, photoUrls: {}, photoErrors: {}, preview: null, galleryAssets: [], galleryError: '', controller: null, initialBounds: null, attachmentLayerId: '', hoverPhoto: null, hoverTimer: null, hoverController: null, hoverEpoch: 0 }),
  computed: {
    assets() { return this.snapshot.gisLayers || [] },
    selectedEditorId() { const properties = this.selected?.feature.properties; return String(properties?.__geoport_uid ?? properties?.ProfileId ?? '') },
    selectedTitle() { return this.selected?.feature.properties?.__geoport_label || this.selected?.feature.properties?.name || this.selected?.feature.properties?.Name || this.selected?.layerName || '圖徵' },
    selectedPhotos() {
      if (!this.selected) return []
      const id = String(this.selected.feature.properties?.ProfileId ?? '')
      return this.snapshot.media.filter(photo => photo.collection === 'featurePhotos' && photo.fileId === this.selected.layerId && String(photo.featureId) === id && /^image\//.test(photo.mimeType))
    },
    projectPhotos() { return (this.snapshot.media || []).filter(photo => photo.collection === 'media' && /^image\//.test(photo.mimeType)) },
    gallery() { return (this.galleryAssets.length ? this.galleryAssets : this.selectedPhotos).filter(photo => this.photoUrls[photo.id]).map(photo => ({ ...photo, url: this.photoUrls[photo.id] })) },
    properties() {
      return Object.entries(this.selected?.feature.properties || {}).filter(([key]) => !/^__geoport_|^ProfileId$/.test(key)).slice(0, 30)
        .map(([key, value]) => [key, value == null ? '未提供' : typeof value === 'object' ? JSON.stringify(value) : String(value)])
    }
  },
  watch: { shareToken() { this.hideFeatureHover() } },
  mounted() {
    this.controller = new AbortController()
    this.map = markRaw(L.map(this.$refs.map, { preferCanvas: true }).setView([23.7, 121], 7))
    L.tileLayer('https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}', { maxZoom: 20, attribution: '&copy; NLSC' }).addTo(this.map)
    L.control.scale({ imperial: false }).addTo(this.map)
    this.map.on('movestart zoomstart resize', this.hideFeatureHover)
    const locations = [this.snapshot.project, ...(this.snapshot.children || [])].filter(item => item.location).map(item => ({ ...item.location, name: item.name }))
    const points = [...locations, ...(this.snapshot.points || [])].filter(point => Number.isFinite(point.latitude) && Number.isFinite(point.longitude))
    this.initialBounds = markRaw(L.latLngBounds([]))
    points.forEach(point => {
      const text = document.createElement('span'); text.textContent = point.name || '專案點位'
      L.circleMarker([point.latitude, point.longitude], { radius: 6, color: '#fff', weight: 2, fillColor: '#b95142', fillOpacity: 1 }).bindTooltip(text).addTo(this.map)
      this.initialBounds.extend([point.latitude, point.longitude])
    })
    this.fitAll()
    this.observer = new ResizeObserver(() => this.map?.invalidateSize())
    this.observer.observe(this.$refs.map)
    // Load sequentially to keep native conversion and raster service work bounded.
    this.loadInitial()
  },
  methods: {
    safeColor(color) { return /^#[\da-f]{6}$/i.test(color || '') ? color : '#0d9488' },
    geometryName(type) { return ({ Point: '點', MultiPoint: '多點', LineString: '線', MultiLineString: '多線', Polygon: '面', MultiPolygon: '多面' })[type] || type || '圖徵' },
    async loadInitial() {
      for (const asset of this.assets.slice(0, 20)) {
        if (this.controller.signal.aborted) return
        if (this.touched.has(asset.id)) continue
        await this.toggle(asset, true, false)
      }
      if (!this.controller.signal.aborted) this.fitAll()
    },
    async toggle(asset, enabled, focus = true) {
      if (focus) this.touched.add(asset.id)
      if (this.pending[asset.id]) return
      if (!enabled) {
        this.hideFeatureHover()
        this.displays[asset.id]?.remove(); delete this.displays[asset.id]
        if (this.selected?.layerId === asset.id) { this.selected = null; this.preview = null }
        return
      }
      if (this.displays[asset.id]) { if (focus) this.fit(asset.id); return }
      this.pending[asset.id] = true; this.errors[asset.id] = ''
      try {
        const data = await this.layerLoader(asset.id, this.controller.signal)
        if (this.controller.signal.aborted) return
        let display
        if (asset.kind === 'raster') {
          const bounds = data.bounds
          if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)) throw new Error('正射影像缺少定位範圍')
          display = this.rasterLayer(asset, bounds)
        } else {
          const color = this.safeColor(asset.color)
          display = L.geoJSON(data.geojson, {
            style: { color, weight: 3, fillOpacity: .18 },
            pointToLayer: (_feature, latlng) => L.circleMarker(latlng, { radius: 7, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1 }),
            onEachFeature: (feature, layer) => {
              const text = document.createElement('span'); text.textContent = this.featureTitle(asset, feature)
              layer.bindTooltip(text, { permanent: Boolean(feature.properties?.__geoport_label) })
              layer.on('mouseover', event => this.startFeatureHover(asset, feature, event.latlng || layer.getLatLng?.()))
              layer.on('mouseout', this.hideFeatureHover)
              layer.on('click', () => this.selectFeature(asset, feature))
            }
          })
        }
        this.displays[asset.id] = markRaw(display)
        display.addTo(this.map)
        if (focus) this.fit(asset.id)
      } catch (error) { if (!this.controller.signal.aborted) this.errors[asset.id] = error.message || '圖層讀取失敗' }
      finally { this.pending[asset.id] = false }
    },
    rasterLayer(asset, bounds) {
      return createPublicationRasterLayer(bounds, (coords, signal) => this.tileLoader(asset.id, coords, signal), this.controller.signal,
        () => { this.errors[asset.id] = '正射影像圖磚無法讀取，請稍後重新開啟圖層' })
    },
    fit(id) { const bounds = this.displays[id]?.getBounds?.(); if (bounds?.isValid()) this.map.fitBounds(bounds, { padding: [28, 28], maxZoom: 17 }) },
    fitAll() {
      const bounds = L.latLngBounds(this.initialBounds || [])
      Object.values(this.displays).forEach(layer => { const next = layer.getBounds?.(); if (next?.isValid()) bounds.extend(next) })
      if (bounds.isValid()) this.map.fitBounds(bounds, { padding: [28, 28], maxZoom: 17 })
    },
    featureTitle(asset, feature) { return feature.properties?.__geoport_label || feature.properties?.name || feature.properties?.Name || asset.name || '圖徵' },
    hideFeatureHover() {
      clearTimeout(this.hoverTimer); this.hoverTimer = null
      this.hoverController?.abort(); this.hoverController = null
      if (this.hoverPhoto?.url) URL.revokeObjectURL(this.hoverPhoto.url)
      this.hoverPhoto = null; this.hoverEpoch++
    },
    startFeatureHover(asset, feature, latlng) {
      this.hideFeatureHover()
      if (!latlng || this.preview || this.controller?.signal.aborted) return
      const generation = this.hoverEpoch
      this.hoverTimer = setTimeout(() => this.showFeatureHover(asset, feature, latlng, generation), 220)
    },
    async showFeatureHover(asset, feature, latlng, generation) {
      if (!this.map || generation !== this.hoverEpoch || this.preview || this.controller?.signal.aborted) return
      const controller = markRaw(new AbortController())
      this.hoverController = controller
      const current = () => generation === this.hoverEpoch && !controller.signal.aborted && !this.controller?.signal.aborted && this.map && !this.preview
      try {
        const properties = feature.properties || {}
        const profileId = properties.ProfileId
        let photos = profileId == null ? [] : (this.snapshot.media || []).filter(photo => photo.collection === 'featurePhotos' &&
          photo.fileId === asset.id && String(photo.featureId) === String(profileId) && /^image\//.test(photo.mimeType))
        let target
        if (!photos.length) {
          const featureId = properties.__geoport_uid ?? profileId
          if (featureId == null || String(featureId) === '' || !this.shareToken) return
          target = { layerId: asset.id, featureId: String(featureId), shareToken: this.shareToken }
          const result = await gisAttachmentApi.list(target, controller.signal)
          if (!current()) return
          photos = result.attachments.filter(photo => photo.kind === 'photo')
        }
        if (!photos.length || !current()) return
        const photo = photos[0]
        const blob = target ? await gisAttachmentApi.file(target, photo, controller.signal) : await this.assetLoader(photo, controller.signal)
        if (!current()) return
        const point = this.map.latLngToContainerPoint(latlng), size = this.map.getSize()
        const width = Math.min(240, size.x - 16)
        if (width <= 0) return
        const description = String(photo.description || '').trim(), height = width * 10 / 16 + 42 + (description ? 41 : 0)
        this.hoverPhoto = { url: URL.createObjectURL(blob), name: photo.name || '圖徵照片', label: this.featureTitle(asset, feature), description,
          count: photos.length, width, left: Math.max(8, Math.min(point.x + 14, size.x - width - 8)), top: Math.max(8, Math.min(point.y - 80, size.y - height - 8)) }
      } catch { /* Optional hover never widens public access or interrupts the read-only map. */ }
    },
    async selectFeature(asset, feature) {
      this.hideFeatureHover()
      this.preview = null; this.galleryAssets = []; this.galleryError = ''
      this.selected = { layerId: asset.id, layerName: asset.name, feature }
      const selected = this.selected
      for (const photo of this.selectedPhotos) {
        if (this.photoUrls[photo.id]) continue
        try {
          const blob = await this.assetLoader(photo, this.controller.signal)
          if (this.controller.signal.aborted) return
          this.photoUrls[photo.id] = URL.createObjectURL(blob)
        } catch { if (!this.controller.signal.aborted) this.photoErrors[photo.id] = true }
      }
      if (this.selected === selected && !this.galleryAssets.length && this.gallery.length) this.preview = this.gallery[0]
      else if (this.selected === selected && !this.galleryAssets.length) {
        await this.$nextTick?.()
        if (this.selected === selected && !this.controller.signal.aborted) this.$refs?.featureAttachments?.openFirst('any')
      }
    },
    async openProjectPhoto(photo) {
      this.hideFeatureHover()
      this.galleryError = ''; this.preview = null; this.galleryAssets = [photo]
      try {
        if (!this.photoUrls[photo.id]) {
          const blob = await this.assetLoader(photo, this.controller.signal)
          if (this.controller.signal.aborted) return
          this.photoUrls[photo.id] = URL.createObjectURL(blob)
        }
        if (this.galleryAssets[0]?.id === photo.id) this.openPhoto(photo)
      } catch { if (!this.controller.signal.aborted) this.galleryError = '照片目前無法讀取' }
    },
    openPhoto(photo) { const item = this.gallery.find(item => item.id === photo.id); if (item) this.preview = item }
  },
  beforeUnmount() {
    this.hideFeatureHover()
    this.controller?.abort(); this.observer?.disconnect(); this.map?.remove(); this.map = null
    Object.values(this.photoUrls).forEach(url => URL.revokeObjectURL(url))
  }
}
</script>

<style scoped>
.shared-gis-hover-preview { position: absolute; z-index: 600; pointer-events: none; overflow: hidden; color: #27272a; background: #fff; border: 1px solid #d4d4d8; border-radius: 6px; box-shadow: 0 8px 24px #0003; }
.shared-hover-image { position: relative; aspect-ratio: 16 / 10; }
.shared-hover-image img { display: block; width: 100%; height: 100%; object-fit: cover; }
.shared-hover-image span { position: absolute; right: 8px; bottom: 8px; padding: 2px 6px; color: #fff; background: #18181bd9; border-radius: 3px; font-size: 11px; }
.shared-hover-caption { padding: 10px 12px; }
.shared-hover-caption strong { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.shared-hover-caption p { margin: 5px 0 0; color: #52525b; font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.shared-gis .shared-attachment-trigger { width: auto; height: 28px; padding: 0 8px; font-size: 12px; grid-column: 1 / -1; justify-self: start; }
.shared-layer-attachments { grid-column: 1 / -1; min-width: 0; }
.shared-gis-project-photos{padding:20px;border-bottom:1px solid #d7e0e3}.shared-gis .shared-gis-project-photos button{width:100%;height:auto;min-height:36px;justify-content:flex-start;gap:8px;padding:8px;margin-top:8px;text-align:left;font-size:13px}.shared-gis-project-photos button span{overflow-wrap:anywhere;min-width:0}.shared-gis-project-photos button svg{flex-shrink:0}
.shared-gis{display:grid;grid-template-columns:300px minmax(0,1fr);flex:1;min-height:0;color:#24373e;background:#fff;letter-spacing:0}.shared-gis-sidebar{overflow:auto;border-right:1px solid #d7e0e3}.shared-gis-sidebar>header,.shared-gis-layers,.shared-gis-details{padding:20px;border-bottom:1px solid #d7e0e3}.shared-gis-sidebar>header>span{font-size:12px;color:#426b66}.shared-gis h1{font-size:18px;font-weight:600;line-height:1.5;margin:6px 0;overflow-wrap:anywhere}.shared-gis-sidebar>header>p{font-size:13px;line-height:1.7;color:#52646c;white-space:pre-wrap;overflow-wrap:anywhere}.shared-gis h2,.shared-gis h3{font-size:14px;font-weight:600;margin:0 0 12px;overflow-wrap:anywhere}.shared-gis h2>span,.shared-gis h3>span{font-size:12px;font-weight:400;margin-left:8px;color:#52646c}.shared-gis-layer{display:grid;grid-template-columns:minmax(0,1fr) 32px;align-items:center;gap:6px;padding:8px 0}.shared-gis-layer label{display:flex;align-items:center;gap:8px;min-width:0;font-size:13px}.shared-gis-layer label span{overflow-wrap:anywhere;min-width:0}.shared-gis-layer i{width:10px;height:10px;flex-shrink:0;border-radius:2px}.shared-gis button{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;background:#fff;color:#465d65;border:1px solid #ccd9de;border-radius:4px;flex-shrink:0}.shared-gis button:hover{background:#edf4f3}.shared-gis button:disabled{opacity:.4;cursor:default}.shared-gis button:focus-visible{outline:2px solid #16847c;outline-offset:2px}.shared-gis-layer small{grid-column:1/-1;font-size:12px;color:#52646c}.shared-gis-layer .shared-gis-error{color:#a33832}.shared-gis-canvas{position:relative;min-height:300px;min-width:0}.shared-gis-map{width:100%;height:100%;z-index:0}.shared-gis .shared-gis-fit{position:absolute;right:12px;top:12px;z-index:500;width:36px;height:36px;box-shadow:0 1px 5px #0002}.shared-gis-details>header{display:flex;align-items:start;justify-content:space-between;gap:10px}.shared-gis-details h2{margin-bottom:6px}.shared-gis-type{font-size:12px;color:#52646c}.shared-gis-details dl{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.5fr);gap:8px;font-size:13px;margin:16px 0}.shared-gis-details dt{color:#52646c}.shared-gis-details dd{margin:0;white-space:pre-wrap}.shared-gis-details :is(dt,dd){overflow-wrap:anywhere;min-width:0}.shared-gis-photos{display:grid;gap:14px}.shared-gis-photos button{display:block;width:100%;height:auto;padding:0;text-align:left;border:0;background:transparent}.shared-gis-photos img,.shared-gis-photo-state{width:100%;aspect-ratio:4/3;object-fit:contain;background:#f1f4f5;border:1px solid #d7e0e3;border-radius:4px}.shared-gis-photo-state{display:flex;align-items:center;justify-content:center;font-size:12px}.shared-gis-photos strong{display:block;margin-top:8px;font-size:13px;font-weight:500;overflow-wrap:anywhere}.shared-gis-photos p{font-size:13px;line-height:1.7;white-space:pre-wrap;margin-top:4px;overflow-wrap:anywhere}.shared-gis-note,.shared-gis-empty{font-size:12px;line-height:1.7;color:#52646c}.shared-gis-note{padding:16px 20px;overflow-wrap:anywhere}@media(max-width:700px){.shared-gis{display:flex;flex-direction:column-reverse;overflow:auto}.shared-gis-canvas{height:55dvh;min-height:300px;flex-shrink:0}.shared-gis-sidebar{overflow:visible;border-right:0}.shared-gis-sidebar>header,.shared-gis-layers,.shared-gis-details{padding:16px}}
</style>
