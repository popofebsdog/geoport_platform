<template>
  <dialog ref="dialog" class="warning-manager" :class="{ 'warning-dark': dark }" aria-labelledby="warning-manager-title"
    @cancel.prevent="closePanel" @click="backdropClose" @close="nativeClose">
    <header class="wm-header">
      <div class="wm-grow"><h2 id="warning-manager-title">地區警戒管理</h2><p>{{ targetName }} · {{ targetCode }}</p></div>
      <span class="wm-muted">{{ permissions.edit ? (permissions.publish ? '管理員' : '編輯者') : '唯讀' }}</span>
      <button type="button" class="wm-icon" title="關閉" aria-label="關閉地區警戒管理" @click="closePanel"><X :size="18" /></button>
    </header>
    <div class="wm-tabs" role="tablist" aria-label="警戒管理">
      <button v-for="(tab, index) in tabs" :id="`wm-tab-${tab.key}`" :key="tab.key" type="button" role="tab"
        :aria-selected="activeTab === tab.key" :tabindex="activeTab === tab.key ? 0 : -1" :aria-controls="`wm-panel-${tab.key}`"
        @click="activeTab = tab.key" @keydown="tabKey($event, index)">{{ tab.label }}</button>
    </div>
    <div class="wm-body">
      <p v-if="stale" role="alert" class="wm-error">地區已切換，原草稿已保留。<button type="button" @click="switchRegion">載入新地區</button></p>
      <p v-if="error" role="alert" class="wm-error">{{ error }}</p>
      <p v-if="notice" role="status" class="wm-notice">{{ notice }}</p>
      <p v-if="loading" role="status">載入地區設定中…</p>
      <div v-else-if="!loaded" class="wm-actions"><span>無法載入地區設定</span><button type="button" @click="loadRegion"><RefreshCw :size="16" />重試</button></div>
      <template v-else>
        <section v-show="activeTab === 'rules'" id="wm-panel-rules" role="tabpanel" aria-labelledby="wm-tab-rules">
          <WarningRulesTab :rules="draft.rules" :disabled="!permissions.edit || busy || stale" :legacy-thresholds="legacyThresholds" @import-legacy="importLegacy" />
        </section>
        <section v-show="activeTab === 'sources'" id="wm-panel-sources" role="tabpanel" aria-labelledby="wm-tab-sources">
          <WarningSourcesTab :sources="draft.sources" :disabled="!permissions.edit || busy || stale" :monitoring="monitoring" :tests="sourceTests" @test="testSource" />
        </section>
      </template>
      <section v-show="activeTab === 'layers'" id="wm-panel-layers" role="tabpanel" aria-labelledby="wm-tab-layers">
        <WarningLayersTab v-if="targetId" ref="layers" :region-id="targetId" :can-edit="permissions.edit && !stale" :can-publish="permissions.publish && !stale"
          @changed="$emit('layers-updated')" />
      </section>
      <template v-if="loaded && activeTab !== 'layers'">
        <div class="wm-summary"><span>草稿修訂 {{ revision }}{{ dirty ? ' · 尚未儲存' : '' }}</span><span>{{ publishedVersion ? `已發佈 v${publishedVersion}` : '尚未發佈' }}</span></div>
        <ul v-if="validation.length" class="wm-error" aria-label="設定驗證"><li v-for="message in validation" :key="message">{{ message }}</li></ul>
        <fieldset v-if="permissions.edit" :disabled="busy || stale" class="wm-save">
          <label>變更原因<input v-model="reason" type="text" maxlength="1000" autocomplete="off" /></label>
          <div class="wm-actions">
            <button type="button" :disabled="validation.length > 0 || !reason.trim()" @click="saveSettings"><Save :size="16" />儲存草稿</button>
            <button type="button" :disabled="validation.length > 0" @click="trialSettings"><FlaskConical :size="16" />歷史試算</button>
            <button v-if="permissions.publish" type="button" class="wm-primary" :disabled="dirty || validation.length > 0 || !reason.trim() || !trialCurrent" @click="publishSettings"><Check :size="16" />發佈</button>
            <button type="button" title="重新載入設定" aria-label="重新載入設定" @click="reloadSettings"><RefreshCw :size="16" /></button>
          </div>
        </fieldset>
        <details v-if="trialResult" class="wm-history" open><summary>歷史試算結果</summary><pre>{{ JSON.stringify(trialResult, null, 2) }}</pre></details>
        <details class="wm-history" @toggle="historyOpen">
          <summary>版本紀錄 <span class="wm-muted">{{ versions.length }}</span></summary>
          <p v-if="!versions.length" class="wm-muted">尚無已發佈版本</p>
          <ol class="wm-version-list"><li v-for="version in versions" :key="version.version">
            <div class="wm-grow"><strong>v{{ version.version }}</strong> · {{ version.action }}<p>{{ version.reason }}</p><small>{{ version.createdAt }} · {{ version.actorId }}</small></div>
            <button type="button" :disabled="busy" @click="viewVersion(version.version)">檢視</button>
            <button v-if="permissions.publish" type="button" :disabled="busy || stale || dirty || !reason.trim()" @click="rollbackSettings(version.version)"><RotateCcw :size="16" />回復</button>
          </li></ol>
          <pre v-if="versionDetail">{{ JSON.stringify(versionDetail, null, 2) }}</pre>
        </details>
      </template>
    </div>
    <footer class="wm-footer"><span role="status">{{ busy ? '處理中…' : (dirty ? '草稿尚未儲存' : ' ') }}</span><button type="button" @click="closePanel">關閉</button></footer>
  </dialog>
</template>

<script>
import { X, Save, FlaskConical, Check, RefreshCw, RotateCcw } from '@lucide/vue'
import WarningRulesTab from './WarningRulesTab.vue'
import WarningSourcesTab from './WarningSourcesTab.vue'
import WarningLayersTab from './WarningLayersTab.vue'
import { warningManagementApi as api, createDefaultWarningConfig, validateWarningConfig, warningPermissions, importRainfallDraft, managementError } from '@/services/warningManagementApi.js'

export default {
  name: 'RegionManagePanel',
  components: { X, Save, FlaskConical, Check, RefreshCw, RotateCcw, WarningRulesTab, WarningSourcesTab, WarningLayersTab },
  inject: { injectedDark: { from: 'isDarkMode', default: false }, injectedCanEdit: { from: 'canEdit', default: false }, injectedUser: { from: 'currentUser', default: null } },
  props: { regionId: { type: String, required: true }, regionCode: { type: String, default: '' }, regionName: { type: String, default: '' }, isDarkMode: { type: Boolean, default: undefined } },
  emits: ['close', 'layers-updated', 'settings-updated'], expose: ['confirmDiscard'],
  data() {
    let currentUser = null
    try { currentUser = JSON.parse(localStorage.getItem('authUser') || 'null') } catch { /* Invalid cached accounts cannot grant edits. */ }
    return { currentUser, activeTab: 'rules', tabs: [{ key: 'rules', label: '警戒規則' }, { key: 'sources', label: 'API介接' }, { key: 'layers', label: '常駐圖資' }],
      targetId: '', targetCode: '', targetName: '', draft: createDefaultWarningConfig(), baseline: '', revision: 0, publishedVersion: 0,
      reason: '', loading: false, loaded: false, stale: false, busy: false, error: '', notice: '', legacyThresholds: null,
      versions: [], versionDetail: null, trialResult: null, trialSignature: '', sourceTests: {}, monitoring: { sources: {} }, controller: null, epoch: 0 }
  },
  computed: {
    dark() { return this.isDarkMode ?? this.injectedDark },
    permissions() { return warningPermissions(this.injectedCanEdit, this.injectedUser || this.currentUser) },
    dirty() { return this.loaded && JSON.stringify(this.draft) !== this.baseline },
    validation() { return validateWarningConfig(this.draft) },
    trialCurrent() { return this.trialSignature === JSON.stringify(this.draft) }
  },
  watch: { regionId() { this.switchRegion() } },
  mounted() {
    this.$refs.dialog.showModal(); this.loadRegion()
    window.addEventListener('beforeunload', this.beforeUnload); window.addEventListener('storage', this.refreshAccount)
  },
  beforeUnmount() {
    this.controller?.abort(); this.epoch++
    if (typeof window !== 'undefined') { window.removeEventListener('beforeunload', this.beforeUnload); window.removeEventListener('storage', this.refreshAccount) }
  },
  methods: {
    refreshAccount() { try { this.currentUser = JSON.parse(localStorage.getItem('authUser') || 'null') } catch { this.currentUser = null } },
    pending() { return this.dirty || !!this.reason || this.busy || this.$refs.layers?.hasPending() },
    beforeUnload(event) { if (this.pending()) { event.preventDefault(); event.returnValue = '' } },
    confirmDiscard() {
      if (this.busy || this.$refs.layers?.busy) return false
      if (this.pending() && !globalThis.confirm('尚有未儲存的變更，確定捨棄？')) return false
      if (this.baseline) this.draft = JSON.parse(this.baseline)
      this.reason = ''; this.$refs.layers?.discard(); return true
    },
    closePanel() { if (this.confirmDiscard()) { this.controller?.abort(); this.epoch++; this.$emit('close') } },
    backdropClose(event) { if (event.target === this.$refs.dialog) { const rect = event.target.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) this.closePanel() } },
    nativeClose() { if (!this.$refs.dialog.open) { this.$refs.dialog.showModal(); this.closePanel() } },
    tabKey(event, index) {
      let next
      if (event.key === 'ArrowRight') next = (index + 1) % this.tabs.length
      if (event.key === 'ArrowLeft') next = (index + this.tabs.length - 1) % this.tabs.length
      if (event.key === 'Home') next = 0
      if (event.key === 'End') next = this.tabs.length - 1
      if (next === undefined) return
      event.preventDefault(); this.activeTab = this.tabs[next].key
      this.$nextTick(() => document.getElementById(`wm-tab-${this.activeTab}`)?.focus())
    },
    async switchRegion() {
      this.controller?.abort(); this.epoch++; this.busy = false; this.$refs.layers?.cancelRequests()
      if (this.regionId === this.targetId && this.loaded) { this.stale = false; this.controller = new AbortController(); return }
      if (this.regionId !== this.targetId && !this.confirmDiscard()) { this.stale = true; return }
      await this.loadRegion()
    },
    async reloadSettings() { if (this.confirmDiscard()) await this.loadRegion() },
    hydrate(data) {
      this.draft = structuredClone(data.draft || data.published || createDefaultWarningConfig())
      this.baseline = JSON.stringify(this.draft); this.revision = data.revision; this.publishedVersion = data.publishedVersion || 0; this.loaded = true
    },
    async loadRegion() {
      this.controller?.abort(); this.controller = new AbortController()
      const epoch = ++this.epoch, signal = this.controller.signal, id = this.regionId
      this.targetId = id; this.targetCode = this.regionCode; this.targetName = this.regionName
      this.loading = true; this.loaded = false; this.stale = false; this.error = ''; this.notice = ''; this.reason = ''
      this.versions = []; this.versionDetail = null; this.trialResult = null; this.trialSignature = ''; this.sourceTests = {}; this.monitoring = { sources: {} }; this.legacyThresholds = null
      try {
        const data = await api.getSettings(id, signal)
        if (epoch !== this.epoch || signal.aborted) return
        this.hydrate(data)
        try { const saved = JSON.parse(localStorage.getItem(`rainfall_thresholds_${id}`) || 'null'); if (saved) { importRainfallDraft(this.draft, saved); this.legacyThresholds = saved } } catch { /* Optional legacy values never replace server settings. */ }
        const results = await Promise.allSettled([api.versions(id, signal), api.monitoring(id, signal)])
        if (epoch !== this.epoch || signal.aborted) return
        if (results[0].status === 'fulfilled') this.versions = results[0].value.versions || []
        if (results[1].status === 'fulfilled') this.monitoring = results[1].value
        if (results.some(result => result.status === 'rejected')) this.notice = '部分版本紀錄或監測狀態尚無法載入。'
      } catch (error) { if (epoch === this.epoch && !signal.aborted) this.error = managementError(error) }
      finally { if (epoch === this.epoch) this.loading = false }
    },
    importLegacy() {
      if (!this.permissions.edit || this.busy || this.stale || !this.legacyThresholds) return
      this.draft = importRainfallDraft(this.draft, this.legacyThresholds); this.notice = '雨量門檻已帶入未儲存草稿。'; this.legacyThresholds = null
    },
    async operate(action, clearNotice = true) {
      if (this.busy || this.stale || !this.loaded) return
      const epoch = this.epoch, signal = this.controller?.signal
      this.busy = true; this.error = ''; if (clearNotice) this.notice = ''
      try { const result = await action(signal); if (epoch !== this.epoch || signal?.aborted) return; return result }
      catch (error) { if (epoch === this.epoch && !signal?.aborted) this.error = managementError(error) }
      finally { if (epoch === this.epoch) this.busy = false }
    },
    async saveSettings() {
      if (!this.permissions.edit || this.validation.length || !this.reason.trim()) return
      const result = await this.operate(signal => api.saveSettings(this.targetId, this.revision, JSON.parse(JSON.stringify(this.draft)), this.reason.trim(), signal))
      if (!result) return
      this.hydrate(result); this.reason = ''; this.notice = '草稿已儲存，尚未發佈。'; this.$emit('settings-updated')
    },
    async trialSettings() {
      if (!this.permissions.edit || this.validation.length) return
      const signature = JSON.stringify(this.draft)
      const result = await this.operate(signal => api.trial(this.targetId, this.revision, JSON.parse(signature), signal))
      if (result) { this.trialResult = result; this.trialSignature = signature; this.notice = '歷史試算完成，未變更正式警戒。' }
    },
    async publishSettings() {
      if (!this.permissions.publish || this.dirty || !this.trialCurrent || this.validation.length || !this.reason.trim()) return
      if (!globalThis.confirm('確定發佈此地區的警戒規則與 API 設定？')) return
      const result = await this.operate(signal => api.publish(this.targetId, this.revision, this.reason.trim(), signal))
      if (result) { this.hydrate(result); this.reason = ''; this.notice = '設定已正式發佈。'; this.$emit('settings-updated'); await this.loadVersions() }
    },
    async rollbackSettings(version) {
      if (!this.permissions.publish || this.dirty || !this.reason.trim()) return
      if (!globalThis.confirm(`確定以 v${version} 建立新的已發佈版本？`)) return
      const result = await this.operate(signal => api.rollback(this.targetId, this.revision, version, this.reason.trim(), signal))
      if (result) { this.hydrate(result); this.reason = ''; this.trialSignature = ''; this.trialResult = null; this.notice = '已建立回復版本。'; this.$emit('settings-updated'); await this.loadVersions() }
    },
    async testSource(kind) {
      if (!this.permissions.edit) return
      const probeConfig = createDefaultWarningConfig()
      probeConfig.sources[kind] = this.draft.sources[kind]
      const errors = validateWarningConfig(probeConfig)
      if (errors.length) { this.error = errors.join(' '); return }
      const result = await this.operate(signal => api.testSource(this.targetId, kind, JSON.parse(JSON.stringify(this.draft.sources[kind])), signal))
      if (result) this.sourceTests = { ...this.sourceTests, [kind]: result }
    },
    async loadVersions() { const result = await this.operate(signal => api.versions(this.targetId, signal), false); if (result) this.versions = result.versions || [] },
    historyOpen(event) { if (event.target.open && !this.busy) this.loadVersions() },
    async viewVersion(version) { const result = await this.operate(signal => api.version(this.targetId, version, signal)); if (result) this.versionDetail = result }
  }
}
</script>

<style>
.warning-manager{--wm-bg:#fff;--wm-field:#fff;--wm-text:#20252b;--wm-muted:#59636e;--wm-line:#d2d7dc;--wm-hover:#eef2f4;--wm-accent:#087d72;--wm-error:#b42318;box-sizing:border-box;width:min(880px,calc(100% - 24px));max-width:calc(100% - 24px);height:min(840px,calc(100dvh - 32px));max-height:calc(100dvh - 32px);padding:0;border:1px solid var(--wm-line);border-radius:8px;background:var(--wm-bg);color:var(--wm-text);font-family:inherit;font-size:14px;line-height:20px;letter-spacing:0;overflow:hidden}
.warning-manager[open]{display:flex;flex-direction:column}.warning-manager::backdrop{background:#0008}.warning-dark{--wm-bg:#181818;--wm-field:#272727;--wm-text:#f0f1f2;--wm-muted:#b7bec5;--wm-line:#4b5055;--wm-hover:#313131;--wm-accent:#66d4c4;--wm-error:#ffa89e;color-scheme:dark}
.warning-manager *{box-sizing:border-box;min-width:0;letter-spacing:0}.wm-header,.wm-footer{display:flex;align-items:center;gap:12px;padding:12px 16px;flex-shrink:0}.wm-header{border-bottom:1px solid var(--wm-line)}.wm-header h2{margin:0;font-size:16px;line-height:24px;font-weight:600}.wm-header p,.wm-version-list p{margin:0;overflow-wrap:anywhere}.wm-header p{font-size:12px;color:var(--wm-muted)}.wm-grow{flex:1;min-width:0}.wm-muted{color:var(--wm-muted)}.wm-tabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border-bottom:1px solid var(--wm-line);padding:0 16px;flex-shrink:0}.wm-tabs button{border:0;border-bottom:2px solid transparent;border-radius:0;min-height:44px;padding:8px 4px;background:transparent;justify-content:center}.wm-tabs button[aria-selected=true]{border-bottom-color:var(--wm-accent);color:var(--wm-accent);font-weight:600}.wm-body{flex:1;overflow:auto;padding:0 16px 16px;overscroll-behavior:contain}.wm-footer{justify-content:space-between;border-top:1px solid var(--wm-line);color:var(--wm-muted)}
.warning-manager button{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:36px;padding:8px 12px;border:1px solid var(--wm-line);border-radius:4px;background:var(--wm-bg);color:inherit;font:inherit;font-weight:500;white-space:normal;overflow-wrap:anywhere;cursor:pointer}.warning-manager button:hover:not(:disabled){background:var(--wm-hover)}.warning-manager button:disabled{opacity:.45;cursor:default}.warning-manager :focus-visible{outline:2px solid var(--wm-accent);outline-offset:2px}.warning-manager .wm-icon{width:36px;padding:8px;flex-shrink:0}.warning-manager .wm-primary{color:var(--wm-bg);background:var(--wm-accent);border-color:var(--wm-accent)}.warning-manager .wm-primary:hover:not(:disabled){filter:brightness(.9);background:var(--wm-accent)}
.wm-section{padding:16px 0;border-bottom:1px solid var(--wm-line)}.wm-section h3{font-size:14px;line-height:20px;font-weight:600;margin:0}.wm-section-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}.wm-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 16px}.wm-grid .wm-full{grid-column:1/-1}.warning-manager label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--wm-muted)}.warning-manager .wm-check{flex-direction:row;align-items:center;gap:8px;min-height:32px;color:var(--wm-text)}.warning-manager input:not([type=checkbox]):not([type=range]):not([type=color]),.warning-manager select,.warning-manager textarea{width:100%;min-height:36px;border:1px solid var(--wm-line);border-radius:4px;background:var(--wm-field);color:var(--wm-text);padding:8px;font:inherit;font-size:14px;line-height:20px}.warning-manager input[type=checkbox]{width:16px;height:16px;accent-color:var(--wm-accent);flex-shrink:0}.warning-manager input[type=range]{width:100%;accent-color:var(--wm-accent)}.warning-manager input[type=color]{width:48px;height:36px;background:var(--wm-field);border:1px solid var(--wm-line)}.warning-manager input[type=file]{max-width:100%;font-size:12px}.warning-manager fieldset{border:0;padding:0;margin:0}.wm-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:12px}.wm-summary{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;font-size:12px;color:var(--wm-muted);padding:16px 0 12px}.wm-error{color:var(--wm-error);overflow-wrap:anywhere}.wm-notice{color:var(--wm-accent);overflow-wrap:anywhere}.wm-history{border-top:1px solid var(--wm-line);margin-top:16px;padding-top:12px}.wm-history summary{cursor:pointer;min-height:32px;font-weight:600}.wm-version-list{list-style:none;margin:0;padding:0}.wm-version-list li{display:flex;align-items:center;flex-wrap:wrap;gap:8px;border-bottom:1px solid var(--wm-line);padding:12px 0}.wm-version-list small{color:var(--wm-muted);overflow-wrap:anywhere}.warning-manager pre{max-height:240px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;line-height:20px;background:var(--wm-hover);padding:12px}.wm-data{display:grid;grid-template-columns:1fr 1fr;gap:4px 12px;margin:12px 0;font-size:12px}.wm-data dt{color:var(--wm-muted)}.wm-data dd{margin:0;overflow-wrap:anywhere}
@media(max-width:520px){.warning-manager{width:calc(100% - 16px);max-width:calc(100% - 16px);height:calc(100dvh - 16px);max-height:calc(100dvh - 16px)}.wm-header,.wm-footer{padding:12px;gap:8px}.wm-body{padding:0 12px 12px}.wm-tabs{padding:0 8px}.wm-grid{grid-template-columns:minmax(0,1fr)}.wm-version-list .wm-grow{flex-basis:100%}.wm-header>.wm-muted{font-size:12px}.wm-data{grid-template-columns:minmax(0,1fr)}.wm-data dd{margin-bottom:4px}}
</style>
