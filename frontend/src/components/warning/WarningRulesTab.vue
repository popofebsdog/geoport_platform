<template>
  <div>
    <div v-if="legacyThresholds && !disabled" class="wm-actions"><button type="button" @click="$emit('import-legacy')"><Import :size="16" />帶入瀏覽器雨量草稿</button></div>
    <fieldset :disabled="disabled">
      <section v-for="kind in kinds" :key="kind.key" class="wm-section">
        <div class="wm-section-heading"><h3>{{ kind.label }}</h3><label class="wm-check"><input v-model="rules[kind.key].enabled" type="checkbox" :aria-label="`啟用${kind.label}規則`" />啟用</label></div>
        <div class="wm-grid">
          <template v-if="kind.key === 'rainfall'">
            <label>雨量指標<select v-model="rules.rainfall.metric"><option value="accumulated">累積雨量差值</option><option value="hourly">逐時雨量加總</option></select></label>
            <label>雨量計算時間窗（小時）<input v-model.number="rules.rainfall.windowHours" type="number" min="1" max="168" step="1" /></label>
          </template>
          <template v-if="kind.key !== 'microseismic'">
            <label>{{ kind.label }}黃色門檻（{{ kind.key === 'rainfall' ? 'mm' : 'gal' }}）<input :value="rules[kind.key].yellow" type="number" min="0" step="any" @input="number(kind.key, 'yellow', $event)" /></label>
            <label>{{ kind.label }}紅色門檻（{{ kind.key === 'rainfall' ? 'mm' : 'gal' }}）<input :value="rules[kind.key].red" type="number" min="0" step="any" @input="number(kind.key, 'red', $event)" /></label>
          </template>
          <template v-else>
            <label>微地動警告類型<input :value="rules.microseismic.warningTypes.join(', ')" type="text" autocomplete="off" @input="types('warningTypes', $event)" /></label>
            <label>微地動警戒類型<input :value="rules.microseismic.alertTypes.join(', ')" type="text" autocomplete="off" @input="types('alertTypes', $event)" /></label>
          </template>
          <label>{{ kind.label }}觸發持續（秒）<input v-model.number="rules[kind.key].triggerSeconds" type="number" min="0" max="86400" step="1" /></label>
          <label>{{ kind.label }}解除持續（秒）<input v-model.number="rules[kind.key].recoverySeconds" type="number" min="0" max="86400" step="1" /></label>
        </div>
      </section>
    </fieldset>
  </div>
</template>
<script>
import { Import } from '@lucide/vue'
import { WARNING_KINDS } from '@/services/warningManagementApi.js'
export default {
  name: 'WarningRulesTab', components: { Import },
  props: { rules: { type: Object, required: true }, disabled: Boolean, legacyThresholds: Object }, emits: ['import-legacy'],
  data: () => ({ kinds: WARNING_KINDS }),
  methods: {
    number(kind, key, event) { this.rules[kind][key] = event.target.value === '' ? null : Number(event.target.value) },
    types(key, event) { this.rules.microseismic[key] = [...new Set(event.target.value.split(/[,，\n]/).map(value => value.trim()).filter(Boolean))] }
  }
}
</script>
