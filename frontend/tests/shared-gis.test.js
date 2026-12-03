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
  const vm = { ...component.data(), ...component.methods, assets: [{ id: 'a' }, { id: 'b' }], controller: new AbortController(), fitAll() {}, fit() {} }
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
  const vm = reactive({ ...component.data(), ...component.methods, snapshot: { media: [{ id: 'photo', fileId: 'a', featureId: '0', collection: 'featurePhotos', mimeType: 'image/png', description: '坡面裂縫' }] }, controller: new AbortController(), assetLoader: async () => new Blob(['photo']) })
  for (const [key, value] of Object.entries(component.computed)) Object.defineProperty(vm, key, { get: value.bind(vm) })
  t.mock.method(URL, 'createObjectURL', () => 'blob:photo')
  await component.methods.selectFeature.call(vm, { id: 'a', name: '調查' }, { properties: { ProfileId: '0' } })
  assert.equal(vm.preview.id, 'photo')
  assert.equal(vm.preview.description, '坡面裂縫')
})

async function hoverVM(overrides = {}) {
  const { default: component } = await loadSource('src/components/project/SharedGISMap.vue', {}, undefined, { 'leaflet/dist/leaflet.css': 'export default {}' })
  const vm = { ...component.data(), snapshot: { media: [] }, shareToken: 'share-only', controller: new AbortController(),
    map: { latLngToContainerPoint: () => ({ x: 310, y: 290 }), getSize: () => ({ x: 320, y: 300 }) },
    ...overrides }
  for (const [key, method] of Object.entries(component.methods)) vm[key] = method.bind(vm)
  return { vm, component }
}

test('shared hover displays the matching legacy photo and description without selecting a feature', async t => {
  const feature = { properties: { ProfileId: 0, __geoport_uid: 'editor-zero', __geoport_label: '<img onerror=alert(1)>' } }
  const photos = [{ id: 'wrong', fileId: 'other', featureId: '0', collection: 'featurePhotos', mimeType: 'image/png' },
    { id: 'yes', fileId: 'layer', featureId: '0', collection: 'featurePhotos', mimeType: 'image/png', name: '現場照片', description: '坡面裂縫' }]
  const calls = []
  const { vm } = await hoverVM({ snapshot: { media: photos }, assetLoader: async photo => { calls.push(photo.id); return new Blob(['image'], { type: 'image/png' }) } })
  t.mock.method(URL, 'createObjectURL', () => 'blob:hover')
  await vm.showFeatureHover({ id: 'layer', name: '調查圖層' }, feature, { lat: 24, lng: 121 }, vm.hoverEpoch)
  assert.equal(vm.selected, null)
  assert.equal(vm.preview, null)
  assert.equal(vm.hoverPhoto.description, '坡面裂縫')
  assert.equal(vm.hoverPhoto.label, '<img onerror=alert(1)>')
  assert.equal(vm.hoverPhoto.url, 'blob:hover')
  assert.ok(vm.hoverPhoto.left >= 0 && vm.hoverPhoto.left + vm.hoverPhoto.width <= 320)
  assert.deepEqual(calls, ['yes'])
})

test('shared hover reads modern photos with the editor key and only share-token authority', async t => {
  const { vm } = await hoverVM()
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(url)
    assert.equal(options.credentials, 'omit')
    assert.equal(options.headers['X-Share-Token'], 'share-only')
    assert.equal(options.headers.Authorization, undefined)
    assert.match(url, /featureId=editor%2Fzero$/)
    return url.includes('/photo/file') ? new Response(new Blob(['image'], { type: 'image/png' }))
      : new Response(JSON.stringify({ success: true, data: { attachments: [{ id: 'photo', kind: 'photo', name: '新附件', description: '現況敘述' }] } }))
  })
  t.mock.method(URL, 'createObjectURL', () => 'blob:modern')
  await vm.showFeatureHover({ id: 'layer', name: '監測站' }, { properties: { ProfileId: 0, __geoport_uid: 'editor/zero' } }, { lat: 24, lng: 121 }, vm.hoverEpoch)
  assert.equal(requests.length, 2)
  assert.equal(vm.hoverPhoto.description, '現況敘述')
  assert.equal(vm.hoverPhoto.label, '監測站')
  assert.equal(vm.selected, null)
})

test('leaving a marker cancels a delayed hover and prevents late photos or leaked URLs', async t => {
  let finish
  const { vm } = await hoverVM({ snapshot: { media: [{ id: 'photo', fileId: 'layer', featureId: '0', collection: 'featurePhotos', mimeType: 'image/png' }] },
    assetLoader: () => new Promise(resolve => { finish = resolve }) })
  const created = t.mock.method(URL, 'createObjectURL', () => 'blob:late')
  const pending = vm.showFeatureHover({ id: 'layer' }, { properties: { ProfileId: 0 } }, { lat: 24, lng: 121 }, vm.hoverEpoch)
  const controller = vm.hoverController
  vm.hideFeatureHover()
  finish(new Blob(['image'], { type: 'image/png' }))
  await pending
  assert.equal(controller.signal.aborted, true)
  assert.equal(vm.hoverPhoto, null)
  assert.equal(created.mock.callCount(), 0)
  vm.hoverPhoto = { url: 'blob:owned' }
  const revoked = t.mock.method(URL, 'revokeObjectURL', () => {})
  vm.hideFeatureHover()
  assert.equal(revoked.mock.calls[0].arguments[0], 'blob:owned')
})

test('empty features show no blank preview and unlabelled feature titles use the layer name', async t => {
  const { vm } = await hoverVM()
  const requests = []
  t.mock.method(globalThis, 'fetch', async url => { requests.push(url); return new Response(JSON.stringify({ success: true, data: { attachments: [] } })) })
  await vm.showFeatureHover({ id: 'layer', name: '調查點' }, { properties: { __geoport_uid: 'empty' } }, { lat: 24, lng: 121 }, vm.hoverEpoch)
  assert.equal(requests.length, 1)
  assert.equal(vm.hoverPhoto, null)
  assert.equal(vm.featureTitle({ name: '調查點' }, { properties: {} }), '調查點')
})

test('layer removal, token changes and unmount clear hover requests and image URLs', async t => {
  const { vm, component } = await hoverVM()
  const revoked = []
  t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url))
  const setHover = url => { vm.hoverPhoto = { url }; vm.hoverController = new AbortController(); return vm.hoverController }
  let controller = setHover('blob:layer')
  vm.displays.layer = { remove() {} }
  await vm.toggle({ id: 'layer' }, false)
  assert.equal(controller.signal.aborted, true)
  controller = setHover('blob:token')
  component.watch.shareToken.call(vm)
  assert.equal(controller.signal.aborted, true)
  controller = setHover('blob:unmount')
  vm.map.remove = () => {}
  component.beforeUnmount.call(vm)
  assert.equal(controller.signal.aborted, true)
  assert.deepEqual(revoked, ['blob:layer', 'blob:token', 'blob:unmount'])
  assert.equal(vm.map, null)
})
