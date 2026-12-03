import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { loadSource } from './load-source.js'
import { reactive } from 'vue'

test('shared GIS requests keep the token out of URLs and never send account credentials', async t => {
  const service = await loadSource('src/services/publicationService.js')
  assert.equal(typeof service.publicationGISLayer, 'function')
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/shared-project/gis/layers/file%2Fid')
    assert.equal(options.credentials, 'omit')
    assert.equal(options.headers['X-Share-Token'], 'share-secret')
    assert.equal(options.headers.Authorization, undefined)
    return new Response(JSON.stringify({ success: true, data: { id: 'file/id', geojson: {} } }))
  })
  const result = await service.publicationGISLayer('disaster', 'p', 'file/id', 'share-secret')
  assert.equal(result.id, 'file/id')
})

test('public GIS pairs photos by layer AND feature identity without confusing same IDs', async () => {
  const { default: component } = await loadSource('src/components/project/SharedGISMap.vue', {}, undefined, { 'leaflet/dist/leaflet.css': 'export default {}' })
  const vm = { selected: { layerId: 'a', feature: { properties: { ProfileId: '0', __geoport_label: '測點' } } }, snapshot: { media: [
    { id: 'yes', fileId: 'a', featureId: '0', collection: 'featurePhotos', mimeType: 'image/png' },
    { id: 'wrong-layer', fileId: 'b', featureId: '0', collection: 'featurePhotos', mimeType: 'image/png' },
    { id: 'wrong-feature', fileId: 'a', featureId: '1', collection: 'featurePhotos', mimeType: 'image/png' }
  ] } }
  assert.deepEqual(component.computed.selectedPhotos.call(vm).map(photo => photo.id), ['yes'])
})

test('initial layer loading respects manual toggles and does not add a visible layer twice', async () => {
  const { default: component } = await loadSource('src/components/project/SharedGISMap.vue', {}, undefined, { 'leaflet/dist/leaflet.css': 'export default {}' })
  const vm = { ...component.data(), assets: [{ id: 'a' }, { id: 'b' }], controller: new AbortController(), fitAll() {}, fit() {} }
  const loaded = []
  vm.toggle = async asset => { loaded.push(asset.id); vm.touched.add('b') }
  await component.methods.loadInitial.call(vm)
  assert.deepEqual(loaded, ['a'])
  vm.displays.a = { remove() {} }
  vm.layerLoader = () => { throw new Error('Must not reload visible layer') }
  await component.methods.toggle.call(vm, { id: 'a' }, true)
  assert.equal(vm.errors.a, undefined)
})

test('shared map is a map-first read-only surface, not the report document', async () => {
  const page = await readFile(new URL('../src/views/SharedProject.vue', import.meta.url), 'utf8')
  assert.match(page, /SharedGISMap/)
  const source = await readFile(new URL('../src/components/project/SharedGISMap.vue', import.meta.url), 'utf8')
  assert.match(source, /GISPhotoPreview/)
  assert.doesNotMatch(source, /geoman|rustgisLiteApi|localStorage|v-html|type="file"/)
  assert.match(source, /type="checkbox"/)
})

test('clicking a shared feature opens its matching photo directly with reactive state', async t => {
  const { default: component } = await loadSource('src/components/project/SharedGISMap.vue', {}, undefined, { 'leaflet/dist/leaflet.css': 'export default {}' })
  const vm = reactive({ ...component.data(), snapshot: { media: [{ id: 'photo', fileId: 'a', featureId: '0', collection: 'featurePhotos', mimeType: 'image/png', description: '坡面裂縫' }] }, controller: new AbortController(), assetLoader: async () => new Blob(['photo']) })
  for (const [key, value] of Object.entries(component.computed)) Object.defineProperty(vm, key, { get: value.bind(vm) })
  t.mock.method(URL, 'createObjectURL', () => 'blob:photo')
  await component.methods.selectFeature.call(vm, { id: 'a', name: '調查' }, { properties: { ProfileId: '0' } })
  assert.equal(vm.preview.id, 'photo')
  assert.equal(vm.preview.description, '坡面裂縫')
})
