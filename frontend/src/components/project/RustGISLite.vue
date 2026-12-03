<template>
  <section class="gis-lite" :class="{ 'gis-dark': isDarkMode }" aria-label="專案 WebGIS">
    <div v-if="engine?.available === false" class="gis-warning" role="status">RustGIS 引擎暫時無法使用</div>
    <div v-if="error" class="gis-error" role="alert">{{ error }}</div>
    <div v-if="exportWarning" class="gis-warning" role="status">{{ exportWarning }}</div>
    <div v-if="busy" class="gis-progress" role="status">{{ busyText }}</div>
    <div class="gis-workspace">
      <aside class="gis-sidebar" aria-label="圖層與圖徵">
        <section class="sidebar-section">
          <div class="section-heading">
            <h3>圖層</h3>
            <div ref="addLayerMenuRoot" class="layer-menu add-menu">
              <button ref="addLayerButton" class="tool" :disabled="!canMutate" title="新增圖層" aria-label="新增圖層" :aria-expanded="openMenu === 'add'" aria-controls="gis-add-layer-menu" @click="toggleMenu('add')"><Plus :size="17" /></button>
              <div v-if="openMenu === 'add'" id="gis-add-layer-menu" ref="addLayerMenu" class="gis-menu" role="group" aria-label="新增圖層選項">
                <button :disabled="!canMutate" @click="createBlankLayer">空白圖層</button>
                <button :disabled="!canMutate || engine?.available === false" aria-label="從檔案建立" aria-describedby="gis-import-formats" @click="createFromFile">
                  <span>從檔案建立</span>
                  <small id="gis-import-formats">KML、TIFF、GeoJSON<br />SHP（ZIP 或成套檔案）</small>
                </button>
              </div>
            </div>
            <input ref="importInput" class="sr-only" :disabled="!canMutate" type="file" multiple accept=".kml,.geojson,.json,.zip,.shp,.dbf,.shx,.prj,.cpg,.tif,.tiff" aria-label="選擇圖資檔案" @change="importFiles" />
          </div>
          <ul class="layer-list">
            <li v-for="layer in layers" :key="layer.id" :class="{ selected: selectedId === layer.id }">
              <input type="checkbox" :checked="layer.visible" :disabled="!canWork && !layer.loading" :aria-label="`顯示 ${layer.name}`" @change="toggleLayer(layer, $event.target.checked)" />
              <button class="layer-name" :disabled="!canWork" :title="layer.name" @click="selectLayer(layer)">
                <Layers :size="15" :style="{ color: layer.color }" /><span>{{ layer.name }}</span><span v-if="layer.dirty" aria-label="未儲存">*</span>
              </button>
            </li>
          </ul>
          <p v-if="!layers.length && !busy" class="empty-state">尚無圖層</p>
        </section>

        <section v-if="selectedLayer" class="sidebar-section">
          <label class="field-label" for="gis-layer-name">圖層名稱</label>
          <input id="gis-layer-name" :value="selectedLayer.name" :disabled="!editable" maxlength="200" @input="renameLayer($event.target.value)" @change="commitHistory(selectedLayer)" />
          <div v-if="selectedLayer.kind === 'vector'" class="layer-color-row">
            <label class="field-label" for="gis-layer-color">圖層顏色</label>
            <input id="gis-layer-color" type="color" :value="selectedLayer.color || '#0d9488'" :disabled="!editable" @input="setLayerColor($event.target.value)" @change="commitHistory(selectedLayer)" />
          </div>
          <div class="save-row">
            <span role="status" :class="{ 'text-error': selectedLayer.conflict || selectedLayer.status === 'error' }">{{ layerStatus(selectedLayer) }}</span>
            <button class="tool" :disabled="!canMutate || photoBusy || !selectedLayer.dirty || selectedLayer.conflict || !selectedLayer.name.trim()" title="儲存選定圖層" aria-label="儲存選定圖層" @click="confirmChanges"><Save :size="18" /></button>
            <button class="tool" :disabled="!canWork" title="縮放至圖層" aria-label="縮放至圖層" @click="fitLayer"><LocateFixed :size="18" /></button>
            <button class="tool danger" :disabled="!canMutate || selectedLayer.conflict" title="刪除圖層" aria-label="刪除圖層" @click="deleteLayer"><Trash2 :size="17" /></button>
          </div>
          <div v-if="canExport" ref="exportMenuRoot" class="layer-menu export-menu">
            <button ref="exportButton" class="export-trigger" :disabled="!canWork || selectedLayer.dirty || selectedLayer.conflict" :aria-expanded="openMenu === 'export'" aria-controls="gis-export-menu" @click="toggleMenu('export')"><Download :size="16" />匯出圖層</button>
            <div v-if="openMenu === 'export'" id="gis-export-menu" ref="exportMenu" class="gis-menu" role="group" aria-label="匯出圖層格式">
              <button v-for="option in exportOptions" :key="option.format" :disabled="!canWork || selectedLayer.dirty || selectedLayer.conflict" @click="exportSelected(option.format)">{{ option.label }}</button>
            </div>
          </div>
          <template v-if="selectedLayer.geojson">
            <label class="field-label" for="gis-feature">圖徵 ({{ selectedLayer.geojson.features.length }})</label>
            <select id="gis-feature" :value="selectedFeatureId" :disabled="!canWork" @change="selectFeature($event.target.value)">
              <option value="">未選取</option>
              <option v-for="(feature, index) in selectedLayer.geojson.features" :key="editorId(feature)" :value="editorId(feature)">{{ featureOptionLabel(feature, index) }}</option>
            </select>
          </template>
        </section>

        <section v-if="selectedLayer" class="sidebar-section">
          <h3>圖層照片與圖表</h3>
          <GISAttachmentPanel :key="`layer:${selectedLayer.id}`" ref="layerAttachments" :project-id="activeProjectId" :layer-id="selectedLayer.id"
            :read-only="!canEdit || !canWork || selectedLayer.dirty || selectedLayer.conflict" :is-dark-mode="isDarkMode"
            @dirty="attachmentPending.layer = $event" @busy="attachmentBusy.layer = $event" />
        </section>

        <section v-if="selectedFeature" class="sidebar-section feature-details">
          <div class="section-heading"><h3>圖徵</h3><span>{{ selectedFeature.geometry?.type || '無幾何' }}</span></div>
          <label class="field-label" for="gis-label">標籤文字</label>
          <input id="gis-label" :value="selectedFeature.properties.__geoport_label || ''" :disabled="!editable" maxlength="1000" @input="setLabel($event.target.value)" @change="commitHistory(selectedLayer)" />
          <div class="feature-save-row">
            <span role="status">{{ layerStatus(selectedLayer) }}</span>
            <button class="feature-save" :disabled="!editable || photoBusy || !selectedLayer.dirty || selectedLayer.conflict || !selectedLayer.name.trim()" aria-label="儲存圖徵" @click="confirmChanges"><Save :size="16" />儲存圖徵</button>
            <button class="tool danger" :disabled="!editable || photoBusy" title="刪除此圖徵" aria-label="刪除此圖徵" @click="removeFeature"><Trash2 :size="17" /></button>
          </div>
          <dl class="properties">
            <template v-for="(value, key) in selectedFeature.properties" :key="key"><dt>{{ key }}</dt><dd>{{ propertyText(value) }}</dd></template>
          </dl>
          <div class="section-heading"><h3>照片</h3>
            <button class="tool" :disabled="!canMutate || photoBusy || selectedLayer.dirty || selectedLayer.conflict" title="附加照片（需先儲存圖徵）" aria-label="附加照片（需先儲存圖徵）" @click="$refs.photoInput.click()"><Plus :size="17" /></button>
            <button class="tool" :disabled="!canWork || photoBusy" title="重新載入照片" aria-label="重新載入照片" @click="loadPhotos"><RefreshCw :size="16" /></button>
            <input ref="photoInput" class="sr-only" :disabled="!canMutate" type="file" accept="image/jpeg,image/png,image/webp,image/gif" aria-label="選擇照片" @change="attachPhoto" />
          </div>
          <p v-if="photoError" class="text-error" role="alert">{{ photoError }}</p>
          <p v-if="photoBusy" role="status">照片處理中</p>
          <p v-else-if="!photos.length" class="empty-state">{{ selectedLayer.dirty ? '儲存後可附加照片' : '尚無照片' }}</p>
          <ul class="photo-list">
            <li v-for="photo in photos" :key="photo.upload_id">
              <button v-if="photoUrl(photo.storage_path)" class="photo-thumbnail" :disabled="!canWork" :aria-label="`預覽照片 ${photo.upload_name || '圖徵照片'}`" @click="openPhotoPreview(photo)"><img :src="photoUrl(photo.storage_path)" crossorigin="use-credentials" :alt="photo.upload_name || '圖徵照片'" loading="lazy" /></button>
              <div class="photo-info"><span>{{ photo.upload_name }}</span><div class="photo-actions">
                <button class="tool" :disabled="!canMutate || photoBusy || selectedLayer.dirty || selectedLayer.conflict" title="編輯照片敘述" :aria-label="`編輯照片敘述 ${photo.upload_name}`" @click="editPhotoDescription(photo)"><Pencil :size="16" /></button>
                <button class="tool danger" :disabled="!canMutate || photoBusy || selectedLayer.dirty || selectedLayer.conflict" title="刪除照片" :aria-label="`刪除照片 ${photo.upload_name}`" @click="deletePhoto(photo)"><Trash2 :size="16" /></button>
              </div></div>
              <p v-if="photo.upload_description" class="photo-description">{{ photo.upload_description }}</p>
            </li>
          </ul>
          <h3 class="feature-attachments-title">圖徵照片與圖表</h3>
          <p v-if="selectedLayer.dirty" class="empty-state">確認變更後可附加照片與圖表</p>
          <GISAttachmentPanel v-else :key="`feature:${selectedLayer.id}:${selectedFeatureId}`" ref="featureAttachments" :project-id="activeProjectId" :layer-id="selectedLayer.id" :feature-id="selectedFeatureId"
            :read-only="!canEdit || !canWork || selectedLayer.dirty || selectedLayer.conflict" :is-dark-mode="isDarkMode"
            @dirty="attachmentPending.feature = $event" @busy="attachmentBusy.feature = $event" />
        </section>
      </aside>

      <div class="map-area">
        <div class="map-toolbar" role="toolbar" aria-label="地圖工具">
          <button v-if="allowLegacyMap" class="tool labeled" aria-label="返回原地圖" @click="requestClose"><ArrowLeft :size="18" /><span>返回</span></button>
          <button v-for="item in drawingTools" :key="item.mode" class="tool labeled" :class="{ chosen: tool === item.mode }" :disabled="item.mode === 'select' || item.mode.startsWith('measure') ? !canWork : !editable" :aria-pressed="tool === item.mode" :title="item.label" :aria-label="item.label" @click="setTool(item.mode)"><component :is="item.icon" :size="18" /><span>{{ item.short || item.label }}</span></button>
          <button class="tool labeled" :disabled="!editable" aria-label="輸入座標" @click="openCoordinates"><Crosshair :size="18" /><span>座標</span></button>
          <button class="tool labeled" :disabled="!editable || !selectedFeature?.geometry" :class="{ chosen: tool === 'edit' }" :aria-pressed="tool === 'edit'" title="編輯選定圖徵" aria-label="編輯選定圖徵" @click="setTool('edit')"><Pencil :size="18" /><span>編輯</span></button>
          <button class="tool labeled danger" :disabled="!editable || !selectedFeature" title="移除選定圖徵" aria-label="移除選定圖徵" @click="removeFeature"><Trash2 :size="18" /><span>刪除</span></button>
          <button class="tool labeled" :disabled="!canUndo" title="復原" aria-label="復原" @click="undo"><Undo2 :size="18" /><span>復原</span></button>
          <button class="tool labeled" :disabled="!canRedo" title="重做" aria-label="重做" @click="redo"><Redo2 :size="18" /><span>重做</span></button>
          <button class="tool labeled" :disabled="busy" :title="`${engine?.name || 'RustGIS'} ${engine?.version || ''}`" aria-label="重新載入" @click="requestReload"><RefreshCw :size="17" /><span>重載</span></button>
          <button v-if="assistantEnabled" class="tool labeled assistant-tab" :class="{ chosen: assistantOpen }" :disabled="!canWork" aria-label="AI 助理" aria-haspopup="dialog" :aria-expanded="assistantOpen" @click="assistantOpen = !assistantOpen"><Bot :size="18" /><span>AI 助理</span></button>
          <span v-if="!canEdit" class="readonly-label">唯讀</span>
          <button v-if="tool !== 'select'" class="tool labeled" title="完成編輯" aria-label="完成編輯" @click="finishTool"><Check :size="18" /><span>完成</span></button>
          <button v-if="tool !== 'select'" class="tool labeled" :disabled="!isMeasuring && (!canMutate || photoBusy)" title="取消變更" aria-label="取消目前繪圖變更" @click="isMeasuring ? clearMeasurement() : discardLayerChanges()"><X :size="18" /><span>取消</span></button>
        </div>
        <div v-if="measurement || measurementBusy" class="measurement-result" role="status">
          <Ruler :size="16" /><span v-if="measurementBusy">量測中</span><strong v-else>{{ measurementText }}</strong>
          <button class="tool" aria-label="清除量測" @click="clearMeasurement"><X :size="16" /></button>
        </div>
        <div v-if="canEdit && selectedLayer && (selectedLayer.dirty || (tool !== 'select' && !isMeasuring))" class="gis-pending-changes">
          <div role="status"><strong>待確認變更</strong><span>{{ selectedLayer.name }}</span></div>
          <div class="pending-actions">
            <button class="feature-save" :disabled="!canMutate || photoBusy || selectedLayer.conflict || !selectedLayer.name.trim()" title="確認變更並儲存圖層" aria-label="確認變更" @click="confirmChanges"><Check :size="16" />確認變更</button>
            <button class="feature-save" :disabled="!canMutate || photoBusy" title="還原此圖層未儲存的變更" aria-label="取消變更" @click="discardLayerChanges"><X :size="16" />取消變更</button>
          </div>
        </div>
        <div ref="mapElement" class="gis-map" aria-label="WebGIS 地圖" />
        <div v-if="hoverPhoto" class="gis-hover-preview" :style="{ left: `${hoverPhoto.left}px`, top: `${hoverPhoto.top}px`, width: `${hoverPhoto.width}px` }">
          <div class="hover-image"><img :src="hoverPhoto.url" :alt="hoverPhoto.name" /><span>{{ hoverPhoto.count }} 張</span></div>
          <div class="hover-caption"><strong>{{ hoverPhoto.label }}</strong><p v-if="hoverPhoto.description">{{ hoverPhoto.description }}</p></div>
        </div>
      </div>
    </div>
    <GISAssistantDialog v-if="assistantEnabled && activeProjectId" :key="activeProjectId" :open="assistantOpen" :project-id="activeProjectId" :project-name="activeProjectName"
      :selected-layer-id="selectedId" :enabled="canWork" :unsaved="hasUnsaved" :is-dark-mode="isDarkMode" @close="assistantOpen = false" />
    <GISCoordinateEntry v-if="coordinatesOpen" ref="coordinateEntry" :busy="coordinateBusy" :server-error="error" :is-dark-mode="isDarkMode" :layer-name="selectedLayer?.name || ''" @submit="addCoordinates" @close="coordinatesOpen = false" />
    <GISPhotoPreview v-if="previewPhoto" :photo="previewPhoto" :photos="previewPhotos" :feature-name="selectedFeature?.properties.__geoport_label || selectedLayer?.name || ''"
      :can-edit="canMutate && !photoBusy && !selectedLayer?.dirty && !selectedLayer?.conflict" @edit-description="editPreviewDescription" @close="previewPhoto = null" />
    <dialog v-if="photoDraft" ref="photoUploadDialog" class="gis-photo-upload" :aria-label="photoDraft.uploadId ? '編輯照片敘述' : '新增照片'" @cancel.prevent="cancelPhotoDraft()" @close="cancelPhotoDraft()">
      <form @submit.prevent="confirmPhotoUpload">
        <header><h3>{{ photoDraft.uploadId ? '編輯照片敘述' : '新增照片' }}</h3><button type="button" class="tool" :disabled="photoBusy" :aria-label="photoDraft.uploadId ? '取消照片編輯' : '取消照片上傳'" @click="cancelPhotoDraft()"><X :size="18" /></button></header>
        <img :src="photoDraft.url" :alt="photoDraft.name" />
        <p class="draft-filename">{{ photoDraft.name }}</p>
        <label class="field-label" for="gis-photo-description">照片敘述</label>
        <textarea id="gis-photo-description" v-model="photoDraft.description" maxlength="4000" rows="3" :disabled="photoBusy" />
        <p v-if="photoError" class="text-error" role="alert">{{ photoError }}</p>
        <footer><span>{{ photoDraft.description.length }} / 4000</span><button class="feature-save" type="submit" :disabled="!canMutate || photoBusy" :aria-label="photoDraft.uploadId ? '儲存照片敘述' : '上傳照片'"><Save v-if="photoDraft.uploadId" :size="16" /><Upload v-else :size="16" />{{ photoBusy ? '儲存中' : photoDraft.uploadId ? '儲存敘述' : '上傳照片' }}</button></footer>
      </form>
    </dialog>
  </section>
</template>

<script>
import { getCurrentInstance, markRaw, reactive } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import '@geoman-io/leaflet-geoman-free'
import '@geoman-io/leaflet-geoman-free/dist/leaflet-geoman.css'
import { Bot, ArrowLeft, Upload, Plus, Save, RefreshCw, Download, Trash2, MapPin, Waypoints, Pentagon, Type, MousePointer2, Pencil, Check, X, Layers, LocateFixed, Undo2, Redo2, Ruler, SquareDashed, Crosshair } from '@lucide/vue'
import { rustgisLiteApi as gis, prepareGeoJSON, createFeature, editorId } from '@/services/rustgisLiteApi.js'
import { gisGeometryApi } from '@/services/gisGeometryApi.js'
import { BaseMapService } from '@/services/BaseMapService.js'
import { staticUrl } from '@/utils/urls.js'
import GISPhotoPreview from './GISPhotoPreview.vue'
import GISCoordinateEntry from './GISCoordinateEntry.vue'
import GISAttachmentPanel from './GISAttachmentPanel.vue'
import GISAssistantDialog from './GISAssistantDialog.vue'

const projectId = project => String(project?.projectId ?? project?.project_id ?? project?.id ?? '')
const HISTORY_LIMIT = 30
const HISTORY_BYTES = 8 * 1024 * 1024
// Only copy the edited field; a label edit never copies its feature's geometry.
function historyValue(layer, { kind, id }) {
  if (kind === 'name') return JSON.stringify({ value: layer.name })
  if (kind === 'color') return JSON.stringify({ value: layer.color })
  const feature = layer.geojson.features.find(item => editorId(item) === id)
  const value = kind === 'feature' ? feature : kind === 'geometry' ? feature?.geometry : feature?.properties.__geoport_label
  return JSON.stringify({ value })
}
const drawingTools = [
  { mode: 'select', icon: MousePointer2, label: '選取' },
  { mode: 'Marker', icon: MapPin, label: '繪製點', short: '畫點' },
  { mode: 'Line', icon: Waypoints, label: '繪製折線', short: '畫線' },
  { mode: 'Polygon', icon: Pentagon, label: '繪製多邊形', short: '畫面' },
  { mode: 'annotation', icon: Type, label: '新增註記', short: '註記' },
  { mode: 'measureDistance', icon: Ruler, label: '量測距離', short: '距離' },
  { mode: 'measureArea', icon: SquareDashed, label: '量測面積', short: '面積' }
]
export default {
  name: 'RustGISLite',
  components: { Bot, ArrowLeft, Upload, Plus, Save, RefreshCw, Download, Trash2, Pencil, Check, X, Layers, LocateFixed, Undo2, Redo2, Ruler, Crosshair, GISPhotoPreview, GISCoordinateEntry, GISAttachmentPanel, GISAssistantDialog },
  inject: { canEdit: { default: true } },
  props: { project: { type: Object, required: true }, isDarkMode: { type: Boolean, default: false }, allowLegacyMap: { type: Boolean, default: false } },
  emits: ['close'],
  expose: ['requestClose', 'confirmDiscard'],
  setup() {
    const instance = getCurrentInstance()
    onBeforeRouteLeave(() => instance.proxy.confirmDiscard())
  },
  data() {
    return {
      active: false, epoch: 0, controller: null, activeProjectId: '', activeProjectName: '',
      assistantOpen: false,
      map: null, rasterService: null, displays: markRaw(new Map()), observer: null,
      layerLoads: markRaw(new Map()), loadingId: '',
      layers: [], engine: null, selectedId: '', selectedFeatureId: '',
      busy: false, busyText: '', error: '', tool: 'select', drawingTools: markRaw(drawingTools),
      coordinatesOpen: false, coordinateBusy: false, measurement: null, measurementBusy: false, measurementSequence: 0, measurementController: null,
      attachmentPending: { layer: false, feature: false }, attachmentBusy: { layer: false, feature: false },
      photos: [], photoBusy: false, photoError: '', photoEpoch: 0, previewPhoto: null, photoDraft: null,
      hoverPhoto: null, hoverTimer: null, hoverEpoch: 0, exportFormat: 'geojson', exportWarning: '', openMenu: ''
    }
  },
  computed: {
    assistantEnabled() { return import.meta.env.VITE_GIS_AI_ENABLED === 'true' },
    selectedLayer() { return this.layers.find(layer => layer.id === this.selectedId) },
    selectedFeature() { return this.selectedLayer?.geojson?.features.find(feature => editorId(feature) === this.selectedFeatureId) },
    previewPhotos() { return this.photos.filter(photo => this.photoUrl(photo.storage_path)).map(photo => ({ id: photo.upload_id, url: this.photoUrl(photo.storage_path), name: photo.upload_name || '圖徵照片', description: photo.upload_description || '' })) },
    canWork() { return this.active && !this.busy && !this.controller?.signal.aborted && this.activeProjectId === projectId(this.project) },
    canMutate() { return this.canWork && this.canEdit && !this.attachmentBusy.layer && !this.attachmentBusy.feature },
    canExport() { return Boolean(this.selectedLayer && (this.selectedLayer.kind === 'raster' || this.selectedLayer.geojson?.features.length)) },
    exportOptions() { return this.selectedLayer?.kind === 'raster' ? [{ format: 'original', label: '原始 GeoTIFF' }] : [
      { format: 'geojson', label: 'GeoJSON' }, { format: 'kml', label: 'KML' }, { format: 'shp', label: 'SHP (ZIP)' }
    ] },
    editable() { return this.canMutate && this.selectedLayer?.kind === 'vector' && Boolean(this.selectedLayer.geojson) && this.selectedLayer.visible !== false && !this.selectedLayer.conflict },
    canUndo() { return this.editable && Boolean(this.selectedLayer.history?.pending || this.selectedLayer.history?.past.length) },
    canRedo() { return this.editable && !this.selectedLayer.history?.pending && Boolean(this.selectedLayer.history?.future.length) },
    isMeasuring() { return this.tool.startsWith('measure') },
    measurementText() {
      const format = value => Number(value).toLocaleString('zh-TW', { maximumFractionDigits: 2 })
      return this.measurement?.kind === 'area' ? `${format(this.measurement.squareMetres)} m² · 周長 ${format(this.measurement.perimeterMetres)} m` : `${format(this.measurement?.metres)} m`
    },
    hasUnsaved() { return this.layers.some(layer => layer.dirty) || (this.tool !== 'select' && !this.isMeasuring) },
    hasPending() { return this.hasUnsaved || this.busy || this.photoBusy || Boolean(this.photoDraft) || this.coordinatesOpen || Object.values(this.attachmentPending).some(Boolean) || Object.values(this.attachmentBusy).some(Boolean) }
  },
  watch: {
    canEdit(value) { if (!value) { this.stopTool(); this.closeMenus() } },
    canWork(value) { if (!value) { this.closeMenus(); this.hideFeatureHover() } },
    canExport(value) { if (!value) this.closeMenus() },
    'project.projectId': function () { this.projectChanged() },
    'project.project_id': function () { this.projectChanged() },
    'project.id': function () { this.projectChanged() }
  },
  mounted() {
    this.active = true
    this.map = markRaw(L.map(this.$refs.mapElement, { zoomControl: true, preferCanvas: true }).setView([23.7, 121], 7))
    L.tileLayer('https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}', { attribution: '&copy; NLSC', maxZoom: 20, pmIgnore: true }).addTo(this.map)
    this.rasterService = markRaw(new BaseMapService(this.map))
    this.map.on('pm:create', this.onDraw)
    this.map.on('movestart zoomstart', this.hideFeatureHover)
    this.observer = markRaw(new ResizeObserver(() => this.map?.invalidateSize()))
    this.observer.observe(this.$refs.mapElement)
    window.addEventListener('beforeunload', this.beforeUnload)
    document.addEventListener('pointerdown', this.onMenuOutside)
    document.addEventListener('focusin', this.onMenuOutside)
    document.addEventListener('keydown', this.onMenuKeydown)
    this.loadProject()
  },
  beforeUnmount() {
    this.clearMeasurement()
    this.hideFeatureHover()
    this.cancelPhotoDraft(true)
    this.active = false
    this.epoch++
    this.photoEpoch++
    this.controller?.abort()
    this.cancelLayerLoads()
    window.removeEventListener('beforeunload', this.beforeUnload)
    document.removeEventListener('pointerdown', this.onMenuOutside)
    document.removeEventListener('focusin', this.onMenuOutside)
    document.removeEventListener('keydown', this.onMenuKeydown)
    this.closeMenus()
    this.observer?.disconnect()
    this.stopTool()
    this.map?.remove()
    this.map = null
    this.rasterService?.clearCache()
    this.displays.clear()
  },
  methods: {
    editorId,
    async toggleMenu(menu) {
      if (menu === 'add' ? !this.canMutate : !this.canWork || !this.canExport || this.selectedLayer.dirty || this.selectedLayer.conflict) return
      if (this.openMenu === menu) { this.closeMenus(true); return }
      this.openMenu = menu
      await this.$nextTick()
      if (this.active && this.openMenu === menu) this.$refs[menu === 'add' ? 'addLayerMenu' : 'exportMenu']?.querySelector('button:not(:disabled)')?.focus()
    },
    closeMenus(restoreFocus = false) {
      const menu = this.openMenu
      this.openMenu = ''
      if (restoreFocus && menu) this.$refs[menu === 'add' ? 'addLayerButton' : 'exportButton']?.focus()
    },
    onMenuOutside(event) {
      if (!this.openMenu) return
      const root = this.$refs[this.openMenu === 'add' ? 'addLayerMenuRoot' : 'exportMenuRoot']
      if (!root?.contains(event.target)) this.closeMenus()
    },
    onMenuKeydown(event) {
      if (this.openMenu && event.key === 'Escape') { event.preventDefault(); this.closeMenus(true) }
    },
    async createBlankLayer() {
      if (!this.canMutate) return
      this.closeMenus(true)
      return this.newLayer()
    },
    createFromFile() {
      if (!this.canMutate || this.engine?.available === false) return
      this.closeMenus(true)
      this.$refs.importInput.click()
    },
    async exportSelected(format) {
      if (!this.canWork || !this.canExport || this.selectedLayer.dirty || this.selectedLayer.conflict || !this.exportOptions.some(option => option.format === format)) return
      this.exportFormat = format
      this.closeMenus(true)
      return this.exportLayer()
    },
    current(epoch, pid = this.activeProjectId) { return this.active && epoch === this.epoch && pid === this.activeProjectId && pid === projectId(this.project) },
    beforeUnload(event) { if (this.hasPending) { event.preventDefault(); event.returnValue = '' } },
    confirmAttachmentDiscard(featureOnly = false) {
      for (const key of featureOnly ? ['featureAttachments'] : ['layerAttachments', 'featureAttachments']) {
        const panel = this.$refs?.[key]
        if (panel?.hasPending() && !panel.confirmDiscard()) return false
      }
      return true
    },
    confirmDiscard() {
      if (!this.confirmAttachmentDiscard()) return false
      return !this.hasPending || window.confirm('尚有未儲存編輯或進行中的操作。離開將放棄編輯，已送出的操作可能仍會完成。確定繼續？')
    },
    requestClose() {
      if (!this.confirmDiscard()) return false
      this.closeMenus()
      this.stopTool()
      this.active = false
      this.epoch++
      this.photoEpoch++
      this.controller?.abort()
      this.cancelLayerLoads()
      this.$emit('close')
      return true
    },
    requestReload() { if (this.confirmDiscard()) this.loadProject() },
    projectChanged() {
      if (!this.active || projectId(this.project) === this.activeProjectId) return
      if (this.confirmDiscard()) this.loadProject()
      else {
        this.epoch++
        this.controller?.abort()
        this.cancelLayerLoads()
        this.busy = false
        this.photoBusy = false
        this.stopTool()
        this.error = '專案已切換；舊編輯仍保留，重新載入後才可繼續操作。'
      }
    },
    fail(error, fallback = '操作失敗，請重試') { this.error = error?.response?.data?.message || error?.message || fallback },
    featureOptionLabel(feature, index) {
      const label = String(feature.properties.__geoport_label ?? '').trim() || '未命名'
      return `${String(index + 1).padStart(3, '0')} | ${label}`
    },
    layerStatus(layer) {
      if (layer.conflict) return '版本衝突'
      if (layer.status === 'saving') return '儲存中'
      if (layer.status === 'loading') return '載入中'
      if (layer.status === 'unloaded') return '未載入'
      if (layer.status === 'error') return '操作失敗'
      return layer.dirty ? '未儲存' : '已儲存'
    },
    markDirty(layer, record = true) {
      if (!this.canEdit) return
      layer.dirty = true
      layer.status = 'dirty'
      if (layer.history) layer.history.pending = true
      if (record) this.commitHistory(layer)
    },
    stageChange(layer, kind, id, index) {
      const history = layer.history
      if (!this.canEdit || !history) return
      const key = `${kind}:${id || ''}`
      if (history.changes.has(key)) return
      if (!history.changes.size) history.beforeFeatureId = this.selectedId === layer.id ? this.selectedFeatureId : ''
      const change = { kind, id, index }
      const before = historyValue(layer, change)
      history.changes.set(key, { ...change, before: before.length * 2 <= HISTORY_BYTES ? before : null })
      history.pending = true
    },
    commitHistory(layer) {
      const history = layer?.history
      if (!history) return
      const changes = []
      for (const change of history.changes.values()) {
        const after = change.before === null ? null : historyValue(layer, change)
        if (change.before === null || change.before !== after) changes.push({ ...change, after })
      }
      if (changes.length) {
        const entry = { changes, beforeState: history.state, afterState: ++history.sequence,
          beforeFeatureId: history.beforeFeatureId, afterFeatureId: this.selectedId === layer.id ? this.selectedFeatureId : '' }
        entry.bytes = JSON.stringify(entry).length * 2 + 32
        history.state = entry.afterState
        history.future = []
        if (changes.some(change => change.before === null) || entry.bytes > HISTORY_BYTES) {
          history.past = []
          this.error = '此次變更超過 8 MiB 復原容量，無法復原此步驟；圖層尚未儲存'
        } else history.past.push(entry)
        this.trimHistory(history)
      }
      history.changes.clear()
      history.pending = false
      layer.dirty = history.initialDirty || history.state !== history.savedState
      layer.status = layer.dirty ? 'dirty' : 'saved'
    },
    trimHistory(history) {
      history.bytes = [...history.past, ...history.future].reduce((sum, entry) => sum + entry.bytes, 0)
      while (history.past.length + history.future.length > HISTORY_LIMIT || history.bytes > HISTORY_BYTES) {
        const removed = history.past.length ? history.past.shift() : history.future.shift()
        history.bytes -= removed.bytes
      }
    },
    undo() { this.restoreHistory('past') },
    redo() { this.restoreHistory('future') },
    restoreHistory(direction) {
      if (!this.editable) return
      this.stopTool()
      const layer = this.selectedLayer
      this.commitHistory(layer)
      const history = layer.history
      if (!history?.[direction].length) return
      const entry = history[direction].pop()
      const undo = direction === 'past'
      for (const change of undo ? [...entry.changes].reverse() : entry.changes) {
        const value = JSON.parse(undo ? change.before : change.after).value
        if (change.kind === 'name') layer.name = value
        else if (change.kind === 'color') layer.color = value
        else if (change.kind === 'feature') {
          const index = layer.geojson.features.findIndex(feature => editorId(feature) === change.id)
          if (index >= 0) layer.geojson.features.splice(index, 1)
          if (value !== undefined) layer.geojson.features.splice(Math.min(change.index, layer.geojson.features.length), 0, value)
        } else {
          const feature = layer.geojson.features.find(feature => editorId(feature) === change.id)
          if (!feature) continue
          if (change.kind === 'geometry') feature.geometry = value
          else if (value === undefined) delete feature.properties.__geoport_label
          else feature.properties.__geoport_label = value
        }
      }
      history[undo ? 'future' : 'past'].push(entry)
      history.state = undo ? entry.beforeState : entry.afterState
      layer.dirty = history.initialDirty || history.state !== history.savedState
      layer.status = layer.dirty ? 'dirty' : 'saved'
      if (entry.changes.some(change => ['feature', 'geometry'].includes(change.kind))) this.renderLayer(layer)
      else if (entry.changes.some(change => change.kind === 'color')) this.applyLayerColor(layer)
      else for (const change of entry.changes.filter(change => change.kind === 'label')) {
        const feature = layer.geojson.features.find(feature => editorId(feature) === change.id)
        const display = this.displays.get(layer.id)?.features.get(change.id)
        if (feature && display) this.bindLabel(display, feature)
      }
      const id = undo ? entry.beforeFeatureId : entry.afterFeatureId
      this.selectFeature(layer.geojson.features.some(feature => editorId(feature) === id) ? id : editorId(layer.geojson.features[0]))
    },
    model(layer) {
      const prepared = layer.kind === 'vector' ? prepareGeoJSON(layer.geojson) : null
      const model = { ...layer, ...(prepared ? { geojson: prepared.geojson } : {}), visible: true, loaded: true, loading: false, dirty: prepared?.changed || false, status: prepared?.changed ? 'dirty' : 'saved', conflict: false }
      model.history = prepared ? { past: [], future: [], changes: markRaw(new Map()), pending: false, bytes: 0,
        state: 0, savedState: 0, sequence: 0, initialDirty: prepared.changed } : null
      return reactive(model)
    },
    summary(layer) {
      const metadata = { ...layer }
      delete metadata.geojson
      return reactive({ ...metadata, visible: false, loaded: false, loading: false, dirty: false, status: 'unloaded', conflict: false, history: null })
    },
    cancelLayerLoad(layer) {
      const request = this.layerLoads.get(layer.id)
      if (!request) return
      this.layerLoads.delete(layer.id)
      request.controller.abort()
      request.unlink()
      layer.loading = false
      layer.status = layer.loaded ? (layer.dirty ? 'dirty' : 'saved') : 'unloaded'
      if (this.loadingId === layer.id) { this.loadingId = ''; this.busy = false }
    },
    cancelLayerLoads() {
      this.layers.forEach(layer => this.cancelLayerLoad(layer))
    },
    async loadProject() {
      this.clearMeasurement()
      this.coordinatesOpen = false
      this.coordinateBusy = false
      this.hideFeatureHover()
      this.cancelPhotoDraft(true)
      this.previewPhoto = null
      this.closeMenus()
      this.stopTool()
      this.controller?.abort()
      this.cancelLayerLoads()
      this.controller = markRaw(new AbortController())
      const epoch = ++this.epoch
      const pid = projectId(this.project)
      this.activeProjectId = pid
      this.activeProjectName = this.project.name || ''
      this.photoEpoch++
      this.photos = []
      this.photoBusy = false
      this.layers = []
      this.selectedId = ''
      this.selectedFeatureId = ''
      this.displays.forEach(display => display.layer.remove())
      this.displays.clear()
      this.busy = true
      this.busyText = '載入專案圖資'
      this.error = ''
      this.exportWarning = ''
      this.engine = null
      try {
        if (!pid) throw new Error('缺少專案識別碼')
        const result = await gis.list(pid, this.controller.signal)
        if (!this.current(epoch, pid)) return
        this.engine = result.engine
        this.layers = result.layers.map(layer => this.summary(layer))
      } catch (error) { if (this.current(epoch, pid)) this.fail(error, '專案載入失敗') }
      finally { if (this.current(epoch, pid)) this.busy = false }
    },
    async renderLayer(layer, epoch = this.epoch, request = null) {
      if (!this.map) return
      const current = () => this.current(epoch) && this.layers.includes(layer) && (!request || (this.layerLoads.get(layer.id) === request && !request.controller.signal.aborted && layer.visible))
      if (!current()) return
      this.displays.get(layer.id)?.layer.remove()
      this.displays.delete(layer.id)
      let display
      if (layer.kind === 'raster') {
        if (!layer.storagePath) throw new Error(`${layer.name} 缺少影像路徑`)
        const imageUrl = staticUrl(layer.storagePath)
        let result
        try { result = await this.rasterService.fetchTiTilerBounds(imageUrl) }
        catch { throw new Error('TiTiler 影像載入失敗，請確認服務與影像授權') }
        if (!current()) return
        if (!result?.response?.ok || !result.bounds) throw new Error('TiTiler 無法取得影像範圍，請確認服務設定與影像格式')
        // BaseMapService inserts this name into HTML attribution.
        const raster = this.rasterService.createTiTilerLayer(imageUrl, { ...layer, name: 'GeoTIFF' }, result.bounds)
        display = { layer: raster, bounds: L.latLngBounds(result.bounds), features: new Map() }
      } else {
        const features = new Map()
        const vector = L.geoJSON(layer.geojson, {
          style: { color: layer.color || '#0d9488', weight: 3, fillOpacity: 0.18 },
          pointToLayer: (feature, latlng) => L.marker(latlng, { icon: this.pointIcon(layer.color), keyboard: true, title: feature.properties.__geoport_label || feature.properties.ProfileId }),
          onEachFeature: (feature, leafletLayer) => {
            const id = editorId(feature)
            features.set(id, leafletLayer)
            this.bindLabel(leafletLayer, feature)
            leafletLayer.on('click', event => {
              if (!this.canWork || this.tool !== 'select') return
              this.hideFeatureHover()
              if (!this.activateLayer(layer)) return
              this.selectFeature(id, 'gallery')
            })
            leafletLayer.on('mouseover', event => this.startFeatureHover(layer, id, event.latlng))
            leafletLayer.on('mouseout', this.hideFeatureHover)
            leafletLayer.on('pm:change pm:edit pm:dragend pm:update', event => {
              if (!this.current(epoch) || !this.canEdit || this.busy || layer.conflict) return
              if (this.displays.get(layer.id)?.features.get(id) !== leafletLayer) return
              const original = layer.geojson.features.find(item => editorId(item) === id)
              if (original) {
                this.stageChange(layer, 'geometry', id)
                original.geometry = leafletLayer.toGeoJSON(false).geometry
                this.markDirty(layer, event.type !== 'pm:change')
              }
            })
          }
        })
        display = { layer: vector, features }
      }
      this.displays.set(layer.id, display)
      if (layer.visible) display.layer.addTo(this.map)
    },
    pointIcon(color = this.selectedLayer?.color) {
      const safeColor = /^#[\da-f]{6}$/i.test(color || '') ? color : '#0d9488'
      return L.divIcon({ className: 'gis-point', html: `<span style="background:${safeColor}"></span>`, iconSize: [16, 16], iconAnchor: [8, 8] })
    },
    bindLabel(leafletLayer, feature) {
      leafletLayer.unbindTooltip()
      const label = feature.properties.__geoport_label
      if (!label && !feature.properties.__geoport_annotation) return
      const content = document.createElement('span')
      content.textContent = label || '註記'
      leafletLayer.bindTooltip(content, { permanent: true, direction: 'top' })
    },
    activateLayer(layer) {
      if (!this.confirmAttachmentDiscard()) return false
      this.hideFeatureHover()
      this.previewPhoto = null
      this.map?.closePopup?.()
      this.closeMenus()
      this.stopTool()
      this.selectedId = layer.id
      this.selectedFeatureId = ''
      this.exportFormat = layer.kind === 'raster' ? 'original' : 'geojson'
      this.photoEpoch++
      this.photos = []
      this.photoError = ''
      this.photoBusy = false
      return true
    },
    async selectLayer(layer) {
      if (!this.canWork) return
      if (!this.activateLayer(layer)) return
      return this.showLayer(layer)
    },
    async showLayer(layer) {
      const existing = this.layerLoads.get(layer.id)
      if (existing) return existing.promise
      if (!this.canWork || !this.layers.includes(layer)) return
      layer.visible = true
      const display = this.displays.get(layer.id)
      if (display) { display.layer.addTo(this.map); this.fitLayer(); return }
      const epoch = this.epoch, pid = this.activeProjectId
      const parentSignal = this.controller?.signal
      const controller = markRaw(new AbortController())
      const abort = () => controller.abort()
      parentSignal?.addEventListener('abort', abort, { once: true })
      const request = { controller, unlink: () => parentSignal?.removeEventListener('abort', abort), promise: null }
      this.layerLoads.set(layer.id, request)
      this.loadingId = layer.id
      this.busy = true
      this.busyText = `載入 ${layer.name}`
      this.error = ''
      layer.loading = true
      layer.status = 'loading'
      const current = () => this.current(epoch, pid) && this.layerLoads.get(layer.id) === request && !controller.signal.aborted && layer.visible && this.layers.includes(layer)
      request.promise = (async () => {
        try {
          if (layer.kind === 'vector' && !layer.loaded) {
            const full = await gis.get(pid, layer.id, controller.signal)
            if (!current()) return
            Object.assign(layer, this.model(full), { loading: true, status: 'loading' })
          }
          await this.renderLayer(layer, epoch, request)
          if (!current()) return
          layer.loaded = true
          layer.status = layer.dirty ? 'dirty' : 'saved'
          if (this.selectedId === layer.id) this.fitLayer()
        } catch (error) {
          if (!current()) return
          layer.visible = false
          layer.status = 'error'
          this.fail(error, '圖層載入失敗')
        } finally {
          request.unlink()
          if (this.layerLoads.get(layer.id) === request) {
            this.layerLoads.delete(layer.id)
            layer.loading = false
            if (this.loadingId === layer.id) { this.loadingId = ''; this.busy = false }
          }
        }
      })()
      return request.promise
    },
    async selectFeature(id, presentation = null) {
      if (id !== this.selectedFeatureId && !this.confirmAttachmentDiscard(true)) return
      this.hideFeatureHover()
      this.stopTool()
      this.previewPhoto = null
      this.map?.closePopup?.()
      this.selectedFeatureId = id
      const epoch = this.epoch, layerId = this.selectedId
      const loading = this.loadPhotos()
      const photoEpoch = this.photoEpoch
      await loading
      if (presentation === 'gallery' && this.current(epoch) && photoEpoch === this.photoEpoch && this.selectedId === layerId && this.selectedFeatureId === id && this.photos.length) {
        this.openPhotoPreview(this.photos[0])
      } else if (presentation === 'gallery' && this.current(epoch) && photoEpoch === this.photoEpoch && this.selectedId === layerId && this.selectedFeatureId === id) {
        await this.$nextTick?.()
        if (this.current(epoch) && this.selectedId === layerId && this.selectedFeatureId === id) this.$refs?.featureAttachments?.openFirst('any')
      }
    },
    async toggleLayer(layer, visible) {
      if (visible) return this.selectLayer(layer)
      if (!this.canWork && !layer.loading) return
      if (layer.id === this.selectedId && !this.confirmAttachmentDiscard()) return
      this.stopTool()
      layer.visible = false
      this.cancelLayerLoad(layer)
      const display = this.displays.get(layer.id)
      display?.layer.remove()
      if (layer.kind === 'raster') this.displays.delete(layer.id)
    },
    fitLayer() {
      const display = this.displays.get(this.selectedId)
      const bounds = display?.bounds || display?.layer.getBounds?.()
      if (bounds?.isValid()) this.map.fitBounds(bounds, { padding: [24, 24], maxZoom: 17 })
    },
    renameLayer(name) {
      if (!this.editable || name === this.selectedLayer.name) return
      this.stageChange(this.selectedLayer, 'name')
      this.selectedLayer.name = name
      this.markDirty(this.selectedLayer, false)
    },
    setLayerColor(color) {
      if (!this.editable || !/^#[\da-f]{6}$/i.test(color) || color === this.selectedLayer.color) return
      this.stageChange(this.selectedLayer, 'color')
      this.selectedLayer.color = color.toLowerCase()
      this.markDirty(this.selectedLayer, false)
      this.applyLayerColor(this.selectedLayer)
    },
    applyLayerColor(layer) {
      const display = this.displays.get(layer.id)
      display?.layer.setStyle?.({ color: layer.color })
      display?.features.forEach(feature => feature.setIcon?.(this.pointIcon(layer.color)))
    },
    setLabel(text) {
      if (!this.editable || !this.selectedFeature || this.selectedFeature.properties.__geoport_label === text) return
      this.stageChange(this.selectedLayer, 'label', this.selectedFeatureId)
      this.selectedFeature.properties.__geoport_label = text
      this.markDirty(this.selectedLayer, false)
      const leafletLayer = this.displays.get(this.selectedId)?.features.get(this.selectedFeatureId)
      if (leafletLayer) this.bindLabel(leafletLayer, this.selectedFeature)
    },
    propertyText(value) { return value != null && typeof value === 'object' ? JSON.stringify(value) : String(value ?? '') },
    openCoordinates() {
      if (!this.editable) return
      this.stopTool()
      this.error = ''
      this.coordinatesOpen = true
    },
    async addCoordinates(payload) {
      if (!this.editable || this.coordinateBusy) return
      const epoch = this.epoch, pid = this.activeProjectId, layer = this.selectedLayer
      this.coordinateBusy = true
      this.error = ''
      try {
        const result = await gisGeometryApi.coordinates(pid, payload, this.controller?.signal)
        if (!this.current(epoch, pid) || this.selectedLayer !== layer || !this.editable) return
        const feature = createFeature(result.geometry, false)
        if (payload.label.trim()) feature.properties.__geoport_label = payload.label.trim()
        this.stageChange(layer, 'feature', editorId(feature), layer.geojson.features.length)
        layer.geojson.features.push(feature)
        this.selectedFeatureId = editorId(feature)
        this.markDirty(layer)
        await this.renderLayer(layer)
        this.selectFeature(editorId(feature))
        this.fitLayer()
        this.coordinatesOpen = false
      } catch (error) { if (this.current(epoch, pid)) this.fail(error, '座標無法建立圖徵，請確認座標系統與範圍') }
      finally { if (this.current(epoch, pid)) this.coordinateBusy = false }
    },
    clearMeasurement() {
      this.measurementSequence++
      this.measurementController?.abort()
      this.measurementController = null
      this.measurementDisplay?.remove()
      this.measurementDisplay = null
      this.measurement = null
      this.measurementBusy = false
      if (this.isMeasuring) this.stopTool()
    },
    async measureDraw(event) {
      const kind = this.tool === 'measureArea' ? 'area' : 'distance'
      const geometry = event.layer.toGeoJSON(false).geometry
      this.clearMeasurement()
      const sequence = this.measurementSequence, epoch = this.epoch, pid = this.activeProjectId
      this.stopTool()
      this.measurementDisplay = markRaw(event.layer)
      event.layer.pm?.disable()
      event.layer.setStyle?.({ color: '#be123c', dashArray: '6 4', fillOpacity: .08 })
      this.measurementBusy = true
      const controller = markRaw(new AbortController())
      this.measurementController = controller
      const abort = () => controller.abort()
      this.controller?.signal.addEventListener('abort', abort, { once: true })
      this.error = ''
      try {
        const result = await gisGeometryApi.measure(pid, { kind, points: kind === 'area' ? geometry.coordinates[0] : geometry.coordinates }, controller.signal)
        if (this.current(epoch, pid) && sequence === this.measurementSequence) this.measurement = result
      } catch (error) { if (!controller.signal.aborted && this.current(epoch, pid) && sequence === this.measurementSequence) this.fail(error, '量測失敗') }
      finally {
        this.controller?.signal.removeEventListener('abort', abort)
        if (sequence === this.measurementSequence) this.measurementBusy = false
      }
    },
    stopTool() {
      this.map?.pm.disableDraw()
      this.displays.forEach(display => display.features.forEach(layer => layer.pm?.disable()))
      this.tool = 'select'
      this.commitHistory(this.selectedLayer)
    },
    setTool(mode) {
      this.hideFeatureHover()
      this.stopTool()
      this.map?.closePopup?.()
      const measuring = mode.startsWith('measure')
      if (mode === 'select' || (measuring ? !this.canWork : !this.editable)) return
      if (measuring) this.clearMeasurement()
      this.tool = mode
      if (mode === 'edit') {
        this.displays.get(this.selectedId)?.features.get(this.selectedFeatureId)?.pm?.enable({
          allowSelfIntersection: false, removeLayerBelowMinVertexCount: false,
          preventMarkerRemoval: ['Point', 'MultiPoint'].includes(this.selectedFeature?.geometry?.type)
        })
      } else this.map.pm.enableDraw(mode === 'measureDistance' ? 'Line' : mode === 'measureArea' ? 'Polygon' : mode === 'annotation' ? 'Marker' : mode, {
        continueDrawing: false, markerEditable: false, allowSelfIntersection: false, finishOn: 'dblclick',
        markerStyle: { icon: this.pointIcon() }, pathOptions: { color: this.selectedLayer?.color || '#0d9488' }
      })
    },
    finishTool() {
      if (this.isMeasuring) {
        const before = this.measurementSequence
        if (!this.map.pm.finishDraw() || before === this.measurementSequence) { this.error = '請補足有效量測點'; return false }
        return true
      }
      if (['Line', 'Polygon'].includes(this.tool)) {
        const layer = this.selectedLayer
        const before = layer.geojson.features.length
        if (!this.map.pm.finishDraw() || layer.geojson.features.length === before) {
          this.error = '圖形尚未完成，請補足有效的點、線或面再確認變更'
          return false
        }
      }
      this.stopTool()
      return true
    },
    onDraw(event) {
      if (this.isMeasuring && this.canWork) return this.measureDraw(event)
      if (!this.editable) { event.layer.remove(); return }
      const feature = createFeature(event.layer.toGeoJSON(false).geometry, this.tool === 'annotation')
      this.stopTool()
      event.layer.remove()
      this.stageChange(this.selectedLayer, 'feature', editorId(feature), this.selectedLayer.geojson.features.length)
      this.selectedLayer.geojson.features.push(feature)
      this.selectedFeatureId = editorId(feature)
      this.markDirty(this.selectedLayer)
      this.renderLayer(this.selectedLayer)
      this.selectFeature(editorId(feature))
    },
    removeFeature() {
      if (!this.confirmAttachmentDiscard(true)) return
      if (!this.editable || this.photoBusy || !this.selectedFeature || !window.confirm('刪除此圖徵？僅移除此筆點、線或面，確認變更後生效。已附照片不會一併刪除。')) return
      this.stopTool()
      this.stageChange(this.selectedLayer, 'feature', this.selectedFeatureId, this.selectedLayer.geojson.features.findIndex(feature => editorId(feature) === this.selectedFeatureId))
      this.selectedLayer.geojson.features = this.selectedLayer.geojson.features.filter(feature => editorId(feature) !== this.selectedFeatureId)
      this.selectedFeatureId = ''
      this.markDirty(this.selectedLayer)
      this.selectFeature('')
      this.renderLayer(this.selectedLayer)
    },
    async confirmChanges() {
      const layer = this.selectedLayer
      if (!this.canMutate || this.photoBusy || !layer || layer.conflict || !layer.name.trim()) return false
      if (this.tool !== 'select' && !this.finishTool()) {
        this.error = '圖形尚未完成，請補足有效的點、線或面再確認變更'
        return false
      }
      if (!layer.dirty) return false
      const epoch = this.epoch, pid = this.activeProjectId
      await this.saveLayer()
      return this.current(epoch, pid) && this.layers.includes(layer) && !layer.dirty && layer.status === 'saved'
    },
    async discardLayerChanges() {
      const layer = this.selectedLayer
      if (!this.canMutate || this.photoBusy || !layer || !window.confirm(`取消圖層「${layer.name}」所有未儲存變更？其他圖層與已儲存的照片不受影響。`)) return false
      this.hideFeatureHover()
      const epoch = this.epoch, pid = this.activeProjectId
      const featureId = this.selectedFeatureId || layer.history?.past.at(-1)?.beforeFeatureId || ''
      this.busy = true
      this.busyText = '還原圖層變更'
      this.error = ''
      try {
        const saved = await gis.get(pid, layer.id, this.controller?.signal)
        if (!this.current(epoch, pid) || !this.layers.includes(layer)) return false
        const restored = this.model(saved)
        this.stopTool()
        Object.assign(layer, restored, { visible: layer.visible })
        await this.renderLayer(layer)
        if (!this.current(epoch, pid)) return false
        this.selectFeature(layer.geojson.features.some(feature => editorId(feature) === featureId) ? featureId : '')
        return true
      } catch (error) {
        if (this.current(epoch, pid)) this.fail(error, '無法還原圖層，請稍後重試')
        return false
      } finally { if (this.current(epoch, pid)) this.busy = false }
    },
    async saveLayer() {
      const layer = this.selectedLayer
      if (!this.canMutate || !layer?.dirty || layer.conflict || !layer.name.trim()) return
      this.stopTool()
      this.commitHistory(layer)
      const epoch = this.epoch, pid = this.activeProjectId
      this.busy = true
      this.busyText = '儲存圖層'
      this.error = ''
      layer.status = 'saving'
      try {
        let saved = await gis.update(pid, layer.id, { revision: layer.revision, name: layer.name, color: layer.color, geojson: layer.geojson }, this.controller?.signal)
        if (!this.current(epoch, pid)) return
        if (!saved.geojson) saved = await gis.get(pid, layer.id, this.controller?.signal)
        if (!this.current(epoch, pid)) return
        const history = layer.history
        Object.assign(layer, this.model(saved), { visible: layer.visible })
        if (history) {
          const initialDirty = layer.history.initialDirty
          layer.history = history
          history.savedState = history.state
          history.initialDirty = initialDirty
          history.pending = false
          history.changes.clear()
        }
        await this.renderLayer(layer)
      } catch (error) {
        if (!this.current(epoch, pid)) return
        layer.status = 'error'
        if ((error?.response?.status || error?.status) === 409) {
          layer.conflict = true
          this.error = '版本衝突：圖層已被更新，編輯仍保留。請確認後重新載入；不會覆寫伺服器版本。'
        } else this.fail(error, '儲存失敗，編輯仍保留')
      } finally { if (this.current(epoch, pid)) this.busy = false }
      if (this.current(epoch, pid) && !layer.dirty) this.loadPhotos()
    },
    async newLayer() {
      if (!this.canMutate) return
      await this.addLayers(() => gis.create(this.activeProjectId, { name: '新圖層', geojson: { type: 'FeatureCollection', features: [] } }, this.controller?.signal), false)
    },
    async importFiles(event) {
      const files = Array.from(event.target.files || [])
      event.target.value = ''
      if (!files.length || !this.canMutate) return
      await this.addLayers(() => gis.import(this.activeProjectId, files, this.controller?.signal), true)
    },
    async addLayers(request, multiple) {
      if (!this.canMutate) return
      this.stopTool()
      const epoch = this.epoch, pid = this.activeProjectId
      this.busy = true
      this.busyText = multiple ? '匯入圖資' : '建立圖層'
      this.error = ''
      try {
        const result = await request()
        if (!this.current(epoch, pid)) return
        for (const summary of multiple ? result.layers : [result]) {
          const full = summary.kind === 'vector' && !summary.geojson ? await gis.get(pid, summary.id, this.controller?.signal) : summary
          if (!this.current(epoch, pid)) return
          const layer = this.model(full)
          this.layers.push(layer)
          await this.renderLayer(layer, epoch)
          if (!this.current(epoch, pid)) return
          this.activateLayer(layer)
          this.fitLayer()
        }
      } catch (error) { if (this.current(epoch, pid)) this.fail(error) }
      finally { if (this.current(epoch, pid)) this.busy = false }
    },
    async deleteLayer() {
      if (!this.confirmAttachmentDiscard()) return
      const layer = this.selectedLayer
      if (!this.canMutate || !layer || layer.conflict || !window.confirm(`刪除圖層「${layer.name}」？${layer.dirty ? '未儲存編輯也會放棄。' : ''}`)) return
      this.stopTool()
      const epoch = this.epoch, pid = this.activeProjectId
      this.busy = true
      this.busyText = '刪除圖層'
      this.error = ''
      try {
        await gis.remove(pid, layer.id, this.controller?.signal)
        if (!this.current(epoch, pid)) return
        this.displays.get(layer.id)?.layer.remove()
        this.displays.delete(layer.id)
        this.layers = this.layers.filter(item => item.id !== layer.id)
        this.selectedId = ''
        this.selectedFeatureId = ''
        this.photoEpoch++
        this.photos = []
      } catch (error) { if (this.current(epoch, pid)) this.fail(error) }
      finally { if (this.current(epoch, pid)) this.busy = false }
    },
    async exportLayer() {
      const layer = this.selectedLayer
      if (!this.canWork || !this.canExport || !layer || layer.dirty || layer.conflict) return
      this.stopTool()
      const epoch = this.epoch, pid = this.activeProjectId, format = this.exportFormat
      this.busy = true
      this.busyText = '匯出圖層'
      this.error = ''
      this.exportWarning = ''
      try {
        const { blob, warning } = await gis.download(pid, layer.id, format, this.controller?.signal)
        if (!this.current(epoch, pid)) return
        this.exportWarning = warning
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = `${layer.name.replace(/[\\/:*?"<>|]/g, '_')}.${format === 'shp' ? 'zip' : format === 'original' ? 'tif' : format}`
        anchor.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      } catch (error) { if (this.current(epoch, pid)) this.fail(error) }
      finally { if (this.current(epoch, pid)) this.busy = false }
    },
    photoUrl(path) {
      if (!path) return ''
      try {
        const resolved = staticUrl(path)
        const url = new URL(resolved, window.location.origin)
        const managed = ['uploads/', 'data/'].some(namespace => {
          const base = new URL(staticUrl(namespace), window.location.origin)
          return url.origin === base.origin && url.pathname.startsWith(base.pathname)
        })
        return /^https?:$/.test(url.protocol) && managed ? resolved : ''
      } catch { return '' }
    },
    openPhotoPreview(photo) {
      if (!this.canWork) return
      const url = this.photoUrl(photo.storage_path)
      if (url) {
        this.hideFeatureHover()
        this.previewPhoto = { url, name: photo.upload_name || '圖徵照片', description: photo.upload_description || '' }
      }
    },
    hideFeatureHover() {
      clearTimeout(this.hoverTimer)
      this.hoverTimer = null
      this.hoverPhoto = null
      this.hoverEpoch++
    },
    startFeatureHover(layer, featureId, latlng) {
      this.hideFeatureHover()
      if (!this.canWork || this.tool !== 'select' || !latlng || this.previewPhoto || this.photoDraft) return
      const generation = this.hoverEpoch
      this.hoverTimer = setTimeout(() => this.showFeatureHover(layer, featureId, latlng, generation), 220)
    },
    async showFeatureHover(layer, featureId, latlng, generation) {
      const epoch = this.epoch
      try {
        const feature = layer.geojson?.features.find(item => editorId(item) === featureId)
        if (!feature) return
        const uploads = this.selectedId === layer.id && this.selectedFeatureId === featureId && !this.photoBusy && this.photos.length
          ? this.photos : await gis.photos(layer.id, feature.properties.ProfileId, this.controller?.signal)
        if (!this.current(epoch) || generation !== this.hoverEpoch || !this.canWork || this.tool !== 'select' || this.previewPhoto || this.photoDraft) return
        const photos = uploads.filter(photo => (photo.upload_type === 'image' || photo.mime_type?.startsWith('image/')) && this.photoUrl(photo.storage_path))
        if (!photos.length) return
        const point = this.map.latLngToContainerPoint(latlng), size = this.map.getSize()
        const width = Math.min(240, Math.max(96, size.x - 16))
        const description = String(photos[0].upload_description || '').trim()
        const height = width * 10 / 16 + 42 + (description ? 41 : 0)
        this.hoverPhoto = { url: this.photoUrl(photos[0].storage_path), name: photos[0].upload_name || '圖徵照片',
          description, label: feature.properties.__geoport_label || layer.name,
          count: photos.length, width, left: Math.max(8, Math.min(point.x + 14, size.x - width - 8)),
          top: Math.max(8, Math.min(point.y - 80, size.y - height - 8)) + (this.$refs.mapElement?.offsetTop || 0) }
      } catch { /* Hover previews are optional; account errors remain visible in the photo panel. */ }
    },
    async loadPhotos() {
      const photoEpoch = ++this.photoEpoch, epoch = this.epoch
      this.photos = []
      this.photoError = ''
      this.photoBusy = false
      const layer = this.selectedLayer, feature = this.selectedFeature
      if (!feature || !this.current(epoch)) return
      this.photoBusy = true
      try {
        const uploads = await gis.photos(layer.id, feature.properties.ProfileId, this.controller?.signal)
        if (this.current(epoch) && photoEpoch === this.photoEpoch) this.photos = uploads.filter(item => item.upload_type === 'image' || item.mime_type?.startsWith('image/'))
      } catch (error) { if (this.current(epoch) && photoEpoch === this.photoEpoch) this.photoError = error?.message || '照片載入失敗' }
      finally { if (this.current(epoch) && photoEpoch === this.photoEpoch) this.photoBusy = false }
    },
    async attachPhoto(event) {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (!file || !this.canMutate || this.photoBusy || !this.selectedFeature || this.selectedLayer.dirty) return
      if (!/^image\/(jpeg|png|webp|gif)$/.test(file.type)) { this.photoError = '請選擇 JPEG、PNG、WebP 或 GIF 照片'; return }
      this.cancelPhotoDraft(true)
      this.hideFeatureHover()
      this.photoError = ''
      this.photoDraft = { file: markRaw(file), name: file.name, url: URL.createObjectURL(file), description: '', layerId: this.selectedId, featureId: this.selectedFeatureId }
      await this.$nextTick()
      this.$refs.photoUploadDialog?.showModal()
    },
    async editPreviewDescription(photo) {
      const stored = this.photos.find(item => item.upload_id === photo.id || this.photoUrl(item.storage_path) === photo.url)
      if (!stored || !this.canMutate || this.photoBusy || this.selectedLayer.dirty || this.selectedLayer.conflict) return
      this.previewPhoto = null
      await this.$nextTick()
      await this.editPhotoDescription(stored, true)
    },
    async editPhotoDescription(photo, returnToPreview = false) {
      if (!this.canMutate || this.photoBusy || this.selectedLayer.dirty || this.selectedLayer.conflict) return
      const url = this.photoUrl(photo.storage_path)
      if (!url) return
      this.cancelPhotoDraft(true)
      this.hideFeatureHover()
      this.photoError = ''
      this.photoDraft = { file: null, uploadId: photo.upload_id, name: photo.upload_name || '圖徵照片', url,
        description: photo.upload_description || '', layerId: this.selectedId, featureId: this.selectedFeatureId, returnToPreview }
      await this.$nextTick()
      this.$refs.photoUploadDialog?.showModal()
    },
    cancelPhotoDraft(force = false) {
      if (!this.photoDraft || (this.photoBusy && !force)) return
      const restore = !force && this.photoDraft.returnToPreview ? this.photos.find(photo => photo.upload_id === this.photoDraft.uploadId) : null
      this.$refs.photoUploadDialog?.close()
      if (this.photoDraft.file) URL.revokeObjectURL(this.photoDraft.url)
      this.photoDraft = null
      if (restore) this.$nextTick().then(() => this.openPhotoPreview(restore))
    },
    async confirmPhotoUpload() {
      const draft = this.photoDraft
      if (!draft || draft.layerId !== this.selectedId || draft.featureId !== this.selectedFeatureId) return
      const saved = await this.changePhoto(() => draft.uploadId
        ? gis.updatePhoto(draft.uploadId, draft.description, this.controller?.signal)
        : gis.attachPhoto(draft.layerId, this.selectedFeature, draft.file, draft.file.name, this.controller?.signal, draft.description))
      if (saved && this.photoDraft === draft) {
        const restore = draft.returnToPreview ? this.photos.find(photo => photo.upload_id === draft.uploadId) : null
        this.cancelPhotoDraft(true)
        if (restore) { await this.$nextTick(); this.openPhotoPreview(restore) }
      }
    },
    async deletePhoto(photo) {
      if (!this.canMutate) return
      if (!window.confirm(`刪除照片「${photo.upload_name}」？`)) return
      await this.changePhoto(() => gis.deletePhoto(photo.upload_id, this.controller?.signal))
    },
    async changePhoto(request) {
      if (!this.canMutate || this.photoBusy || !this.selectedFeature || this.selectedLayer.dirty || this.selectedLayer.conflict) return
      const epoch = this.epoch, photoEpoch = this.photoEpoch
      this.stopTool()
      this.busy = true
      this.busyText = '儲存照片'
      this.photoBusy = true
      this.photoError = ''
      try {
        await request()
        if (this.current(epoch) && photoEpoch === this.photoEpoch) await this.loadPhotos()
        return true
      } catch (error) { if (this.current(epoch) && photoEpoch === this.photoEpoch) this.photoError = error?.response?.data?.message || error?.message || '照片操作失敗' }
      finally { if (this.current(epoch)) { this.busy = false; this.photoBusy = false } }
    }
  }
}
</script>

<style scoped>
.gis-lite { --gis-bg: #fff; --gis-soft: #f8fafc; --gis-line: #e2e8f0; --gis-control-line: #7b8799; --gis-text: #1f2937; --gis-muted: #64748b; display: flex; flex: 1; flex-direction: column; width: 100%; min-height: 0; overflow: hidden; color: var(--gis-text); background: var(--gis-bg); font-size: 13px; letter-spacing: 0; }
.gis-dark { --gis-bg: #1e293b; --gis-soft: #0f172a; --gis-line: #475569; --gis-control-line: #94a3b8; --gis-text: #f1f5f9; --gis-muted: #cbd5e1; }
.gis-header { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--gis-line); }
h2 { flex: 1; min-width: 0; margin: 0; font-size: 14px; font-weight: 600; overflow-wrap: anywhere; letter-spacing: 0; }
h2 span, .engine { color: var(--gis-muted); font-size: 12px; font-weight: 400; }
.engine { max-width: 140px; overflow-wrap: anywhere; }
.unavailable, .text-error { color: #dc2626; }
.gis-dark .text-error, .gis-dark .unavailable { color: #fca5a5; }
.gis-error { padding: 8px 12px; color: #991b1b; background: #fef2f2; overflow-wrap: anywhere; }
.gis-warning { padding: 8px 12px; color: #92400e; background: #fffbeb; overflow-wrap: anywhere; }
.gis-error, .gis-warning { flex-shrink: 0; max-height: 120px; overflow: auto; }
.gis-progress { padding: 4px 12px; color: var(--gis-muted); border-bottom: 1px solid var(--gis-line); }
.gis-workspace { display: grid; grid-template-columns: 256px minmax(0, 1fr); flex: 1; min-height: 0; }
.gis-sidebar { overflow: auto; min-width: 0; border-right: 1px solid var(--gis-line); background: var(--gis-bg); }
.sidebar-section { padding: 12px; border-bottom: 1px solid var(--gis-line); }
.feature-attachments-title { margin-top: 16px; }
.section-heading, .save-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.section-heading { margin-bottom: 8px; }
h3 { flex: 1; margin: 0; font-size: 13px; font-weight: 600; letter-spacing: 0; }
.section-heading > span { font-size: 12px; color: var(--gis-muted); overflow-wrap: anywhere; }
.tool { display: inline-flex; flex: 0 0 32px; align-items: center; justify-content: center; width: 32px; height: 32px; padding: 0; border: 1px solid var(--gis-control-line); border-radius: 4px; color: var(--gis-text); background: var(--gis-bg); cursor: pointer; }
.tool:hover:not(:disabled), .layer-name:hover:not(:disabled), .gis-menu button:hover:not(:disabled), .export-trigger:hover:not(:disabled) { background: var(--gis-soft); }
.tool.chosen { color: #0f766e; border-color: #0d9488; background: #ccfbf1; }
.danger { color: #dc2626; }
.gis-dark .danger { color: #fca5a5; }
button:disabled { opacity: .45; cursor: not-allowed; }
button:focus-visible, input:focus-visible, select:focus-visible, a:focus-visible { outline: 2px solid #0d9488; outline-offset: 2px; }
input:not([type='checkbox']):not([type='file']), select { width: 100%; min-width: 0; height: 34px; border: 1px solid var(--gis-control-line); border-radius: 4px; padding: 4px 8px; background: var(--gis-bg); color: var(--gis-text); font-size: 13px; }
.field-label { display: block; margin: 8px 0 4px; color: var(--gis-muted); font-size: 12px; }
.layer-color-row { display: flex; align-items: center; justify-content: space-between; margin-top: 8px; }
.layer-color-row input[type='color'] { width: 44px; height: 32px; padding: 3px; cursor: pointer; }
.feature-save-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.feature-save-row > span { flex: 1; color: var(--gis-muted); font-size: 12px; }
.feature-save { display: flex; align-items: center; justify-content: center; gap: 6px; min-height: 34px; padding: 6px 8px; border: 1px solid var(--gis-control-line); border-radius: 4px; color: var(--gis-text); background: var(--gis-bg); }
.layer-list, .photo-list { list-style: none; margin: 0; padding: 0; }
.layer-list { max-height: 200px; overflow: auto; }
.layer-list li { display: flex; align-items: center; min-width: 0; gap: 6px; border-left: 3px solid transparent; padding: 2px 4px; }
.layer-list li.selected { border-color: #0d9488; background: var(--gis-soft); }
.layer-name { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0; padding: 8px 0; text-align: left; color: inherit; background: none; }
.layer-name svg { flex-shrink: 0; }
.layer-name span:first-of-type { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.save-row { margin: 8px 0; }
.save-row > span { flex: 1; min-width: 0; font-size: 12px; overflow-wrap: anywhere; }
.layer-menu { position: relative; }
.export-menu { margin-bottom: 8px; }
.export-trigger { display: flex; align-items: center; justify-content: flex-start; gap: 6px; width: 100%; min-height: 34px; padding: 6px 8px; color: var(--gis-text); background: var(--gis-bg); border: 1px solid var(--gis-control-line); border-radius: 4px; }
.gis-menu { position: absolute; top: calc(100% + 4px); left: 0; z-index: 40; width: 100%; padding: 4px; border: 1px solid var(--gis-control-line); border-radius: 4px; color: var(--gis-text); background: var(--gis-bg); box-shadow: 0 4px 12px #0002; }
.add-menu .gis-menu { left: auto; right: 0; width: 200px; }
.gis-menu button { display: block; width: 100%; min-height: 34px; padding: 6px 8px; text-align: left; overflow-wrap: anywhere; color: inherit; background: transparent; border-radius: 2px; }
.gis-menu small { display: block; margin-top: 4px; color: var(--gis-muted); font-size: 12px; line-height: 1.5; }
.properties { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: 6px 8px; max-height: 180px; overflow: auto; font-size: 12px; margin: 12px 0; }
.properties dt { color: var(--gis-muted); }
.properties dd { margin: 0; white-space: pre-wrap; }
.properties dt, .properties dd { overflow-wrap: anywhere; }
.photo-list li { display: grid; grid-template-columns: 56px minmax(0, 1fr); align-items: start; gap: 8px; padding: 8px 0; }
.photo-info { display: flex; flex-direction: column; min-width: 0; gap: 6px; }
.photo-actions { display: flex; gap: 4px; }
.photo-list img { width: 56px; height: 48px; object-fit: cover; border-radius: 4px; }
.photo-thumbnail { display: block; width: 56px; height: 48px; padding: 0; border: 0; background: transparent; }
.photo-list span { overflow-wrap: anywhere; }
.photo-description { grid-column: 1 / -1; margin: 0; color: var(--gis-muted); white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; line-height: 1.5; }
.gis-photo-upload { width: min(520px, calc(100vw - 24px)); max-height: calc(100dvh - 24px); margin: auto; padding: 20px; color: var(--gis-text); background: var(--gis-bg); border: 1px solid var(--gis-line); border-radius: 8px; overflow: auto; }
.gis-photo-upload::backdrop { background: #0009; }
.gis-photo-upload header, .gis-photo-upload footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.gis-photo-upload header { margin-bottom: 16px; }
.gis-photo-upload img { display: block; width: 100%; height: 220px; object-fit: contain; background: #f4f4f5; border-radius: 4px; }
.gis-photo-upload textarea { width: 100%; min-height: 84px; max-height: 180px; resize: vertical; border: 1px solid var(--gis-control-line); border-radius: 4px; padding: 8px; color: inherit; background: var(--gis-bg); line-height: 1.5; }
.gis-photo-upload footer { margin-top: 16px; }
.gis-photo-upload footer span, .draft-filename { color: var(--gis-muted); font-size: 12px; overflow-wrap: anywhere; }
.gis-photo-upload footer button { background: #0f766e; color: #fff; border-color: #0f766e; }
.draft-filename { margin: 8px 0 12px; }
.empty-state { margin: 8px 0; color: var(--gis-muted); font-size: 12px; }
.map-area { display: flex; flex-direction: column; position: relative; min-width: 0; min-height: 0; }
.map-toolbar { display: flex; flex-wrap: wrap; gap: 4px; padding: 6px 8px; border-bottom: 1px solid var(--gis-line); background: var(--gis-bg); }
.map-toolbar .labeled { width: auto; min-width: 48px; flex: 0 0 auto; height: 34px; padding: 0 7px; gap: 5px; font-size: 12px; white-space: nowrap; }
.map-toolbar .assistant-tab { border-radius: 0; border-color: transparent; border-bottom: 2px solid var(--gis-line); }
.map-toolbar .assistant-tab.chosen { border-bottom-color: currentColor; }
.readonly-label { align-self: center; color: var(--gis-muted); font-size: 12px; }
.measurement-result { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; padding: 6px 8px; color: var(--gis-text); background: var(--gis-soft); border-bottom: 1px solid var(--gis-line); }
.measurement-result strong { flex: 1; min-width: 0; overflow-wrap: anywhere; font-weight: 500; }
.gis-pending-changes { position: absolute; z-index: 700; bottom: 28px; left: 12px; right: 12px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding: 10px 12px; border: 1px solid var(--gis-control-line); border-radius: 4px; background: var(--gis-bg); color: var(--gis-text); box-shadow: 0 2px 8px #0002; }
.gis-pending-changes > div:first-child { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; min-width: 0; font-size: 12px; }
.gis-pending-changes strong { font-weight: 600; }
.gis-pending-changes span { overflow-wrap: anywhere; min-width: 0; }
.pending-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.pending-actions button:first-child { color: #fff; background: #0f766e; border-color: #0f766e; }
.gis-map { flex: 1; min-height: 220px; width: 100%; z-index: 0; background: #e2e8f0; }
:deep(.gis-point span) { display: block; width: 16px; height: 16px; border-radius: 50%; background: #0d9488; border: 2px solid white; box-shadow: 0 0 0 1px #0f766e; }
:deep(.leaflet-tooltip) { width: max-content; white-space: pre-wrap; overflow-wrap: anywhere; max-width: 220px; }
.gis-hover-preview { position: absolute; z-index: 600; overflow: hidden; pointer-events: none; color: #27272a; background: #fff; border: 1px solid #d4d4d8; border-radius: 6px; box-shadow: 0 8px 24px #0003; }
.hover-image { position: relative; aspect-ratio: 16 / 10; }
.hover-image img { width: 100%; height: 100%; display: block; object-fit: cover; }
.hover-image span { position: absolute; right: 8px; bottom: 8px; padding: 2px 6px; color: #fff; background: #18181bd9; border-radius: 3px; font-size: 11px; }
.hover-caption { padding: 10px 12px; min-width: 0; }
.hover-caption strong { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.hover-caption p { margin: 5px 0 0; color: #52525b; font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
@media (max-width: 640px) {
  .gis-workspace { grid-template-columns: 160px minmax(0, 1fr); }
  .sidebar-section { padding: 8px; }
  .add-menu .gis-menu { width: 144px; }
  .section-heading, .save-row { flex-wrap: wrap; }
  .save-row > span { flex-basis: 100%; }
  .engine { display: none; }
  .gis-header { padding: 6px; }
  .map-toolbar { padding: 4px; }
  .map-toolbar .labeled { flex-direction: column; width: 44px; min-width: 44px; height: 44px; padding: 3px; gap: 1px; font-size: 11px; }
  .gis-pending-changes { padding: 8px; }
  .pending-actions { flex-direction: column; width: 100%; gap: 4px; }
  .pending-actions button { width: 100%; white-space: normal; overflow-wrap: anywhere; }
  .properties { grid-template-columns: minmax(0, 1fr); }
  .photo-list li { grid-template-columns: 56px minmax(0, 1fr); }
  .photo-list .tool { grid-column: 2; }
}
</style>
