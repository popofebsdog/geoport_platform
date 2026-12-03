import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { parse, compileTemplate } from '@vue/compiler-sfc'
import { loadSource } from './load-source.js'

const path = 'src/components/project/GISAttachmentChart.vue'
async function setup(body, dark = false) {
  globalThis.__attachmentCharts = []
  const { default: component } = await loadSource(path, {}, undefined, {
    'chart.js': `export class Chart { static register() {} constructor(canvas, config) { this.config = config; globalThis.__attachmentCharts.push(this) } destroy() { this.destroyed = true } }
      export const CategoryScale={}, LinearScale={}, PointElement={}, LineElement={}, LineController={}, Tooltip={}, Legend={};`
  })
  const vm = { ...component.data(), body, title: '位移', isDarkMode: dark, $refs: { canvas: { getContext: () => ({}) } } }
  for (const [key, method] of Object.entries(component.methods)) vm[key] = method.bind(vm)
  component.mounted.call(vm)
  return { component, vm, chart: globalThis.__attachmentCharts.at(-1) }
}
const config = { xColumn: 'day', yColumns: ['mm'], xType: 'datetime', timeFormat: 'auto', unit: 'mm' }

test('chart renders null gaps, numeric time axis and unit without adapter or converting null into zero', async () => {
  const body = { config, xType: 'datetime', series: [{ name: 'mm', data: [{ x: 1796054400000, y: 1 }, { x: 1796140800000, y: null }, { x: 1796227200000, y: 0 }] }] }
  const { chart, component, vm } = await setup(body)
  assert.deepEqual(chart.config.data.datasets[0].data, body.series[0].data)
  assert.equal(chart.config.data.datasets[0].spanGaps, false)
  assert.equal(chart.config.options.scales.x.type, 'linear')
  assert.equal(chart.config.options.scales.y.title.text, 'mm')
  assert.equal(chart.config.options.animation, false)
  component.beforeUnmount.call(vm)
  assert.equal(chart.destroyed, true)
})

test('category chart preserves categories and rerenders/destroys on theme or data change', async () => {
  const { component, vm, chart } = await setup({ config: { ...config, unit: '', xType: 'category' }, xType: 'category', series: [{ name: 'v', data: [{ x: 'A', y: null }, { x: 'B', y: 2 }] }] })
  assert.equal(chart.config.options.scales.x.type, 'category')
  assert.equal(chart.config.options.scales.y.title.display, false)
  vm.isDarkMode = true
  component.watch.isDarkMode.call(vm)
  assert.equal(chart.destroyed, true)
  assert.notEqual(globalThis.__attachmentCharts.at(-1), chart)
})

test('chart template compiles and provides a stable accessible canvas and no-data state', async () => {
  const source = await readFile(new URL(`../${path}`, import.meta.url), 'utf8')
  const { descriptor, errors } = parse(source)
  assert.deepEqual(errors, [])
  assert.deepEqual(compileTemplate({ source: descriptor.template.content, filename: path, id: 'attachment-chart' }).errors, [])
  assert.match(source, /<canvas[^>]*ref="canvas"[^>]*role="img"/)
  assert.match(source, /min-height:/)
  const { chart } = await setup({ config, xType: 'number', series: [{ name: 'v', data: [{ x: 1, y: null }] }] })
  assert.equal(chart, undefined)
})
