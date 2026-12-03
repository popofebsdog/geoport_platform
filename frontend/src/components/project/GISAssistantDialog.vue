<template>
  <dialog ref="dialog" class="gis-assistant" :class="{ dark: isDarkMode }" aria-label="AI 助理" :aria-busy="busy" @cancel.prevent="close" @close="nativeClose">
    <header>
      <Bot :size="20" aria-hidden="true" /><div class="heading"><strong>AI 助理</strong><span>{{ projectName }}</span></div>
      <span class="readonly">唯讀</span>
      <button class="icon" type="button" title="清除對話" aria-label="清除對話" :disabled="!messages.length && !busy" @click="clear"><Trash2 :size="17" /></button>
      <button class="icon" type="button" title="收起 AI 助理" aria-label="收起 AI 助理" @click="close"><Minus :size="18" /></button>
    </header>
    <div class="connection"><span :class="{ connected: status?.available }" class="connection-dot" /><span>{{ checking ? '連接本機 Ollama' : status?.available ? status.model : '本機 Ollama 未就緒' }}</span>
      <button class="icon" type="button" title="重新連線" aria-label="重新連線" :disabled="checking || busy || !enabled" @click="checkStatus"><RefreshCw :size="15" /></button>
    </div>
    <p v-if="unsaved" class="notice" role="status">目前有未儲存變更，查詢以已儲存版本為準。</p>
    <p v-if="!enabled" class="notice" role="status">專案載入中，查詢暫停。</p>
    <p v-if="status && !status.available && status.message" class="notice" role="status">{{ status.message }}</p>
    <div ref="conversation" class="conversation" role="log" aria-label="AI 對話" aria-live="polite">
      <div v-if="!messages.length" class="empty"><Bot :size="28" /><strong>目前專案</strong><span>{{ projectName }}</span></div>
      <article v-for="(message, index) in messages" :key="index" :class="['message', message.role]">
        <span class="speaker">{{ message.role === 'user' ? '你' : 'AI 助理' }}</span><p>{{ message.content }}</p>
        <details v-if="message.sources?.length"><summary>資料來源 · {{ message.sources.length }}</summary><ul><li v-for="(source, sourceIndex) in message.sources" :key="sourceIndex">{{ source.name }}<span v-if="source.revision != null"> · 版本 {{ source.revision }}</span></li></ul></details>
      </article>
      <p v-if="busy" class="pending" role="status">正在查詢已儲存資料…</p>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <form @submit.prevent="send">
      <textarea ref="input" v-model="input" rows="2" maxlength="2000" aria-label="詢問目前專案" :disabled="busy || !enabled" @keydown.enter.exact.prevent="send" />
      <div class="composer-footer"><span>Ollama · 本機 · 已儲存資料</span>
        <button v-if="busy" type="button" class="send stop" @click="stop"><Square :size="14" />停止</button>
        <button v-else type="submit" class="send" :disabled="!enabled || !status?.available || !input.trim()"><Send :size="16" />傳送</button>
      </div>
    </form>
  </dialog>
</template>

<script>
import { Bot, Minus, RefreshCw, Trash2, Square, Send } from '@lucide/vue'
import { gisAssistantApi } from '@/services/gisAssistantApi.js'

export default {
  name: 'GISAssistantDialog', components: { Bot, Minus, RefreshCw, Trash2, Square, Send },
  props: {
    open: Boolean, projectId: { type: String, required: true }, projectName: { type: String, default: '' },
    selectedLayerId: { type: String, default: '' }, enabled: { type: Boolean, default: true },
    unsaved: Boolean, isDarkMode: Boolean, api: { type: Object, default: () => gisAssistantApi }
  },
  emits: ['close'],
  data() { return { messages: [], input: '', busy: false, checking: false, status: null, error: '', controller: null, statusController: null, sequence: 0, returnFocus: null } },
  mounted() { this.syncOpen() },
  beforeUnmount() { this.stop(); this.$refs.dialog?.close(); this.restoreFocus() },
  watch: {
    open() { this.syncOpen() },
    enabled(value) { if (!value) this.stop(); else if (this.open) this.checkStatus() },
    selectedLayerId() { this.stop(); if (this.open && this.enabled) this.checkStatus() },
    projectId() { this.clear(); this.status = null; if (this.open) this.checkStatus() }
  },
  methods: {
    async syncOpen() {
      if (!this.open) { this.stop(); this.$refs.dialog?.close(); this.restoreFocus(); return }
      await this.$nextTick()
      if (!this.open) return
      const dialog = this.$refs.dialog
      if (!dialog.open) { this.returnFocus = document.activeElement; dialog.show() }
      this.$refs.input?.focus()
      if (this.enabled) this.checkStatus()
    },
    restoreFocus() { if (this.returnFocus?.isConnected) this.returnFocus.focus(); this.returnFocus = null },
    close() { this.stop(); this.$emit('close') },
    nativeClose() { if (this.open) this.close() },
    stop() {
      this.sequence++; this.controller?.abort(); this.statusController?.abort()
      this.controller = null; this.statusController = null; this.busy = false; this.checking = false
    },
    clear() { this.stop(); this.messages = []; this.error = ''; this.input = '' },
    async checkStatus() {
      this.statusController?.abort()
      const controller = new AbortController(); this.statusController = controller
      this.checking = true; this.error = ''
      try {
        const status = await this.api.status(this.projectId, controller.signal)
        if (!controller.signal.aborted) this.status = status
      } catch (error) { if (!controller.signal.aborted) { this.status = null; this.error = error.message } }
      finally { if (this.statusController === controller) { this.statusController = null; this.checking = false } }
    },
    async scroll() { await this.$nextTick(); const view = this.$refs.conversation; if (view) view.scrollTop = view.scrollHeight },
    async send() {
      if (this.busy || !this.open || !this.enabled || !this.status?.available || !this.input.trim()) return
      const question = this.input.trim().slice(0, 2000)
      const history = [...this.messages.map(({ role, content }) => ({ role, content: content.slice(0, 4000) })).slice(-8), { role: 'user', content: question }]
      while (history.length > 1 && new TextEncoder().encode(JSON.stringify(history)).length > 18000) history.shift()
      this.messages.push({ role: 'user', content: question }); this.input = ''; this.error = ''; this.busy = true
      const controller = new AbortController(), sequence = ++this.sequence
      this.controller = controller; this.scroll()
      try {
        const reply = await this.api.chat(this.projectId, history, this.selectedLayerId, controller.signal)
        if (sequence !== this.sequence || controller.signal.aborted || !this.open) return
        this.messages.push({ role: 'assistant', content: reply.answer, sources: reply.sources }); this.messages = this.messages.slice(-40)
      } catch (error) { if (sequence === this.sequence && !controller.signal.aborted) this.error = error.message }
      finally { if (sequence === this.sequence) { this.busy = false; this.controller = null; this.scroll() } }
    }
  }
}
</script>

<style scoped>
.gis-assistant { --surface: #fff; --subtle: #f4f4f5; --ink: #27272a; --muted: #52525b; --line: #d4d4d8; --accent: #047857;
  position: fixed; inset: auto 20px 20px auto; z-index: 2100; margin: 0; padding: 0; width: min(440px, calc(100vw - 24px));
  height: min(640px, calc(100dvh - 96px)); max-height: calc(100dvh - 24px); max-width: calc(100vw - 24px);
  box-sizing: border-box; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--ink);
  box-shadow: 0 10px 32px rgb(0 0 0 / 22%); font-size: 14px; letter-spacing: 0; overflow: hidden; color-scheme: light; }
.gis-assistant.dark { --surface: #18181b; --subtle: #27272a; --ink: #f4f4f5; --muted: #d4d4d8; --line: #52525b; --accent: #34d399; color-scheme: dark; }
.gis-assistant[open] { display: flex; flex-direction: column; }
header { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-bottom: 1px solid var(--line); flex-shrink: 0; }
.heading { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.heading strong { font-size: 15px; }
.heading span { font-size: 12px; color: var(--muted); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.readonly { font-size: 12px; color: var(--accent); white-space: nowrap; }
button, textarea { box-sizing: border-box; font: inherit; letter-spacing: 0; color: inherit; }
button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; cursor: pointer; border: 1px solid var(--line); border-radius: 4px; background: var(--surface); }
.icon { flex-shrink: 0; width: 32px; height: 36px; border-color: transparent; background: transparent; }
button:hover:not(:disabled) { background: var(--subtle); }
button:disabled { opacity: .45; cursor: default; }
button:focus-visible, textarea:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.connection { display: flex; align-items: center; gap: 8px; padding: 2px 12px; color: var(--muted); border-bottom: 1px solid var(--line); font-size: 12px; flex-shrink: 0; }
.connection > span:not(.connection-dot) { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.connection-dot { width: 6px; height: 6px; border-radius: 50%; background: #a1a1aa; flex-shrink: 0; }
.connection-dot.connected { background: var(--accent); }
.notice { margin: 0; padding: 8px 14px; border-bottom: 1px solid var(--line); color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
.conversation { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 16px; }
.empty { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 30px 0; color: var(--muted); text-align: center; overflow-wrap: anywhere; }
.message { margin-bottom: 20px; overflow-wrap: anywhere; }
.speaker { font-size: 12px; font-weight: 600; color: var(--accent); }
.user .speaker { color: var(--muted); }
.message p { margin: 6px 0 0; white-space: pre-wrap; line-height: 1.7; }
.user p { padding-left: 10px; border-left: 2px solid var(--line); }
details { margin-top: 10px; font-size: 12px; color: var(--muted); }
summary { cursor: pointer; }
ul { padding-left: 20px; margin: 8px 0 0; }
li { margin: 4px 0; }
.pending { font-size: 13px; color: var(--muted); }
.error { margin: 0; padding: 8px 14px; color: #b91c1c; font-size: 13px; overflow-wrap: anywhere; }
.dark .error { color: #fca5a5; }
form { flex-shrink: 0; padding: 12px; border-top: 1px solid var(--line); }
textarea { display: block; width: 100%; min-height: 64px; max-height: 120px; resize: vertical; padding: 10px; border: 1px solid var(--line); border-radius: 4px; background: var(--surface); }
.composer-footer { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-top: 8px; }
.composer-footer > span { color: var(--muted); font-size: 11px; }
.send { min-height: 36px; padding: 6px 12px; white-space: nowrap; color: var(--accent); }
@media (max-width: 600px) { .gis-assistant { right: 12px; bottom: 12px; height: min(580px, calc(100dvh - 80px)); } header { gap: 6px; } }
</style>
