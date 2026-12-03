<template>
  <section class="attachment-panel" :class="{ 'attachment-dark': isDarkMode }" aria-label="照片與圖表附件" :aria-busy="loading">
    <header class="panel-heading">
      <strong>附件 <span>{{ attachments.length }}</span></strong>
      <div class="actions">
        <button type="button" :disabled="loading || busy" aria-label="重新載入附件" title="重新載入附件" @click="loadAttachments"><RefreshCw :size="16" /></button>
        <template v-if="canEdit">
          <button type="button" :disabled="busy" aria-label="新增照片附件" title="新增照片附件" @click="beginAdd('photo')"><Image :size="16" /></button>
          <button type="button" :disabled="busy" aria-label="新增 CSV 圖表" title="新增 CSV 圖表" @click="beginAdd('chart')"><ChartLine :size="16" /></button>
        </template>
      </div>
    </header>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="loading" role="status">附件載入中</p>
    <p v-else-if="!attachments.length" class="muted" role="status">尚無附件</p>
    <ul class="attachment-list">
      <li v-for="item in attachments" :key="item.id">
        <button type="button" class="attachment-open" :disabled="busy || (item.kind === 'photo' && !photoURLs[item.id])"
          :aria-label="`${item.kind === 'chart' ? '開啟圖表' : '開啟照片'}：${item.name}`" @click="openItem(item)">
          <template v-if="item.kind === 'photo'">
            <img v-if="photoURLs[item.id]" :src="photoURLs[item.id]" :alt="item.name" @error="photoErrors[item.id] = '照片無法顯示'" />
            <span v-else class="photo-state">{{ photoErrors[item.id] || '照片載入中' }}</span>
          </template>
          <ChartLine v-else :size="20" aria-hidden="true" />
          <span class="item-name">{{ item.name }}</span>
        </button>
        <p v-if="item.description" class="description">{{ item.description }}</p>
        <p v-if="photoErrors[item.id]" class="error" role="alert">{{ photoErrors[item.id] }}</p>
        <div class="actions item-actions">
          <button v-if="!shareToken && item.kind === 'chart'" type="button" :disabled="busy" aria-label="下載原始 CSV" title="下載原始 CSV" @click="downloadCSV(item)"><Download :size="15" /></button>
          <template v-if="canEdit">
            <button type="button" :disabled="busy" :aria-label="`編輯附件：${item.name}`" title="編輯附件" @click="beginEdit(item)"><Pencil :size="15" /></button>
            <button type="button" :disabled="busy" :aria-label="`移除附件：${item.name}`" title="移除附件" @click="removeItem(item)"><Trash2 :size="15" /></button>
          </template>
        </div>
      </li>
    </ul>

    <GISPhotoPreview v-if="selectedPhoto" :photo="selectedPhoto" :photos="galleryPhotos" :can-edit="canEdit && !busy"
      @close="selectedPhoto = null" @edit-description="editGalleryPhoto" />

    <dialog v-if="selectedChart" ref="chartDialog" class="chart-dialog" aria-label="附件圖表"
      @cancel.prevent="closeChart" @close="nativeChartClose">
      <header><strong>{{ selectedChart.name }}</strong><div class="actions">
        <button v-if="canEdit" type="button" :disabled="busy" title="編輯圖表設定" aria-label="編輯圖表設定" @click="beginEdit(selectedChart)"><Pencil :size="16" /></button>
        <button ref="chartClose" type="button" autofocus title="關閉圖表" aria-label="關閉圖表" @click="closeChart"><X :size="18" /></button>
      </div></header>
      <p v-if="chartLoading" role="status">圖表載入中</p>
      <p v-if="chartError" class="error" role="alert">{{ chartError }}</p>
      <div v-if="chartBody" class="chart-stage"><GISAttachmentChart :body="chartBody" :title="selectedChart.name" :is-dark-mode="isDarkMode" /></div>
      <p v-if="selectedChart.description" class="description">{{ selectedChart.description }}</p>
      <p v-if="chartBody" class="muted">{{ chartBody.rowCount }} 列 · {{ chartBody.plottedCount }} 筆繪圖資料</p>
      <ul v-if="chartBody?.warnings?.length" class="warnings" aria-label="圖表資料警告"><li v-for="(warning, index) in chartBody.warnings" :key="index">{{ warning }}</li></ul>
    </dialog>

    <dialog v-if="draft" ref="draftDialog" class="draft-dialog" :aria-label="draft.item ? '編輯附件' : '新增附件'"
      @cancel.prevent="confirmDiscard" @close="reopenDraft">
      <form @submit.prevent="saveDraft">
        <header><strong>{{ draft.item ? '編輯附件' : draft.kind === 'chart' ? '新增 CSV 圖表' : '新增照片' }}</strong>
          <button type="button" :disabled="saving" title="取消編輯" aria-label="取消編輯" @click="confirmDiscard"><X :size="18" /></button>
        </header>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <p v-if="draftStale" class="error" role="alert">附件目標已變更，請取消編輯後重新開啟。</p>
        <fieldset :disabled="saving || draftStale || !canEdit">
          <label v-if="!draft.item" class="field">{{ draft.kind === 'chart' ? 'CSV 檔案' : '照片檔案' }}
            <input type="file" :accept="draft.kind === 'chart' ? '.csv,text/csv' : 'image/jpeg,image/png,image/webp,image/gif'" :disabled="parsing" @change="selectFile" />
          </label>
          <p v-if="draft.item" class="muted original-name">{{ draft.item.originalName }}</p>
          <label class="field">標題<input ref="draftName" v-model="draft.name" required maxlength="200" /></label>
          <label class="field">敘述<textarea v-model="draft.description" rows="3" maxlength="4000" /></label>
          <img v-if="draft.kind === 'photo' && draft.photoURL" class="draft-photo" :src="draft.photoURL" :alt="draft.name" />
          <template v-if="draft.kind === 'chart' && draft.headers.length">
            <div class="config-grid">
              <label class="field">X 軸欄位<select v-model="draft.config.xColumn" aria-label="X 軸欄位"><option v-for="header in draft.headers" :key="header" :value="header">{{ header }}</option></select></label>
              <label class="field">X 軸類型<select v-model="draft.config.xType" aria-label="X 軸類型"><option value="datetime">日期時間</option><option value="number">數值</option><option value="category">類別</option></select></label>
              <label v-if="draft.config.xType === 'datetime'" class="field">日期格式<select v-model="draft.config.timeFormat" aria-label="日期格式"><option v-for="format in timeFormats" :key="format" :value="format">{{ format === 'auto' ? '自動辨識' : format }}</option></select></label>
              <label class="field">單位<input v-model="draft.config.unit" maxlength="100" /></label>
            </div>
            <fieldset class="series-fields"><legend>數值欄位</legend>
              <label v-for="header in draft.headers.filter(column => column !== draft.config.xColumn)" :key="header">
                <input v-model="draft.config.yColumns" type="checkbox" :value="header" :disabled="!draft.config.yColumns.includes(header) && draft.config.yColumns.length >= 6" />{{ header }}
              </label>
            </fieldset>
            <p class="muted">{{ draft.rowCount }} 列</p>
            <div v-if="draft.rows.length" class="csv-preview" tabindex="0" aria-label="CSV 預覽">
              <table><thead><tr><th v-for="header in previewHeaders" :key="header" scope="col">{{ header }}</th></tr></thead>
                <tbody><tr v-for="(row, index) in draft.rows.slice(0, 5)" :key="index"><td v-for="header in previewHeaders" :key="header">{{ row[draft.headers.indexOf(header)] || '—' }}</td></tr></tbody>
              </table>
            </div>
          </template>
        </fieldset>
        <p v-if="parsing" role="status">CSV 解析中</p>
        <footer><button type="button" :disabled="saving" @click="confirmDiscard">取消</button>
          <button type="submit" :disabled="saving || parsing || draftStale || !canEdit || (!draft.item && !draft.file)"><Upload :size="16" />{{ saving ? '儲存中' : draft.item ? '儲存設定' : '上傳附件' }}</button>
        </footer>
      </form>
    </dialog>
  </section>
</template>

<script>
import { markRaw } from 'vue'
import { X, Pencil, Trash2, Download, ChartLine, Image, RefreshCw, Upload } from '@lucide/vue'
import GISPhotoPreview from './GISPhotoPreview.vue'
import GISAttachmentChart from './GISAttachmentChart.vue'
import { gisAttachmentApi, parseAttachmentCSV, validateAttachmentConfig, TIME_FORMATS } from '@/services/gisAttachmentApi.js'

const keyOf = target => JSON.stringify([target.projectId, target.layerId, target.featureId, target.shareToken])
const message = error => error.message || '附件操作失敗，請重試'
const aborted = error => error.name === 'AbortError'

export default {
  name: 'GISAttachmentPanel',
  components: { GISPhotoPreview, GISAttachmentChart, X, Pencil, Trash2, Download, ChartLine, Image, RefreshCw, Upload },
  props: {
    projectId: { type: [String, Number], default: null },
    layerId: { type: [String, Number], required: true },
    featureId: { type: String, default: null },
    readOnly: { type: Boolean, default: false },
    isDarkMode: { type: Boolean, default: false },
    shareToken: { type: String, default: '' }
  },
  emits: ['busy', 'dirty', 'changed'],
  expose: ['hasPending', 'confirmDiscard', 'loadAttachments', 'openFirst'],
  data() {
    return {
      attachments: [], loading: false, saving: false, parsing: false, editing: false, downloading: false,
      error: '', photoURLs: {}, photoErrors: {}, selectedPhoto: null,
      selectedChart: null, chartBody: null, chartLoading: false, chartError: '', chartFocus: null,
      draft: null, draftFocus: null, timeFormats: TIME_FORMATS,
      loadController: null, chartController: null, draftController: null, mutationController: null, downloadController: null, openFirstRequest: null,
      disposed: false
    }
  },
  computed: {
    target() { return { projectId: this.projectId, layerId: this.layerId, featureId: this.featureId, shareToken: this.shareToken } },
    targetKey() { return keyOf(this.target) },
    canEdit() { return !this.readOnly && !this.shareToken },
    busy() { return this.saving || this.parsing || this.editing || this.downloading },
    pending() { return !!this.draft || this.saving || this.editing },
    draftStale() { return !!this.draft && keyOf(this.draft.target) !== this.targetKey },
    galleryPhotos() { return this.attachments.filter(item => item.kind === 'photo' && this.photoURLs[item.id]).map(item => ({ ...item, url: this.photoURLs[item.id] })) },
    previewHeaders() { return [...new Set([this.draft.config.xColumn, ...this.draft.config.yColumns])].filter(column => this.draft.headers.includes(column)) }
  },
  watch: {
    targetKey() {
      this.openFirstRequest = null
      this.closeChart()
      this.draftController?.abort()
      this.parsing = false
      this.editing = false
      // A missed parent guard must not silently destroy the old target's draft.
      this.loadAttachments()
    },
    busy: { immediate: true, handler(value) { this.$emit('busy', !!value) } },
    pending: { immediate: true, handler(value) { this.$emit('dirty', !!value) } },
    'draft.config.xColumn'(column) {
      if (this.draft?.config) this.draft.config.yColumns = this.draft.config.yColumns.filter(value => value !== column)
    }
  },
  mounted() {
    this.loadAttachments()
    window.addEventListener('beforeunload', this.beforeUnload)
  },
  beforeUnmount() {
    this.disposed = true
    for (const key of ['loadController', 'chartController', 'draftController', 'mutationController', 'downloadController']) this[key]?.abort()
    this.clearPhotos()
    this.clearDraft()
    this.closeChart()
    if (typeof window !== 'undefined') window.removeEventListener('beforeunload', this.beforeUnload)
    this.$emit('busy', false)
    this.$emit('dirty', false)
  },
  methods: {
    controller(key) {
      this[key]?.abort()
      this[key] = markRaw(new AbortController())
      return this[key]
    },
    hasPending() { return !!this.draft || this.busy },
    beforeUnload(event) {
      if (!this.hasPending()) return
      event.preventDefault()
      event.returnValue = ''
    },
    confirmDiscard() {
      if (this.saving) return false
      if (this.draft && !globalThis.confirm('捨棄尚未儲存的附件編輯？')) return false
      this.draftController?.abort()
      this.parsing = false
      this.editing = false
      this.clearDraft()
      return !this.downloading
    },
    restoreFocus(key) {
      if (this[key]?.isConnected) this[key].focus()
      this[key] = null
    },
    clearPhotos() {
      this.selectedPhoto = null
      for (const url of Object.values(this.photoURLs)) URL.revokeObjectURL(url)
      this.photoURLs = {}
      this.photoErrors = {}
    },
    async loadAttachments() {
      const controller = this.controller('loadController')
      const target = this.target
      this.loading = true
      this.error = ''
      this.attachments = []
      this.clearPhotos()
      try {
        const result = await gisAttachmentApi.list(target, controller.signal)
        if (this.disposed || controller.signal.aborted || this.loadController !== controller) return
        this.attachments = result.attachments
        for (const item of this.attachments.filter(item => item.kind === 'photo')) this.loadPhoto(target, item, controller)
        this.loading = false
        if (this.openFirstRequest?.key === this.targetKey) await this.openFirst(this.openFirstRequest.kind)
      } catch (error) {
        if (!aborted(error) && !controller.signal.aborted && !this.disposed) this.error = message(error)
      } finally {
        if (this.loadController === controller) this.loading = false
      }
    },
    async loadPhoto(target, item, controller) {
      try {
        const blob = await gisAttachmentApi.file(target, item, controller.signal)
        if (this.disposed || controller.signal.aborted || this.loadController !== controller) return
        this.photoURLs[item.id] = URL.createObjectURL(blob)
        if (this.openFirstRequest?.kind === 'photo' && this.openFirstRequest.key === this.targetKey) this.openFirst('photo')
      } catch (error) {
        if (!aborted(error) && !controller.signal.aborted && !this.disposed) this.photoErrors[item.id] = message(error)
      }
    },
    openItem(item) {
      if (item.kind === 'chart') return this.openChart(item)
      this.selectedPhoto = this.galleryPhotos.find(photo => photo.id === item.id) || null
    },
    async openFirst(kind = 'any') {
      if (this.disposed || this.hasPending()) { this.openFirstRequest = null; return false }
      if (this.loading) {
        this.openFirstRequest = { kind, key: this.targetKey }
        return false
      }
      if (kind === 'any') kind = this.attachments.some(item => item.kind === 'photo') ? 'photo' : 'chart'
      const item = this.attachments.find(item => item.kind === kind)
      if (!item) { this.openFirstRequest = null; return false }
      if (kind === 'photo' && !this.photoURLs[item.id]) {
        this.openFirstRequest = { kind, key: this.targetKey }
        return false
      }
      this.openFirstRequest = null
      await this.openItem(item)
      return true
    },
    async openChart(item) {
      this.closeChart()
      const controller = this.controller('chartController')
      this.chartFocus = typeof document !== 'undefined' ? document.activeElement : null
      this.selectedChart = item
      this.chartLoading = true
      this.chartError = ''
      const target = this.target
      await this.$nextTick()
      if (controller.signal.aborted || this.disposed) return
      this.$refs.chartDialog?.showModal()
      this.$refs.chartClose?.focus()
      try {
        const body = await gisAttachmentApi.chart(target, item.id, controller.signal)
        if (!controller.signal.aborted && !this.disposed) this.chartBody = body
      } catch (error) {
        if (!aborted(error) && !controller.signal.aborted && !this.disposed) this.chartError = message(error)
      } finally {
        if (this.chartController === controller) this.chartLoading = false
      }
    },
    closeChart() {
      this.chartController?.abort()
      if (this.$refs.chartDialog?.open) this.$refs.chartDialog.close()
      this.selectedChart = null
      this.chartBody = null
      this.chartLoading = false
      this.restoreFocus('chartFocus')
    },
    nativeChartClose() {
      if (!this.$refs.chartDialog?.open) this.closeChart()
    },
    async showDraft(draft) {
      this.closeChart()
      this.draftFocus = typeof document !== 'undefined' ? document.activeElement : null
      this.draft = draft
      this.error = ''
      await this.$nextTick()
      if (this.disposed || !this.draft) return
      this.$refs.draftDialog?.showModal()
      this.$refs.draftName?.focus()
    },
    async beginAdd(kind) {
      if (!this.canEdit || this.busy || (this.draft && !this.confirmDiscard())) return
      await this.showDraft({ target: this.target, kind, item: null, file: null, photoURL: '', name: '', description: '', headers: [], rows: [], rowCount: 0,
        config: { xColumn: '', yColumns: [], xType: 'datetime', timeFormat: 'auto', unit: '' } })
    },
    async beginEdit(item) {
      if (!this.canEdit || this.busy || (this.draft && !this.confirmDiscard())) return
      const controller = this.controller('draftController')
      const target = this.target
      this.editing = true
      this.error = ''
      try {
        const body = item.kind === 'chart' ? await gisAttachmentApi.chart(target, item.id, controller.signal) : null
        if (controller.signal.aborted || this.disposed || keyOf(target) !== this.targetKey) return
        await this.showDraft({ target, item: { ...item }, kind: item.kind, name: item.name, description: item.description || '',
          file: null, photoURL: this.photoURLs[item.id] || '', headers: body?.headers || [], rows: [], rowCount: body?.rowCount || 0,
          config: body ? { ...body.config, yColumns: [...body.config.yColumns] } : null })
      } catch (error) {
        if (!aborted(error) && !controller.signal.aborted && !this.disposed) {
          this.error = message(error)
          this.chartError = this.error
        }
      } finally {
        if (this.draftController === controller) this.editing = false
      }
    },
    async editGalleryPhoto(photo) {
      this.selectedPhoto = null
      await this.$nextTick()
      return this.beginEdit(this.attachments.find(item => item.id === photo.id) || photo)
    },
    async selectFile(event) {
      const file = event.target.files?.[0]
      const draft = this.draft
      if (!file || !draft || !this.canEdit || this.saving || this.draftStale) return
      const controller = this.controller('draftController')
      this.error = ''
      this.parsing = true
      draft.file = null
      if (draft.photoURL && !draft.item) URL.revokeObjectURL(draft.photoURL)
      draft.photoURL = ''
      draft.headers = []
      draft.rows = []
      try {
        if (file.size > 10 * 1024 * 1024 || !file.size) throw new Error('檔案不可為空且須小於或等於 10 MiB')
        if (draft.kind === 'chart') {
          const parsed = await parseAttachmentCSV(file, controller.signal)
          if (controller.signal.aborted || this.disposed || this.draft !== draft) return
          Object.assign(draft, parsed)
          draft.config.xColumn = parsed.headers[0]
          draft.config.yColumns = parsed.headers.slice(1, 2)
        } else {
          if (!/^image\/(jpeg|png|webp|gif)$/.test(file.type)) throw new Error('請選擇 JPEG、PNG、WebP 或 GIF 照片')
          draft.photoURL = URL.createObjectURL(file)
        }
        if (controller.signal.aborted || this.disposed) return
        draft.file = file
        if (!draft.name) draft.name = file.name.replace(/\.[^.]+$/, '').slice(0, 200)
      } catch (error) {
        if (!aborted(error) && !controller.signal.aborted && !this.disposed) this.error = message(error)
      } finally {
        if (this.draftController === controller) this.parsing = false
      }
    },
    clearDraft() {
      if (this.draft?.photoURL && !this.draft.item) URL.revokeObjectURL(this.draft.photoURL)
      this.draft = null
      if (this.$refs.draftDialog?.open) this.$refs.draftDialog.close()
      this.restoreFocus('draftFocus')
    },
    async reopenDraft() {
      if (!this.draft || this.disposed || this.$refs.draftDialog?.open) return
      if (!this.confirmDiscard()) {
        await this.$nextTick()
        if (this.draft && !this.$refs.draftDialog?.open) this.$refs.draftDialog?.showModal()
      }
    },
    async saveDraft() {
      const draft = this.draft
      if (!draft || !this.canEdit || this.busy || this.draftStale) return
      const controller = this.controller('mutationController')
      this.error = ''
      try {
        if (!draft.name.trim() || draft.name.length > 200) throw new Error('請填寫 1 至 200 字元的標題')
        if (draft.description.length > 4000) throw new Error('敘述最多 4000 字元')
        const payload = { name: draft.name.trim(), description: draft.description }
        if (draft.kind === 'chart') payload.config = validateAttachmentConfig(draft.config, draft.headers)
        this.saving = true
        if (draft.item) await gisAttachmentApi.update(draft.target, draft.item, payload, controller.signal)
        else await gisAttachmentApi.upload(draft.target, { ...payload, file: draft.file, kind: draft.kind }, controller.signal)
        if (this.disposed || controller.signal.aborted) return
        this.clearDraft()
        this.$emit('changed')
        await this.loadAttachments()
      } catch (error) {
        if (!aborted(error) && !this.disposed) this.error = message(error)
      } finally {
        if (this.mutationController === controller) this.saving = false
      }
    },
    async removeItem(item) {
      if (!this.canEdit || this.busy || !globalThis.confirm(`確定移除「${item.name}」附件？`)) return
      const controller = this.controller('mutationController')
      const target = this.target
      this.saving = true
      this.error = ''
      try {
        await gisAttachmentApi.remove(target, item, controller.signal)
        if (this.disposed || controller.signal.aborted) return
        this.$emit('changed')
        await this.loadAttachments()
      } catch (error) {
        if (!aborted(error) && !this.disposed) this.error = message(error)
      } finally { if (this.mutationController === controller) this.saving = false }
    },
    async downloadCSV(item) {
      if (this.shareToken || this.busy || item.kind !== 'chart') return
      const controller = this.controller('downloadController')
      const target = this.target
      this.downloading = true
      this.error = ''
      try {
        const blob = await gisAttachmentApi.file(target, item, controller.signal)
        if (this.disposed || controller.signal.aborted || keyOf(target) !== this.targetKey) return
        const url = URL.createObjectURL(blob)
        try {
          const link = document.createElement('a')
          link.href = url
          link.download = (item.originalName || `${item.name}.csv`).replace(/[\r\n/\\]/g, '_')
          document.body.appendChild(link)
          link.click()
          link.remove()
        } finally { setTimeout(() => URL.revokeObjectURL(url), 1000) }
      } catch (error) {
        if (!aborted(error) && !controller.signal.aborted && !this.disposed) this.error = message(error)
      } finally { if (this.downloadController === controller) this.downloading = false }
    }
  }
}
</script>

<style scoped>
.attachment-panel { --attachment-bg: var(--gis-bg, #fff); --attachment-soft: var(--gis-soft, #f8fafc); --attachment-text: var(--gis-text, #1f2937); --attachment-muted: var(--gis-muted, #64748b); --attachment-line: var(--gis-line, #e2e8f0); --attachment-control: var(--gis-control-line, #7b8799); min-width: 0; color: var(--attachment-text); font-size: 13px; letter-spacing: 0; }
.attachment-dark { --attachment-bg: var(--gis-bg, #1e293b); --attachment-soft: var(--gis-soft, #0f172a); --attachment-text: var(--gis-text, #f1f5f9); --attachment-muted: var(--gis-muted, #cbd5e1); --attachment-line: var(--gis-line, #475569); --attachment-control: var(--gis-control-line, #94a3b8); }
header, .actions, footer { display: flex; align-items: center; gap: 8px; }
header { justify-content: space-between; min-width: 0; }
header strong { min-width: 0; font-size: 13px; overflow-wrap: anywhere; }
.panel-heading { margin-bottom: 8px; }
.panel-heading span { font-size: 12px; font-weight: 400; color: var(--attachment-muted); }
.actions { flex-shrink: 0; gap: 4px; }
button { display: inline-flex; flex-shrink: 0; align-items: center; justify-content: center; gap: 6px; width: 32px; height: 32px; padding: 0; color: inherit; background: var(--attachment-bg); border: 1px solid var(--attachment-control); border-radius: 4px; cursor: pointer; font-size: 13px; }
button:hover:not(:disabled) { background: var(--attachment-soft); }
button:disabled { cursor: default; opacity: .5; }
button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, .csv-preview:focus-visible { outline: 2px solid #0d9488; outline-offset: 2px; }
p { margin: 8px 0; line-height: 1.6; overflow-wrap: anywhere; }
.muted { color: var(--attachment-muted); font-size: 12px; }
.error { color: #b91c1c; }
.attachment-dark .error { color: #fca5a5; }
.attachment-list { list-style: none; padding: 0; margin: 0; }
.attachment-list > li { padding: 8px 0; border-bottom: 1px solid var(--attachment-line); }
.attachment-open { justify-content: flex-start; width: 100%; height: auto; min-height: 36px; padding: 4px; text-align: left; border: 0; }
.attachment-open svg { flex-shrink: 0; }
.item-name { min-width: 0; overflow-wrap: anywhere; }
.attachment-open:has(img), .attachment-open:has(.photo-state) { display: grid; grid-template-columns: 64px minmax(0, 1fr); gap: 8px; }
.attachment-open img, .photo-state { display: block; width: 64px; height: 48px; object-fit: contain; border-radius: 4px; background: var(--attachment-soft); }
.photo-state { display: grid; place-items: center; font-size: 12px; overflow: hidden; }
.description { white-space: pre-wrap; overflow-wrap: anywhere; }
.item-actions { justify-content: flex-end; margin-top: 4px; }
dialog { box-sizing: border-box; max-width: calc(100vw - 24px); max-height: calc(100dvh - 24px); margin: auto; padding: 16px; border: 1px solid var(--attachment-line); border-radius: 8px; color: var(--attachment-text); background: var(--attachment-bg); font-size: 13px; overflow: auto; }
dialog::backdrop { background: #0009; }
dialog header { margin-bottom: 12px; }
.chart-dialog { width: min(1100px, calc(100vw - 24px)); }
.chart-stage { height: min(56dvh, 560px); min-height: 240px; width: 100%; min-width: 0; }
.warnings { color: var(--attachment-muted); padding-left: 20px; font-size: 12px; overflow-wrap: anywhere; }
.draft-dialog { width: min(640px, calc(100vw - 24px)); }
fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.field { display: grid; gap: 4px; min-width: 0; margin: 8px 0; color: var(--attachment-muted); font-size: 12px; }
input:not([type=checkbox]), select, textarea { box-sizing: border-box; min-width: 0; width: 100%; padding: 6px 8px; color: var(--attachment-text); background: var(--attachment-bg); border: 1px solid var(--attachment-control); border-radius: 4px; font: inherit; font-size: 13px; }
input:not([type=checkbox]), select { min-height: 34px; }
input[type=file] { padding: 6px 0; border: 0; }
textarea { resize: vertical; max-height: 180px; }
.config-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 12px; }
.series-fields { margin: 8px 0; }
.series-fields legend { color: var(--attachment-muted); font-size: 12px; margin-bottom: 6px; }
.series-fields label { display: inline-flex; align-items: start; gap: 6px; margin: 4px 12px 4px 0; max-width: 100%; overflow-wrap: anywhere; }
.series-fields input { margin-top: 3px; flex-shrink: 0; }
.csv-preview { max-width: 100%; max-height: 180px; overflow: auto; border: 1px solid var(--attachment-line); }
table { width: 100%; border-collapse: collapse; font-size: 12px; }
th, td { max-width: 240px; padding: 6px 8px; text-align: left; border-bottom: 1px solid var(--attachment-line); overflow-wrap: anywhere; }
th { font-weight: 600; background: var(--attachment-soft); }
.draft-photo { width: 100%; height: 180px; object-fit: contain; background: var(--attachment-soft); }
footer { justify-content: flex-end; flex-wrap: wrap; margin-top: 16px; }
footer button { width: auto; height: auto; min-height: 34px; padding: 6px 12px; }
footer button[type=submit] { color: #fff; background: #0f766e; border-color: #0f766e; }
@media (max-width: 480px) { dialog { padding: 12px; } .config-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
