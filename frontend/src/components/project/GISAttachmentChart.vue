<template>
  <div class="attachment-chart">
    <canvas v-show="hasValues" ref="canvas" role="img" :aria-label="title || '附件圖表'">{{ title || '附件圖表' }}</canvas>
    <p v-if="!hasValues" role="status">沒有可繪製的數值</p>
  </div>
</template>

<script>
import { markRaw } from 'vue'
import { Chart, CategoryScale, LinearScale, PointElement, LineElement, LineController, Tooltip, Legend } from 'chart.js'

Chart.register(CategoryScale, LinearScale, PointElement, LineElement, LineController, Tooltip, Legend)
const colors = ['#0d9488', '#d97706', '#2563eb', '#e11d48', '#7c3aed', '#64748b']
const timeLabel = value => new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
}).format(new Date(Number(value)))

export default {
  name: 'GISAttachmentChart',
  props: {
    body: { type: Object, required: true },
    title: { type: String, default: '' },
    isDarkMode: { type: Boolean, default: false }
  },
  data() { return { chart: null } },
  computed: {
    hasValues() { return this.body.series?.some(series => series.data.some(point => point.y != null && Number.isFinite(point.y))) }
  },
  watch: {
    body: { deep: true, handler() { this.renderChart() } },
    isDarkMode() { this.renderChart() },
    title() { this.renderChart() }
  },
  mounted() { this.renderChart() },
  beforeUnmount() { this.chart?.destroy(); this.chart = null },
  methods: {
    renderChart() {
      this.chart?.destroy()
      this.chart = null
      const body = this.body
      if (!body.series?.some(series => series.data.some(point => point.y != null && Number.isFinite(point.y)))) return
      const type = body.xType || body.config?.xType
      const datetime = type === 'datetime'
      const category = type === 'category'
      const color = this.isDarkMode ? '#e2e8f0' : '#475569'
      const grid = this.isDarkMode ? '#475569' : '#e2e8f0'
      const labels = category ? [...new Set(body.series.flatMap(series => series.data.map(point => String(point.x))))] : undefined
      const datasets = body.series.map((series, index) => ({
        label: series.name,
        data: series.data.map(point => ({
          x: category ? String(point.x) : datetime && typeof point.x === 'string' ? Date.parse(point.x) : point.x,
          y: point.y == null || !Number.isFinite(point.y) ? null : point.y
        })),
        borderColor: colors[index % colors.length], backgroundColor: colors[index % colors.length],
        borderWidth: 2, pointRadius: series.data.length > 500 ? 0 : 2, pointHoverRadius: 4,
        spanGaps: false, tension: 0, fill: false
      }))
      // Linear epoch milliseconds avoid an extra date adapter while retaining real time spacing.
      this.chart = markRaw(new Chart(this.$refs.canvas.getContext('2d'), {
        type: 'line', data: { labels, datasets },
        options: {
          responsive: true, maintainAspectRatio: false, animation: false,
          interaction: { mode: 'nearest', intersect: false },
          plugins: {
            legend: { labels: { color, boxWidth: 12 } },
            tooltip: { callbacks: {
              title: items => datetime && items.length ? timeLabel(items[0].parsed.x) : items[0]?.label || '',
              label: item => `${item.dataset.label}: ${item.parsed.y ?? '缺值'}${body.config?.unit ? ` ${body.config.unit}` : ''}`
            } }
          },
          scales: {
            x: { type: category ? 'category' : 'linear', grid: { color: grid },
              title: { display: true, text: body.config?.xColumn || '', color },
              ticks: { color, maxTicksLimit: 6, ...(datetime ? { callback: value => timeLabel(value) } : {}) } },
            y: { type: 'linear', grid: { color: grid }, ticks: { color },
              title: { display: !!body.config?.unit, text: body.config?.unit || '', color } }
          }
        }
      }))
    }
  }
}
</script>

<style scoped>
.attachment-chart { position: relative; width: 100%; min-width: 0; height: 100%; min-height: 240px; letter-spacing: 0; }
canvas { display: block; width: 100%; max-width: 100%; height: 100%; }
p { padding: 24px 8px; color: var(--gis-muted, #64748b); font-size: 13px; text-align: center; }
</style>
