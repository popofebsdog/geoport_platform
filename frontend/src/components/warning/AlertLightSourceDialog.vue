<template>
  <dialog ref="dialog" class="ui-dialog light-source-dialog" :class="{ 'is-dark': isDarkMode }" aria-labelledby="light-source-title" @cancel.prevent="close">
    <header class="dialog-head">
      <h2 id="light-source-title">告警燈號來源</h2>
      <button class="ui-control ui-icon ui-quiet" type="button" aria-label="關閉" :disabled="busy" @click="close">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <form class="ui-form dialog-form" @submit.prevent="save(sourceUrl)">
      <p class="ui-meta">告警位置：{{ light.mileage }}</p>
      <label for="light-source-url">來源網址</label>
      <input id="light-source-url" v-model.trim="sourceUrl" class="ui-field" type="url" required maxlength="256"
        autocomplete="off" :placeholder="damanPage" :disabled="busy" />
      <button type="button" class="ui-control ui-quiet use-source" :disabled="busy" @click="sourceUrl = damanPage">帶入大曼 CoLLab 網址</button>
      <p v-if="error" class="source-error" role="alert">{{ error }}</p>
      <footer class="dialog-actions">
        <button v-if="linked" type="button" class="ui-control ui-danger" :disabled="busy" @click="save(null)">解除連結</button>
        <button type="button" class="ui-control ui-quiet" :disabled="busy" @click="close">取消</button>
        <button type="submit" class="ui-control ui-primary" :disabled="busy || !sourceUrl">{{ busy ? '處理中' : '儲存來源' }}</button>
      </footer>
    </form>
  </dialog>
</template>

<script>
import { X } from '@lucide/vue'
import { warningManagementApi } from '@/services/warningManagementApi.js'

const damanPage = 'http://140.113.21.54/GeoSlop/trafficlight.html'
const messages = {
  400: '此網址未設定為可用來源，目前支援大曼 CoLLab 的燈號頁或 FLAG 資料。',
  401: '登入已失效，請重新登入。',
  403: '此帳號無法變更告警燈號來源。',
  404: '告警燈號不存在，或此地區未啟用大曼監測來源。',
  409: '此地區已有另一筆大曼外部燈號連結，請先解除原本的連結。'
}

export default {
  name: 'AlertLightSourceDialog',
  components: { X },
  props: { regionId: { type: String, required: true }, light: { type: Object, required: true }, isDarkMode: Boolean },
  emits: ['close', 'saved'],
  data() {
    const binding = this.light.metadata?.externalLight
    const linked = binding?.provider === 'collab-daman'
    return { damanPage, linked, sourceUrl: linked ? binding.sourceUrl : '', busy: false, error: '', controller: null }
  },
  mounted() { this.$refs.dialog.showModal() },
  beforeUnmount() { this.controller?.abort() },
  methods: {
    close() { if (!this.busy) this.$emit('close') },
    async save(sourceUrl) {
      if (this.busy) return
      this.error = ''
      this.busy = true
      const controller = new AbortController()
      this.controller = controller
      try {
        const result = sourceUrl === null
          ? await warningManagementApi.unbindDamanTrafficLight(this.regionId, this.light.light_id, controller.signal)
          : await warningManagementApi.bindDamanTrafficLight(this.regionId, this.light.light_id, sourceUrl, controller.signal)
        if (!controller.signal.aborted) this.$emit('saved', result)
      } catch (error) {
        if (!controller.signal.aborted) this.error = messages[error.status] || '無法更新燈號來源，請稍後再試。'
      } finally {
        this.controller = null
        this.busy = false
      }
    }
  }
}
</script>

<style scoped>
.light-source-dialog {
  --dialog-line: var(--atlas-line, #cbd5e1);
  --dialog-surface: var(--atlas-surface, #fff);
  width: min(calc(100% - 24px), 480px);
  max-height: calc(100dvh - 24px);
  padding: 0;
  border: 1px solid var(--dialog-line);
  border-radius: 8px;
  color: var(--atlas-ink, #1f2937);
  background: var(--dialog-surface);
}
.light-source-dialog.is-dark {
  --dialog-line: var(--atlas-line, #475569);
  --dialog-surface: var(--atlas-surface, #111827);
  color: var(--atlas-ink, #f1f5f9);
  color-scheme: dark;
}
.light-source-dialog::backdrop { background: rgb(0 0 0 / 50%); }
.dialog-head, .dialog-actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.dialog-head { padding: 10px 14px; border-bottom: 1px solid var(--dialog-line); }
.dialog-head h2 { font-size: var(--atlas-size-heading, 16px); font-weight: 650; }
.dialog-form { display: grid; gap: 8px; padding: 14px; }
.light-source-dialog :is(.ui-control, .ui-field) {
  min-height: 34px;
  padding: 4px 8px;
  border: 1px solid var(--dialog-line);
  border-radius: 4px;
  background: var(--dialog-surface);
}
.light-source-dialog .ui-primary { background: #1d4ed8; color: #fff; border-color: transparent; }
.light-source-dialog button:disabled { opacity: 0.55; cursor: not-allowed; }
.dialog-form input { width: 100%; min-width: 0; }
.use-source { justify-self: start; }
.dialog-actions { margin-top: 6px; justify-content: flex-end; flex-wrap: wrap; }
.dialog-actions .ui-danger { margin-inline-end: auto; }
.source-error { color: var(--atlas-danger, #b91c1c); overflow-wrap: anywhere; }
.is-dark .source-error { color: var(--atlas-danger, #fca5a5); }
</style>
