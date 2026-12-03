<template>
  <dialog ref="dialog" class="coordinate-entry" :class="{ dark: isDarkMode }" aria-label="輸入座標"
    :aria-busy="busy" @cancel.prevent="requestClose" @close="onNativeClose">
    <header>
      <strong>輸入座標</strong>
      <span v-if="layerName" class="layer-name" :title="layerName">{{ layerName }}</span>
      <button ref="closeButton" type="button" class="icon-button" autofocus aria-label="關閉座標輸入"
        title="關閉座標輸入" :disabled="busy" @click="requestClose"><X :size="18" aria-hidden="true" /></button>
    </header>
    <form novalidate @submit.prevent="submit">
      <div class="form-body">
        <fieldset :disabled="busy">
          <legend class="sr-only">圖徵設定</legend>
          <div class="settings">
            <label>圖徵類型
              <select v-model="kind"><option value="Point">點</option><option value="LineString">線</option><option value="Polygon">多邊形</option></select>
            </label>
            <label>座標系統
              <select v-model="crs"><option value="EPSG:4326">EPSG:4326 經緯度</option><option value="EPSG:3826">EPSG:3826 TWD97</option></select>
            </label>
          </div>
          <label class="label-field">圖徵名稱<input v-model="label" type="text" maxlength="200" /></label>
        </fieldset>
        <fieldset class="input-modes" :disabled="busy">
          <legend class="sr-only">座標輸入方式</legend>
          <label :class="{ selected: mode === 'rows' }"><input v-model="mode" type="radio" value="rows" />逐列輸入</label>
          <label :class="{ selected: mode === 'paste' }"><input v-model="mode" type="radio" value="paste" />貼上座標</label>
        </fieldset>
        <fieldset v-if="mode === 'rows'" :disabled="busy" class="vertices">
          <legend class="sr-only">有序座標</legend>
          <div class="vertex-header"><span>序</span><span>{{ crs === 'EPSG:4326' ? 'X 經度' : 'X 東向 (m)' }}</span><span>{{ crs === 'EPSG:4326' ? 'Y 緯度' : 'Y 北向 (m)' }}</span><span /></div>
          <div v-for="(row, index) in rows" :key="index" class="vertex-row">
            <span class="row-number">{{ index + 1 }}</span>
            <input v-model="row.x" type="text" inputmode="decimal" :aria-label="`第 ${index + 1} 點 X`" autocomplete="off" />
            <input v-model="row.y" type="text" inputmode="decimal" :aria-label="`第 ${index + 1} 點 Y`" autocomplete="off" />
            <div class="row-actions">
              <button type="button" class="icon-button" :disabled="index === 0" :aria-label="`上移第 ${index + 1} 點`" title="上移" @click="moveRow(index, -1)"><ArrowUp :size="14" aria-hidden="true" /></button>
              <button type="button" class="icon-button" :disabled="index === rows.length - 1" :aria-label="`下移第 ${index + 1} 點`" title="下移" @click="moveRow(index, 1)"><ArrowDown :size="14" aria-hidden="true" /></button>
              <button type="button" class="icon-button" :disabled="rows.length === 1" :aria-label="`刪除第 ${index + 1} 點`" title="刪除" @click="removeRow(index)"><Trash2 :size="14" aria-hidden="true" /></button>
            </div>
          </div>
          <button type="button" class="add-row" :disabled="rows.length >= 1000 || kind === 'Point'" @click="addRow"><Plus :size="16" aria-hidden="true" />新增座標</button>
        </fieldset>
        <label v-else class="paste-field">X,Y 座標
          <textarea v-model="pasteText" :disabled="busy" rows="7" spellcheck="false" aria-label="CSV 或 Tab 座標"
            :placeholder="crs === 'EPSG:4326' ? 'X,Y\n121,24\n121.01,24.01' : 'X,Y\n250000,2700000\n250010,2700010'" />
        </label>
        <p v-if="validationError || serverError" class="error" role="alert">{{ validationError || serverError }}</p>
      </div>
      <footer>
        <span v-if="busy" role="status">座標處理中</span>
        <button type="button" :disabled="busy" @click="requestClose">取消</button>
        <button type="submit" class="primary" :disabled="busy"><Check :size="16" aria-hidden="true" />加入圖徵</button>
      </footer>
    </form>
  </dialog>
</template>

<script>
import Papa from 'papaparse'
import { X, Plus, Trash2, ArrowUp, ArrowDown, Check } from '@lucide/vue'
import { parseCoordinateText } from '@/services/gisGeometryApi.js'

export default {
  name: 'GISCoordinateEntry',
  components: { X, Plus, Trash2, ArrowUp, ArrowDown, Check },
  props: {
    busy: { type: Boolean, default: false },
    isDarkMode: { type: Boolean, default: false },
    layerName: { type: String, default: '' },
    serverError: { type: String, default: '' }
  },
  emits: ['submit', 'close'],
  expose: ['confirmDiscard'],
  data() {
    return { kind: 'Point', crs: 'EPSG:4326', label: '', mode: 'rows', rows: [{ x: '', y: '' }],
      pasteText: '', validationError: '', returnFocus: null, closing: false }
  },
  mounted() {
    this.returnFocus = this.$refs.dialog.ownerDocument.activeElement
    this.$refs.dialog.showModal()
    this.$refs.closeButton.focus()
  },
  beforeUnmount() {
    this.closing = true
    if (this.$refs.dialog.open) this.$refs.dialog.close()
    this.restoreFocus()
  },
  methods: {
    addRow() {
      if (!this.busy && this.kind !== 'Point' && this.rows.length < 1000) this.rows.push({ x: '', y: '' })
    },
    removeRow(index) {
      if (!this.busy && this.rows.length > 1 && index >= 0 && index < this.rows.length) this.rows.splice(index, 1)
    },
    moveRow(index, step) {
      const next = index + step
      if (this.busy || index < 0 || index >= this.rows.length || next < 0 || next >= this.rows.length) return
      const [row] = this.rows.splice(index, 1)
      this.rows.splice(next, 0, row)
    },
    submit() {
      if (this.busy || this.closing) return
      this.validationError = ''
      try {
        if (!['Point', 'LineString', 'Polygon'].includes(this.kind) || !['EPSG:4326', 'EPSG:3826'].includes(this.crs)) throw new Error('請選擇圖徵類型與座標系統')
        const points = parseCoordinateText(this.mode === 'paste' ? this.pasteText : Papa.unparse(this.rows.map(row => [row.x, row.y])))
        if (this.mode !== 'paste' && points.length !== this.rows.length) throw new Error('每列須填入 X、Y 座標')
        const minimum = { Point: 1, LineString: 2, Polygon: 3 }[this.kind]
        if (points.length < minimum || (this.kind === 'Point' && points.length !== 1)) throw new Error(this.kind === 'Point' ? '點圖徵須恰有一點' : `此圖徵至少須有 ${minimum} 點`)
        if (this.crs === 'EPSG:4326' && points.some(([x, y]) => Math.abs(x) > 180 || Math.abs(y) > 90)) throw new Error('經度須介於 -180 至 180，緯度須介於 -90 至 90')
        if (this.crs === 'EPSG:3826' && points.some(point => point.some(value => Math.abs(value) > 100000000))) throw new Error('TWD97 座標超出有效範圍')
        this.$emit('submit', { type: this.kind, crs: this.crs, points, label: this.label.trim() })
      } catch (error) { this.validationError = error.message }
    },
    confirmDiscard() {
      if (this.busy) return false
      const dirty = this.label.trim() || this.pasteText.trim() || this.rows.some(row => String(row.x).trim() || String(row.y).trim())
      return !dirty || globalThis.confirm('尚有未提交的座標，確定放棄？')
    },
    restoreFocus() {
      if (this.returnFocus?.isConnected) this.returnFocus.focus()
      this.returnFocus = null
    },
    requestClose() {
      if (this.closing || !this.confirmDiscard()) return false
      this.closing = true
      if (this.$refs.dialog.open) this.$refs.dialog.close()
      this.restoreFocus()
      this.$emit('close')
      return true
    },
    onNativeClose() {
      if (!this.closing && !this.requestClose()) this.$refs.dialog.showModal()
    }
  }
}
</script>

<style scoped>
.coordinate-entry {
  --surface: #fff; --subtle: #f4f4f5; --ink: #27272a; --muted: #52525b; --line: #d4d4d8; --accent: #047857; --danger: #b91c1c;
  box-sizing: border-box; width: min(560px, calc(100vw - 24px)); max-width: calc(100vw - 24px);
  max-height: calc(100dvh - 24px); margin: auto; padding: 0; border: 1px solid var(--line); border-radius: 8px;
  color: var(--ink); background: var(--surface); font-size: 14px; letter-spacing: 0; overflow: hidden; color-scheme: light;
}
.coordinate-entry.dark { --surface: #18181b; --subtle: #27272a; --ink: #f4f4f5; --muted: #d4d4d8; --line: #52525b; --accent: #34d399; --danger: #fca5a5; color-scheme: dark; }
.coordinate-entry[open] { display: flex; flex-direction: column; }
.coordinate-entry::backdrop { background: rgb(0 0 0 / 65%); }
header { display: flex; align-items: center; gap: 12px; min-height: 52px; padding: 4px 12px; border-bottom: 1px solid var(--line); }
header strong { flex-shrink: 0; font-size: 14px; }
.layer-name { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--muted); font-size: 12px; }
header button { margin-left: auto; }
form { display: flex; flex-direction: column; min-height: 0; }
.form-body { padding: 16px; overflow: auto; min-height: 0; }
fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.settings { display: grid; grid-template-columns: 1fr 1.5fr; gap: 12px; }
label { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.label-field, .input-modes, .vertices, .paste-field { margin-top: 16px; }
input, select, textarea, button { box-sizing: border-box; font: inherit; letter-spacing: 0; color: inherit; }
input:not([type="radio"]), select, textarea { width: 100%; min-width: 0; padding: 8px; border: 1px solid var(--line); border-radius: 4px; background: var(--surface); }
input:not([type="radio"]), select { min-height: 36px; }
textarea { resize: vertical; min-height: 120px; max-height: 40dvh; font-family: monospace; }
.input-modes { display: flex; gap: 0; }
.input-modes label { flex-direction: row; align-items: center; gap: 6px; padding: 8px 12px; border-bottom: 2px solid var(--line); color: var(--muted); cursor: pointer; }
.input-modes label.selected { color: var(--accent); border-color: var(--accent); }
input[type="radio"] { margin: 0; accent-color: var(--accent); }
.vertex-header, .vertex-row { display: grid; grid-template-columns: 28px minmax(0, 1fr) minmax(0, 1fr) 96px; gap: 6px; align-items: center; }
.vertex-header { margin-bottom: 6px; color: var(--muted); font-size: 12px; }
.vertex-row { margin-bottom: 6px; }
.row-number { text-align: center; color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.row-actions { display: flex; }
button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 36px; padding: 6px 12px; border: 1px solid var(--line); border-radius: 4px; background: var(--subtle); cursor: pointer; }
.icon-button { width: 32px; min-height: 36px; padding: 0; flex-shrink: 0; }
header .icon-button { width: 44px; min-height: 44px; }
.row-actions .icon-button { border-color: transparent; background: transparent; }
button:hover:not(:disabled) { background: var(--line); }
button:disabled { opacity: 0.45; cursor: default; }
input:focus-visible, select:focus-visible, textarea:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.add-row { margin-top: 6px; }
footer { display: flex; justify-content: flex-end; align-items: center; flex-shrink: 0; flex-wrap: wrap; gap: 8px; padding: 12px 16px; border-top: 1px solid var(--line); }
footer span { margin-right: auto; color: var(--muted); font-size: 12px; }
.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.dark .primary { color: #18181b; }
.primary:hover:not(:disabled) { background: var(--accent); filter: brightness(0.9); }
.error { margin: 12px 0 0; color: var(--danger); overflow-wrap: anywhere; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; }
@media (max-width: 480px) {
  .form-body { padding: 12px; }
  .settings { grid-template-columns: 1fr; gap: 12px; }
  .vertex-header, .vertex-row { grid-template-columns: 22px minmax(0, 1fr) minmax(0, 1fr) 84px; gap: 4px; }
  .row-actions .icon-button { width: 28px; min-height: 40px; }
  footer { padding: 12px; }
}
</style>
