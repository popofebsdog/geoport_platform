<template>
  <div class="wm-layers">
    <p v-if="error" role="alert" class="wm-error">{{ error }}</p><p v-if="notice" role="status" class="wm-notice">{{ notice }}</p>
    <div class="wm-actions">
      <button v-if="canEdit" type="button" :disabled="busy" @click="beginImport"><Plus :size="16" />匯入圖資</button>
      <button type="button" title="重新載入圖資" aria-label="重新載入圖資" :disabled="busy" @click="refresh"><RefreshCw :size="16" /></button>
      <span class="wm-muted">{{ layers.length }} 筆</span>
    </div>
    <p v-if="loading" role="status">載入圖資中…</p>
    <p v-else-if="!layers.length" class="wm-muted">尚無常駐圖資</p>
    <section v-for="layer in layers" :key="layer.id" class="wm-section">
      <div class="wm-section-heading"><h3>{{ layer.name }}</h3><span class="wm-muted">{{ stateLabel(layer) }}</span></div>
      <p class="wm-layer-meta">{{ purposeLabel(layer.purpose) }} · {{ layer.kind === 'raster' ? '網格' : '向量' }} · {{ layer.publishedVersion ? `v${layer.publishedVersion}` : '未發佈' }} · {{ layer.active ? '使用中' : '未使用' }}</p>
      <div class="wm-actions">
        <button type="button" :disabled="busy || (!canEdit && !layer.active && layer.status !== 'legacy' && !layer.publishedVersion)" @click="previewLayer(layer)"><Eye :size="16" />預覽</button>
        <button v-if="layer.status !== 'legacy'" type="button" :disabled="busy" @click="viewHistory(layer)"><History :size="16" />版本</button>
        <button v-if="layer.publishedVersion || layer.status === 'legacy'" type="button" :disabled="busy" :aria-label="`下載原檔：${layer.name}`" title="下載原檔" @click="download(layer)"><Download :size="16" /></button>
        <button v-if="canEdit && layer.status === 'legacy'" type="button" :disabled="busy" @click="cloneLegacy(layer)"><CopyPlus :size="16" />以此建立新版</button>
        <button v-if="canEdit && layer.status !== 'legacy'" type="button" :disabled="busy" @click="editLayer(layer)"><Pencil :size="16" />編輯</button>
      </div>
    </section>
    <form v-if="upload && canEdit" ref="uploadForm" class="wm-section" @submit.prevent="uploadFiles">
      <fieldset :disabled="busy">
        <h3>{{ upload.layer ? '上傳圖資新版' : '匯入草稿' }}</h3>
        <div class="wm-grid">
          <label v-if="!upload.layer">圖資名稱<input v-model.trim="upload.name" required maxlength="200" autocomplete="off" /></label>
          <label v-if="!upload.layer">用途<select v-model="upload.purpose"><option v-for="purpose in purposes" :key="purpose.key" :value="purpose.key">{{ purpose.label }}</option></select></label>
          <label class="wm-full">圖資檔案（KML / TIFF / SHP / GeoJSON / ZIP）<input ref="fileInput" type="file" multiple required accept=".kml,.tif,.tiff,.shp,.shx,.dbf,.prj,.cpg,.geojson,.json,.zip" @change="upload.files = Array.from($event.target.files)" /></label>
        </div>
        <ul v-if="upload.files.length" class="wm-file-list"><li v-for="file in upload.files" :key="file.name">{{ file.name }}</li></ul>
        <div class="wm-actions"><button type="submit" :disabled="!upload.files.length || (!upload.layer && !upload.name)"><Upload :size="16" />上傳草稿</button><button type="button" @click="cancelEditor">取消</button></div>
      </fieldset>
    </form>
    <form v-if="editor && canEdit" ref="editorForm" class="wm-section" @submit.prevent="saveStyle">
      <fieldset :disabled="busy">
        <h3>圖資草稿 · 修訂 {{ editor.revision }}</h3>
        <div class="wm-grid">
          <label class="wm-full">圖資名稱<input v-model.trim="editor.name" required maxlength="200" autocomplete="off" /></label>
          <label>顏色<input v-model="editor.color" type="color" /></label>
          <label>不透明度 {{ Math.round(editor.opacity * 100) }}%<input v-model.number="editor.opacity" type="range" min="0" max="1" step="0.05" /></label>
          <label>顯示順序<input v-model.number="editor.order" type="number" min="-10000" max="10000" step="1" /></label>
          <label class="wm-check"><input v-model="editor.defaultVisible" type="checkbox" />預設顯示</label>
        </div>
        <div class="wm-actions"><button type="submit" :disabled="!styleValid || !styleDirty"><Save :size="16" />儲存樣式草稿</button><button type="button" @click="beginVersion"><Upload :size="16" />上傳新版</button><button type="button" @click="cancelEditor">取消</button></div>
        <label v-if="canPublish" class="wm-reason">圖資變更原因<input v-model="reason" type="text" autocomplete="off" maxlength="1000" /></label>
        <div class="wm-actions">
          <button v-if="canPublish" type="button" class="wm-primary" :disabled="styleDirty || !reason.trim()" @click="publishLayer"><Check :size="16" />{{ editor.status === 'disabled' ? '恢復並發佈' : '發佈圖資' }}</button>
          <button type="button" :disabled="styleDirty || editor.status === 'disabled'" @click="disableLayer"><CircleOff :size="16" />停用</button>
        </div>
      </fieldset>
    </form>
    <section v-if="historyLayer" ref="historySection" class="wm-section">
      <div class="wm-section-heading"><h3>{{ historyLayer.name }} · 版本紀錄</h3><button type="button" title="關閉版本紀錄" aria-label="關閉版本紀錄" @click="historyLayer = null"><X :size="16" /></button></div>
      <p v-if="!versions.length" class="wm-muted">尚無已發佈版本</p>
      <label v-if="canPublish">回復原因<input v-model="reason" type="text" autocomplete="off" maxlength="1000" /></label>
      <ol class="wm-version-list"><li v-for="version in versions" :key="version.version"><div class="wm-grow"><strong>v{{ version.version }}</strong> · {{ version.action }}<p>{{ version.reason }}</p><small>{{ version.createdAt }} · {{ version.actorId }}</small></div><button v-if="canPublish" type="button" :disabled="busy || styleDirty || !reason.trim()" @click="rollbackLayer(version.version)"><RotateCcw :size="16" />回復</button></li></ol>
    </section>
    <section v-if="preview" ref="previewSection" class="wm-section">
      <div class="wm-section-heading"><h3>{{ preview.name }} · {{ preview.draft ? '草稿預覽' : '已發佈預覽' }}</h3><button type="button" title="關閉預覽" aria-label="關閉預覽" @click="closePreview"><X :size="16" /></button></div>
      <div ref="previewMap" class="wm-map" aria-label="圖資地圖預覽" />
    </section>
    <p v-if="busy" role="status">處理圖資中…</p>
  </div>
</template>

<script>
import { markRaw } from 'vue'
import L from 'leaflet'
import { Plus, RefreshCw, Eye, History, Download, CopyPlus, Pencil, Upload, Save, Check, CircleOff, X, RotateCcw } from '@lucide/vue'
import { warningManagementApi as api, managementError } from '@/services/warningManagementApi.js'

const style = layer => ({ name: layer.name, color: layer.color || '#168c81', opacity: layer.opacity ?? 1, order: layer.order ?? 0, defaultVisible: layer.defaultVisible !== false })
export default {
  name: 'WarningLayersTab', components: { Plus, RefreshCw, Eye, History, Download, CopyPlus, Pencil, Upload, Save, Check, CircleOff, X, RotateCcw },
  props: { regionId: { type: String, required: true }, canEdit: Boolean, canPublish: Boolean }, emits: ['changed'],
  data: () => ({ layers: [], targetId: '', loading: false, busy: false, error: '', notice: '', upload: null, editor: null, editorBaseline: '', reason: '',
    historyLayer: null, versions: [], preview: null, map: null, tileURLs: new Set(), listController: null, actionController: null, previewController: null, epoch: 0,
    purposes: [{ key: 'road', label: '道路線形' }, { key: 'insar', label: 'InSAR 監測' }, { key: 'shapefile', label: '向量圖資' }, { key: 'hotspot', label: '災點熱區' }] }),
  computed: {
    styleDirty() { return !!this.editor && JSON.stringify(style(this.editor)) !== this.editorBaseline },
    styleValid() { return !!this.editor?.name && /^#[0-9a-f]{6}$/i.test(this.editor.color) && Number.isFinite(this.editor.opacity) && this.editor.opacity >= 0 && this.editor.opacity <= 1 && Number.isInteger(this.editor.order) && Math.abs(this.editor.order) <= 10000 }
  },
  watch: { regionId() { this.resetTarget(); this.loadLayers() } },
  mounted() { this.loadLayers() },
  beforeUnmount() { this.resetTarget() },
  methods: {
    purposeLabel(key) { return this.purposes.find(item => item.key === key)?.label || key },
    stateLabel(layer) { return ({ legacy: '舊版唯讀', draft: '草稿', published: '已發佈', disabled: '已停用' })[layer.status] || layer.status },
    hasPending() { return this.busy || this.styleDirty || !!this.upload || !!this.reason },
    discard() { this.editor = null; this.editorBaseline = ''; this.upload = null; this.reason = '' },
    guard() { if (this.busy) return false; if (this.hasPending() && !globalThis.confirm('尚有未儲存的圖資變更，確定捨棄？')) return false; this.discard(); return true },
    cancelEditor() { this.guard() },
    cancelRequests() { this.epoch++; this.listController?.abort(); this.actionController?.abort(); this.closePreview(); this.busy = false; this.loading = false },
    resetTarget() { this.cancelRequests(); this.discard(); this.layers = []; this.historyLayer = null; this.versions = [] },
    async refresh() { if (this.guard()) await this.loadLayers() },
    async loadLayers() {
      this.listController?.abort(); this.listController = new AbortController()
      const signal = this.listController.signal, id = this.regionId
      this.targetId = id; this.loading = true; this.error = ''
      try { const data = await api.layers(id, signal); if (!signal.aborted && id === this.regionId) this.layers = data.layers || [] }
      catch (error) { if (!signal.aborted && id === this.regionId) this.error = managementError(error) }
      finally { if (!signal.aborted && id === this.regionId) this.loading = false }
    },
    async run(action) {
      if (this.busy || this.targetId !== this.regionId) return
      this.actionController?.abort(); this.actionController = new AbortController()
      const signal = this.actionController.signal, epoch = this.epoch
      this.busy = true; this.error = ''; this.notice = ''
      try { const result = await action(signal); if (!signal.aborted && epoch === this.epoch) return result }
      catch (error) { if (!signal.aborted && epoch === this.epoch) this.error = managementError(error) }
      finally { if (epoch === this.epoch) this.busy = false }
    },
    scrollTo(ref) { this.$nextTick(() => this.$refs[ref]?.scrollIntoView({ block: 'start' })) },
    beginImport() { if (this.canEdit && this.guard()) { this.upload = { layer: null, name: '', purpose: 'shapefile', files: [] }; this.scrollTo('uploadForm') } },
    async cloneLegacy(layer) {
      if (!this.canEdit || layer.status && layer.status !== 'legacy' || !this.guard()) return
      const result = await this.run(signal => api.importLayer(this.targetId, [], { legacyLayerId: layer.legacyId, name: layer.name, purpose: layer.purpose }, signal))
      if (result) { this.notice = '已建立新版草稿，原圖資未變更。'; await this.loadLayers(); this.$emit('changed') }
    },
    async editLayer(layer) {
      if (!this.canEdit || layer.status === 'legacy' || !this.guard()) return
      const result = await this.run(signal => api.layer(this.targetId, layer.id, signal))
      if (result) { this.editor = { ...result.layer, ...style(result.draft || result.layer) }; this.editorBaseline = JSON.stringify(style(this.editor)); this.scrollTo('editorForm') }
    },
    async saveStyle() {
      if (!this.canEdit || !this.styleValid || !this.styleDirty) return
      const result = await this.run(signal => api.updateLayer(this.targetId, this.editor.id, this.editor.revision, style(this.editor), signal))
      if (result) { this.editor.revision = result.revision; this.editor.status = result.status; this.editorBaseline = JSON.stringify(style(this.editor)); this.notice = '樣式草稿已儲存。'; await this.loadLayers(); this.$emit('changed') }
    },
    beginVersion() {
      if (!this.canEdit || !this.editor || this.busy) return
      if (this.styleDirty) { this.error = '請先儲存或取消樣式草稿。'; return }
      this.upload = { layer: { ...this.editor }, files: [] }
      this.scrollTo('uploadForm')
    },
    async uploadFiles() {
      if (!this.canEdit || !this.upload?.files.length || !this.upload.layer && !this.upload.name) return
      const form = this.upload
      const result = await this.run(signal => form.layer
        ? api.uploadLayerVersion(this.targetId, form.layer.id, form.layer.revision, form.files, signal)
        : api.importLayer(this.targetId, form.files, { name: form.name, purpose: form.purpose }, signal))
      if (result) { this.discard(); this.notice = '圖資草稿已上傳，尚未發佈。'; await this.loadLayers(); this.$emit('changed') }
    },
    async publishLayer() {
      if (!this.canPublish || !this.canEdit || !this.editor || this.styleDirty || !this.reason.trim()) return
      if (!globalThis.confirm('確定發佈此圖資草稿？')) return
      const result = await this.run(signal => api.publishLayer(this.targetId, this.editor.id, this.editor.revision, this.reason.trim(), signal))
      if (result) { this.discard(); this.notice = '圖資已發佈。'; await this.loadLayers(); this.$emit('changed') }
    },
    async disableLayer() {
      if (!this.canEdit || !this.editor || this.styleDirty || this.editor.status === 'legacy') return
      if (!globalThis.confirm('確定停用此圖資？原檔與歷史版本會保留。')) return
      const result = await this.run(signal => api.disableLayer(this.targetId, this.editor.id, this.editor.revision, signal))
      if (result) { this.discard(); this.notice = '圖資已停用。'; await this.loadLayers(); this.$emit('changed') }
    },
    async viewHistory(layer) {
      if (!this.guard()) return
      const result = await this.run(signal => api.layerVersions(this.targetId, layer.id, signal))
      if (result) { this.historyLayer = layer; this.versions = result.versions || []; this.scrollTo('historySection') }
    },
    async rollbackLayer(version) {
      if (!this.canPublish || !this.canEdit || !this.historyLayer || this.styleDirty || !this.reason.trim()) return
      if (!globalThis.confirm(`確定以 v${version} 建立新的圖資發佈版本？`)) return
      const result = await this.run(signal => api.rollbackLayer(this.targetId, this.historyLayer.id, this.historyLayer.revision, version, this.reason.trim(), signal))
      if (result) { this.reason = ''; this.historyLayer = null; this.notice = '已建立圖資回復版本。'; await this.loadLayers(); this.$emit('changed') }
    },
    closePreview() {
      this.previewController?.abort(); this.map?.stop?.(); this.map?.remove(); this.map = null; this.preview = null
      for (const url of this.tileURLs) URL.revokeObjectURL(url)
      this.tileURLs.clear()
    },
    async previewLayer(layer) {
      this.closePreview(); this.previewController = new AbortController()
      const signal = this.previewController.signal, id = this.targetId, draft = this.canEdit && layer.status !== 'legacy'
      try {
        const data = await api.layerData(id, layer.id, draft, signal)
        if (signal.aborted || id !== this.regionId) return
        this.preview = { name: layer.name, draft }; await this.$nextTick()
        if (signal.aborted || !this.$refs.previewMap) return
        this.$refs.previewSection?.scrollIntoView({ block: 'start' })
        this.map = markRaw(L.map(this.$refs.previewMap, { attributionControl: false, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false }).setView([23.7, 121], 7))
        if (data.kind === 'vector') {
          const vector = L.geoJSON(data.geojson, { style: { color: layer.color || '#168c81', opacity: layer.opacity ?? 1 }, pointToLayer: (_feature, latlng) => L.circleMarker(latlng, { radius: 6, color: layer.color || '#168c81' }) }).addTo(this.map)
          if (vector.getBounds().isValid()) this.map.fitBounds(vector.getBounds(), { padding: [24, 24], maxZoom: 17, animate: false })
          else this.notice = '圖資沒有可預覽的幾何資料。'
        } else if (data.kind === 'raster') {
          const [west, south, east, north] = data.bounds
          const bounds = L.latLngBounds([south, west], [north, east])
          const tiles = L.gridLayer({ bounds, opacity: layer.opacity ?? 1 })
          tiles.createTile = (coords, done) => {
            const tile = document.createElement('img'); tile.alt = ''; tile.width = 256; tile.height = 256
            api.layerTile(id, layer.id, coords, draft, signal).then(blob => {
              if (signal.aborted) return
              const url = URL.createObjectURL(blob); this.tileURLs.add(url)
              const release = () => { URL.revokeObjectURL(url); this.tileURLs.delete(url) }
              tile.onload = () => { release(); if (!signal.aborted) done(null, tile) }
              tile.onerror = () => { release(); if (!signal.aborted) done(new Error('Tile failed'), tile) }; tile.src = url
            }).catch(error => { if (!signal.aborted) { this.error = managementError(error); done(error, tile) } })
            return tile
          }
          tiles.addTo(this.map); this.map.fitBounds(bounds, { animate: false })
        }
      } catch (error) { if (!signal.aborted && id === this.regionId) this.error = managementError(error) }
    },
    async download(layer) {
      const result = await this.run(signal => api.downloadLayer(this.targetId, layer.id, signal))
      if (!result) return
      const url = URL.createObjectURL(result.blob), anchor = document.createElement('a')
      anchor.href = url; anchor.download = result.filename; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
  }
}
</script>
<style>
@import 'leaflet/dist/leaflet.css';
.wm-map{height:320px;width:100%;background:#e6e8e9;isolation:isolate}.wm-layer-meta{margin:0;font-size:12px;color:var(--wm-muted);overflow-wrap:anywhere}.wm-file-list{padding-left:16px;font-size:12px;overflow-wrap:anywhere}.wm-reason{margin-top:12px}.wm-layers .wm-section>form,.wm-layers .wm-section>h3{margin-top:12px}.wm-layers .leaflet-control a{color:#20252b}
</style>
