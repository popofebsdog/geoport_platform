<template>
  <fieldset :disabled="disabled">
    <section v-for="kind in kinds" :key="kind.key" class="wm-section">
      <div class="wm-section-heading"><h3>{{ kind.label }} API</h3><label class="wm-check"><input v-model="sources[kind.key].enabled" type="checkbox" :aria-label="`啟用${kind.label}來源`" />啟用</label></div>
      <div class="wm-grid">
        <label class="wm-full">{{ kind.label }}端點（來源主機）<input v-model.trim="sources[kind.key].endpoint" type="url" autocomplete="off" spellcheck="false" maxlength="2048" /></label>
        <label>擷取間隔（秒）<input v-model.number="sources[kind.key].pollSeconds" type="number" min="30" max="86400" step="1" :aria-label="`${kind.label}擷取間隔`" /></label>
        <label>資料過期（秒）<input v-model.number="sources[kind.key].staleSeconds" type="number" :min="sources[kind.key].pollSeconds" max="604800" step="1" :aria-label="`${kind.label}資料過期`" /></label>
        <label class="wm-full">{{ kind.label }}憑證環境變數參照<input v-model.trim="sources[kind.key].credentialEnv" type="password" autocomplete="off" spellcheck="false" maxlength="121" pattern="WARNING_SOURCE_TOKEN_[A-Z0-9_]{1,100}" /></label>
        <label>{{ kind.label }}測站代碼<input v-model.trim="sources[kind.key].stationCode" type="text" autocomplete="off" maxlength="100" /></label>
        <label>{{ kind.label }}測站名稱<input v-model.trim="sources[kind.key].stationName" type="text" autocomplete="off" maxlength="200" /></label>
        <label>{{ kind.label }}緯度<input :value="sources[kind.key].latitude" type="number" min="-90" max="90" step="any" @input="coordinate(kind.key, 'latitude', $event)" /></label>
        <label>{{ kind.label }}經度<input :value="sources[kind.key].longitude" type="number" min="-180" max="180" step="any" @input="coordinate(kind.key, 'longitude', $event)" /></label>
      </div>
      <dl class="wm-data">
        <dt>資料狀態</dt><dd>{{ status(monitoring.sources?.[kind.key]?.dataStatus) }}</dd>
        <dt>最後觀測時間</dt><dd>{{ observationTime(monitoring.sources?.[kind.key]) }}</dd>
        <dt>最後成功擷取</dt><dd>{{ monitoring.sources?.[kind.key]?.lastSuccessAt || '尚無紀錄' }}</dd>
      </dl>
      <div v-if="!disabled" class="wm-actions"><button type="button" :disabled="!sources[kind.key].endpoint" @click="$emit('test', kind.key)"><PlugZap :size="16" />測試{{ kind.label }}連線</button></div>
      <p v-if="tests[kind.key]" role="status">{{ testStatus(tests[kind.key]) }}</p>
    </section>
  </fieldset>
</template>
<script>
import { PlugZap } from '@lucide/vue'
import { WARNING_KINDS } from '@/services/warningManagementApi.js'
export default {
  name: 'WarningSourcesTab', components: { PlugZap },
  props: { sources: { type: Object, required: true }, disabled: Boolean, monitoring: { type: Object, default: () => ({ sources: {} }) }, tests: { type: Object, default: () => ({}) } },
  emits: ['test'], data: () => ({ kinds: WARNING_KINDS }),
  methods: {
    coordinate(kind, key, event) { this.sources[kind][key] = event.target.value === '' ? null : Number(event.target.value) },
    status(value) { return ({ healthy: '資料正常', fresh: '資料正常', ok: '資料正常', stale: '資料過期', missing: '尚無資料', empty: '尚無資料', invalid: '資料無效', config_changed: '設定已變更', disabled: '未啟用', error: '擷取失敗', failed: '擷取失敗', unpublished: '尚未發佈' })[value] || '尚無有效資料' },
    observationTime(value) { return value?.observedAt || '尚無紀錄' },
    testStatus(result) { return `連線測試：${result.success && result.dataStatus === 'stale' ? '可連線；' : ''}${this.status(result.dataStatus || (result.success === false ? 'error' : result.status))} · 最後觀測：${this.observationTime(result)}` }
  }
}
</script>
