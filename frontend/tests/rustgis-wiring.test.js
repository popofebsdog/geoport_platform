import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { loadSource } from './load-source.js'

test('event editor uses the lightweight persistent UI and retains the original map fallback', async () => {
  const source = await readFile(new URL('../src/views/ProjectDetail.vue', import.meta.url), 'utf8')
  assert.match(source, /<RustGISLite\s/)
  assert.doesNotMatch(source, /<RustGISWorkbench\s/)
  assert.match(source, /ref="gisLite"/)
  assert.match(source, /<ProjectMap\s/)
  assert.match(source, /@close="closeProject"/)
})

test('the project close control respects unsaved GIS changes', async () => {
  const { default: detail } = await loadSource('src/views/ProjectDetail.vue')
  assert.equal(typeof detail.methods.closeProject, 'function')
  let closed = 0
  const context = { $refs: { gisLite: { confirmDiscard: () => false } }, $emit() { closed++ } }
  detail.methods.closeProject.call(context)
  assert.equal(closed, 0)
  context.$refs.gisLite.confirmDiscard = () => true
  detail.methods.closeProject.call(context)
  assert.equal(closed, 1)
})

test('WebGIS is the default event page and the legacy return control is opt-in only', async () => {
  const { default: detail } = await loadSource('src/views/ProjectDetail.vue')
  assert.equal(detail.computed.rustgisEnabled(), true)
  const { default: disabled } = await loadSource('src/views/ProjectDetail.vue', { VITE_RUSTGIS_ENABLED: 'false' })
  assert.equal(disabled.computed.rustgisEnabled(), false)
  const { default: lite } = await loadSource('src/components/project/RustGISLite.vue', {}, undefined, {
    '@geoman-io/leaflet-geoman-free': '', '@geoman-io/leaflet-geoman-free/dist/leaflet-geoman.css': '', 'leaflet/dist/leaflet.css': ''
  })
  assert.equal(lite.props.allowLegacyMap.default, false)
  const source = await readFile(new URL('../src/components/project/RustGISLite.vue', import.meta.url), 'utf8')
  assert.match(source, /<button v-if="allowLegacyMap"[^>]*aria-label="返回原地圖"/)
})

test('returning to the original map reloads saved edits instead of using stale layers', async () => {
  const { default: detail } = await loadSource('src/views/ProjectDetail.vue')
  const calls = []
  const vm = {
    project: { projectId: 'p' }, showRustGIS: true, isClosing: false,
    geojsonRequests: new Map([['pending', { controller: { abort: () => calls.push('abort') } }]]),
    loadedGeojsonLayers: { old: {} }, geojsonData: {}, featureUploads: { old: [] },
    loadGeoJSONLayers: async () => calls.push('layers'), loadUploadedData: async () => calls.push('files'),
    $nextTick: async () => {}, map: { invalidateSize: () => calls.push('resize') },
    $refs: { projectMap: { renderAllGeojsonLayers: () => calls.push('render') }, projectSidebar: { refreshBaseMaps: () => calls.push('basemaps') } }
  }
  await detail.methods.returnToLeaflet.call(vm)
  assert.equal(vm.showRustGIS, false)
  assert.deepEqual(vm.loadedGeojsonLayers, {})
  assert.equal(vm.geojsonData, null)
  assert.deepEqual(vm.featureUploads, {})
  assert.deepEqual(calls, ['abort', 'layers', 'files', 'render', 'basemaps', 'resize'])
})
