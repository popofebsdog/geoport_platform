<template>
  <section v-if="!missingLink" class="external-light" :class="{ 'is-dark': isDarkMode }" aria-label="大曼外部燈號">
    <header class="external-light-heading">
      <div>
        <h3>大曼外部燈號</h3>
        <p class="ui-meta">台7線 49.7K · 陽明交大 CoLLab</p>
        <p class="ui-meta">告警燈號位置：{{ mapMileage }}</p>
      </div>
      <div class="external-light-actions">
        <button type="button" class="ui-control ui-quiet" :disabled="!canLocate" aria-label="在地圖定位告警燈號" @click="$emit('locate')">
          <LocateFixed :size="15" aria-hidden="true" /> 定位
        </button>
        <a class="ui-control ui-quiet" href="http://140.113.21.54/GeoSlop/trafficlight.html"
          target="_blank" rel="noopener noreferrer">
          原始燈號頁 <ExternalLink :size="15" aria-hidden="true" />
        </a>
      </div>
    </header>
    <div class="external-light-summary" role="status">
      <span class="source-lamps" aria-hidden="true">
        <span v-for="lamp in lamps" :key="lamp" :class="snapshot?.color === lamp ? `is-${lamp}` : undefined"></span>
      </span>
      <strong>{{ lampText }}</strong>
      <span v-if="!loading" class="ui-meta">資料時間
        <time v-if="snapshot?.observedAt" :datetime="snapshot.observedAt">{{ displayTime(snapshot.observedAt) }}</time>
        <template v-else>未提供</template>
      </span>
    </div>
  </section>
</template>

<script>
import { ExternalLink, LocateFixed } from '@lucide/vue';
import { warningManagementApi } from '@/services/warningManagementApi.js';
import { formatDateTime } from '@/utils/displayTime.js';
import { externalLightLevel, externalLightNames as colorNames } from '@/utils/warningLightMarkerHelper.js';

const refreshMs = 60000;

export default {
  name: 'DamanExternalLight',
  components: { ExternalLink, LocateFixed },
  props: { regionId: { type: String, required: true }, lightId: { type: String, required: true },
    mapMileage: { type: String, default: '' }, canLocate: Boolean, isDarkMode: Boolean },
  emits: ['locate', 'reading-changed'],
  data() {
    return { lamps: Object.keys(colorNames), snapshot: null, missingLink: false, loading: true, controller: null, timer: null };
  },
  computed: {
    lampText() {
      const color = externalLightLevel(this.snapshot?.color);
      if (color !== 'unknown') return `原頁燈號：${colorNames[color]}`;
      return this.loading ? '讀取來源中' : '原頁燈號無法讀取';
    }
  },
  mounted() { this.refresh(); },
  beforeUnmount() {
    clearTimeout(this.timer);
    const controller = this.controller;
    this.controller = null;
    controller?.abort();
    this.publishReading(null);
  },
  methods: {
    displayTime(value) { return formatDateTime(value, { seconds: true }); },
    publishReading(color) {
      this.$emit('reading-changed', { regionId: this.regionId, lightId: this.lightId, color });
    },
    schedule() {
      this.timer = setTimeout(() => {
        if (document.hidden) this.schedule();
        else this.refresh();
      }, refreshMs);
    },
    async refresh() {
      const controller = new AbortController();
      this.controller = controller;
      try {
        const snapshot = await warningManagementApi.damanTrafficLight(this.regionId, controller.signal);
        if (this.controller === controller) {
          this.missingLink = snapshot?.lightId !== this.lightId;
          this.snapshot = this.missingLink ? null : snapshot;
        }
      } catch {
        if (this.controller === controller) this.snapshot = null;
      } finally {
        if (this.controller === controller) {
          this.controller = null;
          this.loading = false;
          this.publishReading(this.snapshot?.color ?? null);
          this.schedule();
        }
      }
    }
  }
};
</script>

<style scoped>
.external-light {
  --lamp-border: var(--atlas-line, #d8e1ea);
  --lamp-muted: var(--atlas-muted, #526174);
  --lamp-surface: var(--atlas-surface, #fff);
  display: grid;
  flex: 0 0 auto;
  gap: 6px;
  min-width: 0;
  padding: 10px 12px;
  color: var(--atlas-ink, #1f2937);
  background: var(--atlas-soft, #f8fafc);
  border: 1px solid var(--lamp-border);
  border-radius: 6px;
  font-size: var(--atlas-size-meta, 12px);
}
.external-light.is-dark {
  --lamp-border: var(--atlas-line, #334155);
  --lamp-muted: var(--atlas-muted, #cbd5e1);
  --lamp-surface: var(--atlas-surface, #0f172a);
  color: var(--atlas-ink, #f1f5f9);
  background: var(--atlas-soft, #111827);
}
.external-light-heading, .external-light-summary {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 10px;
}
.external-light-heading { justify-content: space-between; }
.external-light h3 { font-size: var(--atlas-size-body, 14px); font-weight: 650; }
.external-light .ui-meta { color: var(--lamp-muted); }
.external-light-actions { display: flex; flex-wrap: wrap; gap: 4px; }
.external-light-actions .ui-control {
  display: inline-flex;
  min-height: 32px;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border: 1px solid var(--lamp-border);
  border-radius: 4px;
  background: var(--lamp-surface);
  color: inherit;
  white-space: nowrap;
}
.external-light-actions button:disabled { opacity: 0.55; cursor: not-allowed; }
.source-lamps {
  display: inline-grid;
  flex: none;
  grid-template-columns: repeat(3, 10px);
  gap: 4px;
  padding: 5px 6px;
  border: 1px solid var(--lamp-border);
  border-radius: 6px;
  background: var(--lamp-surface);
}
.source-lamps > span { width: 10px; height: 10px; border-radius: 50%; background: var(--lamp-border); }
.source-lamps .is-red { background: var(--atlas-danger, #dc2626); }
.source-lamps .is-yellow { background: var(--atlas-warning, #9a620b); }
.source-lamps .is-green { background: var(--atlas-success, #15803d); }
.external-light-summary time { font-variant-numeric: tabular-nums; white-space: nowrap; }
</style>
