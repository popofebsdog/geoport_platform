import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { loadSource } from './load-source.js'
import { effect, reactive } from 'vue'

const calls = []
globalThis.__liteCalls = calls
const apiStub = `const call=async(method,url,body,options)=>{globalThis.__liteCalls.push({method,url,body,options});return {success:true,data:{id:'layer',revision:3}}};
export default Object.fromEntries(['get','post','put','patch','delete'].map(method=>[method,(url,body,options)=>call(method,url,body,options)]));`
const service = await loadSource('src/services/rustgisLiteApi.js', {}, undefined, { '@/services/api.js': apiStub })
globalThis.__liteCreateFeature = service.createFeature

test('only supported GIS imports and complete loose SHP sets are accepted', () => {
  assert.equal(typeof service.validateImportFiles, 'function')
  const files = (...names) => names.map(name => ({ name }))
  assert.doesNotThrow(() => service.validateImportFiles(files('a.kml', 'b.geojson', 'c.zip', 'd.tiff')))
  assert.doesNotThrow(() => service.validateImportFiles(files('ROAD.SHP', 'road.dbf', 'road.shx', 'road.prj')))
  assert.doesNotThrow(() => service.validateImportFiles(files('roads.json', 'ROAD.SHP', 'road.dbf', 'road.shx', 'road.prj', 'road.cpg')))
  for (const names of [[], ['bad.csv'], ['a.shp'], ['a.dbf'], ['a.shp', 'b.dbf', 'a.shx', 'a.prj']]) {
    assert.throws(() => service.validateImportFiles(files(...names)))
  }
})

test('feature identities are stable strings and unknown properties survive normalization', () => {
  assert.equal(typeof service.prepareGeoJSON, 'function')
  const input = { type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { ProfileId: 0, custom: { keep: true } }, geometry: null },
    { type: 'Feature', properties: { Id: 'legacy' }, geometry: null },
    { type: 'Feature', properties: {}, geometry: null }
  ] }
  const before = JSON.stringify(input)
  const result = service.prepareGeoJSON(input)
  assert.equal(result.geojson.features[0].properties.ProfileId, '0')
  assert.equal(result.geojson.features[1].properties.ProfileId, 'legacy')
  assert.match(result.geojson.features[2].properties.ProfileId, /^[a-f0-9-]{36}$/)
  assert.deepEqual(result.geojson.features[0].properties.custom, { keep: true })
  assert.equal(JSON.stringify(input), before)
  assert.equal(result.changed, true)
  assert.equal(service.prepareGeoJSON(result.geojson).changed, false)
  const feature = service.createFeature({ type: 'Point', coordinates: [121, 24] }, true)
  assert.equal(feature.properties.__geoport_annotation, true)
  assert.equal(typeof feature.properties.ProfileId, 'string')
})

test('duplicate ProfileIds fail visibly rather than breaking photo identity', () => {
  assert.equal(typeof service.prepareGeoJSON, 'function')
  assert.throws(() => service.prepareGeoJSON({ type: 'FeatureCollection', features: [1, 2].map(() => ({
    type: 'Feature', properties: { ProfileId: 'same' }, geometry: null
  })) }), /ProfileId/)
})

test('legacy duplicate photo IDs have distinct editor keys without changing attachment identity', () => {
  const input = { type: 'FeatureCollection', features: ['first', 'second'].map(uid => ({
    type: 'Feature', properties: { Id: 0, ProfileId: '0', __geoport_uid: uid }, geometry: null
  })) }
  const before = JSON.stringify(input)
  const result = service.prepareGeoJSON(input)
  assert.equal(typeof service.editorId, 'function')
  assert.deepEqual(result.geojson.features.map(service.editorId), ['first', 'second'])
  assert.deepEqual(result.geojson.features.map(feature => feature.properties.ProfileId), ['0', '0'])
  assert.equal(JSON.stringify(input), before)
  assert.equal(result.changed, false)
  const invalid = structuredClone(input)
  invalid.features[1].properties.__geoport_uid = 'first'
  assert.throws(() => service.prepareGeoJSON(invalid), /識別|ProfileId/)
  invalid.features[1].properties.__geoport_uid = { invalid: true }
  assert.throws(() => service.prepareGeoJSON(invalid), /識別|ProfileId/)
})

test('JSON API uses the existing already-unwrapped response and sends revision', async () => {
  assert.ok(service.rustgisLiteApi)
  calls.length = 0
  const result = await service.rustgisLiteApi.update('project/a', 'layer/b', { revision: 2, name: 'n', geojson: {} })
  assert.equal(result.revision, 3)
  assert.equal(calls[0].url, '/gis/project%2Fa/layers/layer%2Fb')
  assert.equal(calls[0].body.revision, 2)
  await service.rustgisLiteApi.import('p', [new File(['x'], 'a.kml')])
  assert.equal(calls[1].body.getAll('files').length, 1)
  await service.rustgisLiteApi.attachPhoto('layer', { properties: { ProfileId: 'stable', unknown: 7 } }, new File(['x'], 'photo.jpg', { type: 'image/jpeg' }), 'Photo')
  const form = calls[2].body
  assert.equal(form.get('data_files_id'), 'layer')
  assert.equal(form.get('feature_id'), 'stable')
  assert.equal(JSON.parse(form.get('feature_properties')).unknown, 7)
  await service.rustgisLiteApi.attachPhoto('layer', { properties: { ProfileId: 'stable' } }, new File(['x'], 'photo.jpg', { type: 'image/jpeg' }), 'Photo', undefined, '現場裂縫')
  assert.equal(calls.at(-1).body.get('upload_description'), '現場裂縫')
})

test('downloads use account-aware fetch, not axios blob response interception', async t => {
  assert.ok(service.rustgisLiteApi)
  const old = { window: globalThis.window, localStorage: globalThis.localStorage }
  globalThis.window = { location: { origin: 'https://app.test' } }
  globalThis.localStorage = { getItem: () => 'private-jwt' }
  t.after(() => Object.assign(globalThis, old))
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/gis/p/layers/l/export?format=shp')
    assert.equal(options.credentials, 'include')
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer private-jwt')
    assert.equal(url.includes('private-jwt'), false)
    return new Response('zip', { headers: { 'Content-Type': 'application/zip', 'X-GeoPort-Warning': encodeURIComponent('SHP 欄位名稱上限 10 字元') } })
  })
  const download = await service.rustgisLiteApi.download('p', 'l', 'shp')
  assert.equal(await download.blob.text(), 'zip')
  assert.equal(download.warning, 'SHP 欄位名稱上限 10 字元')
})

test('an unsuccessful JSON response is never treated as a saved result', async () => {
  const { rustgisLiteApi } = await loadSource('src/services/rustgisLiteApi.js', {}, undefined, {
    '@/services/api.js': 'export default {put:async()=>({success:false,message:"Not saved"})}'
  })
  await assert.rejects(rustgisLiteApi.update('p', 'l', {}), /Not saved/)
})

test('native get/create/update have no Axios deadline and retain the caller AbortSignal', async () => {
  calls.length = 0
  const signal = new AbortController().signal
  await service.rustgisLiteApi.get('p', 'l', signal)
  await service.rustgisLiteApi.create('p', { name: 'Layer', geojson: {} }, signal)
  await service.rustgisLiteApi.update('p', 'l', { revision: 1, geojson: {} }, signal)
  for (const config of [calls[0].body, calls[1].options, calls[2].options]) {
    assert.equal(config.timeout, 0)
    assert.equal(config.signal, signal)
  }
})

const componentStubs = {
  '@/services/gisGeometryApi.js': 'export const gisGeometryApi={coordinates:(...args)=>globalThis.__coordinates(...args),measure:(...args)=>globalThis.__measure(...args)}',
  '@/services/rustgisLiteApi.js': `export const prepareGeoJSON=x=>({geojson:x,changed:false}); export const createFeature=(...args)=>globalThis.__liteCreateFeature(...args);
    export const editorId=f=>String(f?.properties?.__geoport_uid??f?.properties?.ProfileId??'');
    export const rustgisLiteApi={update:(...args)=>globalThis.__liteUpdate(...args),get:(...args)=>globalThis.__liteGet(...args),list:(...args)=>globalThis.__liteList(...args),photos:(...args)=>globalThis.__litePhotos(...args),download:(...args)=>globalThis.__liteDownload(...args),updatePhoto:(...args)=>globalThis.__liteUpdatePhoto(...args)};`,
  '@/services/BaseMapService.js': 'export class BaseMapService {}',
  'leaflet': 'export default {geoJSON:(...args)=>globalThis.__liteGeoJSON(...args),divIcon:()=>({}),latLngBounds:bounds=>({isValid:()=>true,bounds})}',
  '@geoman-io/leaflet-geoman-free': '',
  '@geoman-io/leaflet-geoman-free/dist/leaflet-geoman.css': '',
  'leaflet/dist/leaflet.css': '',
  '@lucide/vue': 'export const Bot={},ArrowLeft={},Upload={},Plus={},Save={},RefreshCw={},Download={},Trash2={},MapPin={},Waypoints={},Pentagon={},Type={},MousePointer2={},Pencil={},Check={},X={},Layers={},LocateFixed={},Undo2={},Redo2={},Ruler={},SquareDashed={},Crosshair={}'
}
const component = (await loadSource('src/components/project/RustGISLite.vue', {}, undefined, componentStubs)).default
test('assistant rollback flag hides its launcher without changing existing map tools', async () => {
  assert.equal(component.computed.assistantEnabled(), false)
  const enabled = (await loadSource('src/components/project/RustGISLite.vue', { VITE_GIS_AI_ENABLED: 'true' }, undefined, componentStubs)).default
  assert.equal(enabled.computed.assistantEnabled(), true)
  const disabled = (await loadSource('src/components/project/RustGISLite.vue', { VITE_GIS_AI_ENABLED: 'false' }, undefined, componentStubs)).default
  assert.equal(disabled.computed.assistantEnabled(), false)
  assert.deepEqual(disabled.data().drawingTools.map(item => item.mode), component.data().drawingTools.map(item => item.mode))
})
function context() {
  assert.ok(component)
  const vm = { ...component.data(), canEdit: true, project: { projectId: 'p' }, $emit() {}, $refs: {} }
  for (const [key, method] of Object.entries(component.methods)) vm[key] = method.bind(vm)
  for (const [key, get] of Object.entries(component.computed)) Object.defineProperty(vm, key, { get: get.bind(vm), configurable: true })
  vm.active = true
  vm.activeProjectId = 'p'
  vm.layers = [{ id: 'l', name: 'Draft', kind: 'vector', revision: 2, dirty: true, geojson: { type: 'FeatureCollection', features: [] } }]
  vm.selectedId = 'l'
  vm.stopTool = () => {}
  vm.renderLayer = () => {}
  return vm
}

test('coordinate geometry stays a local undoable draft until explicit save', async () => {
  const vm = historyContext()
  const count = vm.selectedLayer.geojson.features.length
  vm.coordinatesOpen = true
  globalThis.__coordinates = async () => ({ geometry: { type: 'Point', coordinates: [121, 24] } })
  vm.selectFeature = id => { vm.selectedFeatureId = id }
  vm.$nextTick = async () => {}
  await vm.addCoordinates({ type: 'Point', crs: 'EPSG:3826', points: [[250000, 2700000]], label: '監測站' })
  assert.equal(vm.selectedLayer.geojson.features.length, count + 1)
  assert.equal(vm.selectedFeature.properties.__geoport_label, '監測站')
  assert.equal(vm.selectedLayer.dirty, true)
  assert.equal(vm.coordinatesOpen, false)
  vm.undo()
  assert.equal(vm.selectedLayer.geojson.features.length, count)
})

test('read-only measurement never creates a persisted feature', async () => {
  const vm = context()
  vm.canEdit = false
  const count = vm.selectedLayer.geojson.features.length
  vm.tool = 'measureDistance'
  let removed = 0
  vm.map = { pm: { disableDraw() {} } }
  globalThis.__measure = async (_pid, payload) => {
    assert.equal(payload.kind, 'distance')
    assert.deepEqual(payload.points, [[121, 24], [121.001, 24]])
    return { kind: 'distance', metres: 101.75 }
  }
  await vm.onDraw({ layer: { remove() { removed++ }, toGeoJSON: () => ({ geometry: { type: 'LineString', coordinates: [[121, 24], [121.001, 24]] } }) } })
  assert.equal(vm.measurement.metres, 101.75)
  assert.equal(vm.selectedLayer.geojson.features.length, count)
  assert.equal(removed, 0)
  vm.clearMeasurement()
  assert.equal(removed, 1)
})

test('attachment drafts veto feature and layer switching and participate in the leave guard', async () => {
  const vm = context()
  vm.$refs.featureAttachments = { hasPending: () => true, confirmDiscard: () => false }
  vm.attachmentPending.feature = true
  vm.selectedFeatureId = 'original'
  assert.equal(vm.hasPending, true)
  await vm.selectFeature('another')
  assert.equal(vm.selectedFeatureId, 'original')
  assert.equal(vm.activateLayer({ id: 'another' }), false)
  assert.equal(vm.selectedId, 'l')
  assert.equal(vm.confirmDiscard(), false)
})

test('coordinate and attachment tools are visible labels without a duplicate event title row', async () => {
  const source = await readFile(new URL('../src/components/project/RustGISLite.vue', import.meta.url), 'utf8')
  assert.match(source, /class="tool labeled"/)
  assert.match(source, /<span>座標<\/span>/)
  assert.match(source, /<GISAttachmentPanel/)
  assert.doesNotMatch(source, /<header class="gis-header">/)
  assert.match(source, /@submit="addCoordinates"/)
})

test('layer colors participate in save and undo without changing feature identity', async () => {
  const vm = historyContext()
  vm.selectedLayer.color = '#0d9488'
  vm.setLayerColor('#b95142')
  assert.equal(vm.selectedLayer.color, '#b95142')
  assert.equal(vm.selectedLayer.dirty, true)
  vm.undo()
  assert.equal(vm.selectedLayer.color, '#0d9488')
  vm.redo()
  assert.equal(vm.selectedLayer.color, '#b95142')
  let sent
  globalThis.__liteUpdate = async (_pid, id, payload) => { sent = payload; return { ...payload, id, revision: 3, kind: 'vector' } }
  await vm.saveLayer()
  assert.equal(sent.color, '#b95142')
  assert.equal(vm.selectedLayer.color, '#b95142')
  assert.equal(vm.selectedFeature.properties.ProfileId, 'photo-key')
});

test('color changes style the existing display without replacing an active geometry editor', () => {
  const vm = historyContext()
  let color
  const display = { layer: { setStyle(value) { color = value.color } }, features: new Map([['photo-key', { setIcon() {} }]]) }
  vm.displays.set('l', display)
  vm.renderLayer = () => { throw new Error('Active editable objects must not be replaced') }
  vm.tool = 'edit'
  vm.setLayerColor('#b95142')
  assert.equal(color, '#b95142')
  assert.equal(vm.displays.get('l'), display)
  assert.equal(vm.tool, 'edit')
});

test('drawing stays local until explicit confirmation persists the selected layer', async () => {
  const vm = historyContext()
  let writes = 0
  globalThis.__liteUpdate = async (_pid, id, payload) => { writes++; return { ...payload, id, kind: 'vector', revision: 8 } }
  vm.tool = 'Marker'
  vm.onDraw({ layer: { toGeoJSON: () => ({ geometry: { type: 'Point', coordinates: [122, 25] } }), remove() {} } })
  assert.equal(writes, 0)
  assert.equal(vm.selectedLayer.dirty, true)
  vm.finishTool = () => { vm.tool = 'select'; return true }
  assert.equal(await vm.confirmChanges(), true)
  assert.equal(writes, 1)
  assert.equal(vm.selectedLayer.revision, 8)
  assert.equal(vm.selectedLayer.dirty, false)
})

test('confirm refuses incomplete geometry, read-only users and stale revisions without writing', async () => {
  const vm = historyContext()
  let writes = 0
  vm.saveLayer = async () => { writes++ }
  vm.tool = 'Polygon'
  vm.finishTool = () => false
  assert.equal(await vm.confirmChanges(), false)
  assert.equal(vm.tool, 'Polygon')
  vm.finishTool = () => true
  vm.selectedLayer.conflict = true
  assert.equal(await vm.confirmChanges(), false)
  vm.selectedLayer.conflict = false
  vm.canEdit = false
  assert.equal(await vm.confirmChanges(), false)
  assert.equal(writes, 0)
})

test('cancel reloads only the selected layer and preserves another layer draft and photo identities', async t => {
  const vm = historyContext()
  const saved = { id: 'l', name: 'Server layer', revision: 9, kind: 'vector', color: '#0d9488', geojson: JSON.parse(JSON.stringify(vm.selectedLayer.geojson)) }
  vm.setLabel('Pending label')
  vm.commitHistory(vm.selectedLayer)
  const other = vm.model({ ...saved, id: 'other', geojson: JSON.parse(JSON.stringify(saved.geojson)) })
  other.dirty = true
  other.geojson.features[0].properties.__geoport_label = 'Other unsaved label'
  vm.layers.push(other)
  let request
  globalThis.__liteGet = async (pid, id) => { request = { pid, id }; return saved }
  const previous = globalThis.window
  globalThis.window = { confirm: () => true }
  t.after(() => { globalThis.window = previous })
  assert.equal(await vm.discardLayerChanges(), true)
  assert.deepEqual(request, { pid: 'p', id: 'l' })
  assert.equal(vm.selectedLayer.name, 'Server layer')
  assert.equal(vm.selectedLayer.revision, 9)
  assert.equal(vm.selectedLayer.dirty, false)
  assert.equal(vm.selectedFeature.properties.ProfileId, 'photo-key')
  assert.equal(vm.selectedFeature.properties.__geoport_label, 'Original label')
  assert.equal(other.dirty, true)
  assert.equal(other.geojson.features[0].properties.__geoport_label, 'Other unsaved label')
  assert.equal(vm.canUndo, false)
})

test('a declined or failed cancel keeps unsaved features and conflict state intact', async t => {
  const vm = historyContext()
  vm.setLabel('Keep this draft')
  vm.selectedLayer.conflict = true
  const previous = globalThis.window
  globalThis.window = { confirm: () => false }
  t.after(() => { globalThis.window = previous })
  let reads = 0
  globalThis.__liteGet = async () => { reads++; throw new Error('Offline') }
  assert.equal(await vm.discardLayerChanges(), false)
  assert.equal(reads, 0)
  globalThis.window.confirm = () => true
  assert.equal(await vm.discardLayerChanges(), false)
  assert.equal(reads, 1)
  assert.equal(vm.selectedFeature.properties.__geoport_label, 'Keep this draft')
  assert.equal(vm.selectedLayer.dirty, true)
  assert.equal(vm.selectedLayer.conflict, true)
  assert.equal(vm.busy, false)
})

test('failed cancellation never disables an unfinished native sketch or clears the leave guard', async t => {
  const vm = historyContext()
  vm.stopTool = component.methods.stopTool.bind(vm)
  vm.tool = 'Polygon'
  let disabled = 0
  vm.map = { pm: { disableDraw() { disabled++ } } }
  const previous = globalThis.window
  globalThis.window = { confirm: () => true }
  t.after(() => { globalThis.window = previous })
  globalThis.__liteGet = async () => { throw new Error('Offline') }
  assert.equal(await vm.discardLayerChanges(), false)
  assert.equal(disabled, 0)
  assert.equal(vm.tool, 'Polygon')
  assert.equal(vm.hasUnsaved, true)
})

test('native finish success without a create event cannot discard a degenerate sketch or save other edits', async () => {
  const vm = historyContext()
  vm.stopTool = component.methods.stopTool.bind(vm)
  vm.tool = 'Polygon'
  vm.setLabel('Existing draft')
  let disabled = 0, writes = 0
  vm.map = { pm: { finishDraw: () => true, disableDraw() { disabled++ } } }
  vm.saveLayer = async () => { writes++ }
  assert.equal(await vm.confirmChanges(), false)
  assert.equal(vm.tool, 'Polygon')
  assert.equal(disabled, 0)
  assert.equal(writes, 0)
  assert.equal(vm.selectedFeature.properties.__geoport_label, 'Existing draft')
})

test('single-feature deletion removes only the selected editor identity and is reversible', t => {
  const vm = historyContext()
  const first = vm.selectedFeature
  first.properties.__geoport_uid = 'first'
  const second = JSON.parse(JSON.stringify(first))
  second.properties.__geoport_uid = 'second'
  vm.selectedLayer.geojson.features.push(second)
  vm.selectedFeatureId = 'first'
  const previous = globalThis.window
  globalThis.window = { confirm: () => true }
  t.after(() => { globalThis.window = previous })
  vm.removeFeature()
  assert.deepEqual(vm.selectedLayer.geojson.features.map(service.editorId), ['second'])
  vm.undo()
  assert.deepEqual(vm.selectedLayer.geojson.features.map(service.editorId), ['first', 'second'])
  assert.deepEqual(vm.selectedLayer.geojson.features.map(feature => feature.properties.ProfileId), ['photo-key', 'photo-key'])
})

test('confirmation bar names its target layer and feature details expose single-feature deletion', async () => {
  const source = await readFile(new URL('../src/components/project/RustGISLite.vue', import.meta.url), 'utf8')
  assert.match(source, /class="gis-pending-changes"/)
  assert.match(source, /aria-label="確認變更"[^>]*@click="confirmChanges"/)
  assert.match(source, /aria-label="取消變更"[^>]*@click="discardLayerChanges"/)
  assert.match(source, /aria-label="刪除此圖徵"[^>]*@click="removeFeature"/)
})

test('revision conflict preserves dirty geometry and never retries an overwrite', async () => {
  const vm = context()
  let count = 0
  globalThis.__liteUpdate = async () => { count++; throw { response: { status: 409 } } }
  await vm.saveLayer()
  assert.equal(count, 1)
  assert.equal(vm.layers[0].revision, 2)
  assert.equal(vm.layers[0].dirty, true)
  assert.equal(vm.layers[0].conflict, true)
  assert.match(vm.error, /衝突/)
  await vm.saveLayer()
  assert.equal(count, 1)
})

test('successful explicit save adopts the server revision and clears dirty state', async () => {
  const vm = context()
  globalThis.__liteUpdate = async (pid, id, payload) => ({ ...payload, id, revision: 3, kind: 'vector' })
  await vm.saveLayer()
  assert.equal(vm.layers[0].revision, 3)
  assert.equal(vm.layers[0].dirty, false)
  assert.equal(vm.layers[0].status, 'saved')
})

test('feature details expose an explicit persistent save and in-page photo preview', async () => {
  const source = await readFile(new URL('../src/components/project/RustGISLite.vue', import.meta.url), 'utf8')
  assert.match(source, /aria-label="儲存圖徵"[^>]*@click="confirmChanges"/)
  assert.match(source, /aria-label="儲存選定圖層"[^>]*@click="confirmChanges"/)
  assert.match(source, /@click="openPhotoPreview\(photo\)"/)
  assert.match(source, /<GISPhotoPreview[^>]*:photo="previewPhoto"/)
})

test('photo preview only accepts managed photo URLs and does not open a new tab', () => {
  const vm = context()
  assert.equal(typeof vm.openPhotoPreview, 'function')
  vm.photoUrl = path => path === 'uploads/p.png' ? '/uploads/p.png' : ''
  vm.openPhotoPreview({ storage_path: 'https://untrusted.invalid/p.png', upload_name: 'Unsafe' })
  assert.equal(vm.previewPhoto, null)
  vm.openPhotoPreview({ storage_path: 'uploads/p.png', upload_name: 'Field photo' })
  assert.deepEqual(vm.previewPhoto, { url: '/uploads/p.png', name: 'Field photo', description: '' })
})

test('photo URLs cannot point at arbitrary same-origin API routes', t => {
  const vm = context()
  const previous = globalThis.window
  globalThis.window = { location: { origin: 'https://app.test' } }
  t.after(() => { globalThis.window = previous })
  assert.equal(vm.photoUrl('uploads/photo.png'), '/uploads/photo.png')
  assert.equal(vm.photoUrl('data/photo.png'), '/data/photo.png')
  assert.equal(vm.photoUrl('/api/auth/me'), '')
  assert.equal(vm.photoUrl('uploads/../private.png'), '')
  assert.equal(vm.photoUrl('https://elsewhere.invalid/photo.png'), '')
})

test('hover preview includes a photo description without changing the selected feature', async () => {
  const vm = historyContext()
  assert.equal(typeof vm.showFeatureHover, 'function')
  vm.photoUrl = path => path === 'uploads/p.png' ? '/uploads/p.png' : ''
  vm.photos = [{ storage_path: 'uploads/p.png', upload_name: 'Photo', upload_type: 'image', upload_description: '現場裂縫' }]
  vm.selectedFeature.properties.__geoport_label = '<img onerror=alert(1)>'
  vm.map = { getSize: () => ({ x: 160, y: 500 }), latLngToContainerPoint: () => ({ x: 50, y: 100 }) }
  vm.$refs.mapElement = { offsetTop: 38 }
  const latlng = { lat: 24, lng: 121 }
  await vm.showFeatureHover(vm.selectedLayer, 'photo-key', latlng, vm.hoverEpoch)
  assert.equal(vm.hoverPhoto.description, '現場裂縫')
  assert.equal(vm.hoverPhoto.label, '<img onerror=alert(1)>')
  assert.equal(vm.selectedFeatureId, 'photo-key')
  assert.equal(vm.hoverPhoto.width <= 144, true)
  vm.hideFeatureHover()
  assert.equal(vm.hoverPhoto, null)
})

test('late photo responses cannot open a popup for a different selected feature', async () => {
  const vm = historyContext()
  let resolve
  vm.loadPhotos = () => new Promise(done => { resolve = done })
  let popups = 0
  vm.openPhotoPreview = () => { popups++ }
  vm.photos = [{ storage_path: 'uploads/p.png' }]
  const request = vm.selectFeature('photo-key', 'gallery')
  vm.selectedFeatureId = 'another-feature'
  resolve()
  await request
  assert.equal(popups, 0)
})

test('clicking a mapped feature opens its photo gallery directly', async () => {
  const vm = historyContext()
  vm.loadPhotos = async () => { vm.photos = [{ storage_path: 'uploads/p.png', upload_description: 'Description' }] }
  vm.photoUrl = () => '/uploads/p.png'
  await vm.selectFeature('photo-key', 'gallery')
  assert.equal(vm.previewPhoto.description, 'Description')
  assert.equal(vm.previewPhotos.length, 1)
})

test('photo selection opens an upload draft instead of posting without a description', async t => {
  const vm = historyContext()
  vm.$nextTick = async () => {}
  let opened = 0
  vm.$refs.photoUploadDialog = { showModal() { opened++ }, close() {}, open: false }
  t.mock.method(URL, 'createObjectURL', () => 'blob:preview')
  t.mock.method(URL, 'revokeObjectURL', () => {})
  const file = new File(['image'], 'photo.png', { type: 'image/png' })
  await vm.attachPhoto({ target: { files: [file], value: 'selected' } })
  assert.equal(opened, 1)
  assert.equal(vm.photoDraft.file, file)
  assert.equal(vm.photoDraft.description, '')
  assert.equal(vm.hasPending, true)
  vm.cancelPhotoDraft()
  assert.equal(vm.photoDraft, null)
})

test('photo description updates use PATCH without replacing photo files or their feature binding', async () => {
  calls.length = 0
  await service.rustgisLiteApi.updatePhoto('photo/id', 'Revised description')
  assert.equal(calls[0].method, 'patch')
  assert.equal(calls[0].url, '/data/feature/photo%2Fid')
  assert.deepEqual(calls[0].body, { upload_description: 'Revised description' })
})

test('existing photo descriptions can be edited and saved without another upload', async () => {
  const vm = historyContext()
  const photo = { upload_id: 'photo-id', storage_path: 'uploads/p.png', upload_name: 'p.png', upload_description: 'Old' }
  vm.photos = [photo]
  vm.photoUrl = () => '/uploads/p.png'
  vm.$nextTick = async () => {}
  vm.$refs.photoUploadDialog = { showModal() {}, close() {} }
  assert.equal(typeof vm.editPhotoDescription, 'function')
  await vm.editPhotoDescription(photo)
  assert.equal(vm.photoDraft.uploadId, 'photo-id')
  assert.equal(vm.photoDraft.file, null)
  vm.photoDraft.description = 'Revised'
  let changed
  globalThis.__liteUpdatePhoto = async (id, description) => { changed = { id, description } }
  vm.loadPhotos = async () => { vm.photos = [{ ...photo, upload_description: 'Revised' }] }
  await vm.confirmPhotoUpload()
  assert.deepEqual(changed, { id: 'photo-id', description: 'Revised' })
  assert.equal(vm.photoDraft, null)
  assert.equal(vm.photos[0].upload_description, 'Revised')
})

test('feature options always show an ordinal plus a label, never substitute raw IDs', () => {
  const vm = context()
  assert.equal(typeof vm.featureOptionLabel, 'function')
  const feature = { properties: { ProfileId: 'raw-uuid' } }
  assert.equal(vm.featureOptionLabel(feature, 0), '001 | 未命名')
  feature.properties.__geoport_label = '裂縫 A'
  assert.equal(vm.featureOptionLabel(feature, 0), '001 | 裂縫 A')
  assert.equal(feature.properties.ProfileId, 'raw-uuid')
})

test('selection and label undo distinguish legacy features sharing the same photo ID', async () => {
  const vm = historyContext()
  const geojson = { type: 'FeatureCollection', features: ['first', 'second'].map((uid, index) => ({
    type: 'Feature', properties: { Id: 0, ProfileId: '0', __geoport_uid: uid, __geoport_label: uid },
    geometry: { type: 'Point', coordinates: [121 + index / 100, 24] }
  })) }
  vm.layers = [vm.model({ id: 'l', name: 'Legacy', kind: 'vector', revision: 1, geojson })]
  vm.selectedId = 'l'
  let photoKey
  vm.loadPhotos = component.methods.loadPhotos.bind(vm)
  globalThis.__litePhotos = async (_fileId, featureId) => { photoKey = featureId; return [] }
  await vm.selectFeature('second')
  assert.equal(vm.selectedFeature.properties.__geoport_uid, 'second')
  assert.equal(photoKey, '0')
  vm.setLabel('Updated second')
  vm.commitHistory(vm.selectedLayer)
  assert.equal(vm.selectedLayer.geojson.features[0].properties.__geoport_label, 'first')
  vm.undo()
  assert.equal(vm.selectedLayer.geojson.features[1].properties.__geoport_label, 'second')
  vm.redo()
  assert.equal(vm.selectedLayer.geojson.features[1].properties.__geoport_label, 'Updated second')
  assert.equal(vm.selectedLayer.geojson.features[1].properties.ProfileId, '0')
})

test('hover on an unselected legacy feature fetches its photo key, not its editor key', async () => {
  const vm = historyContext()
  vm.selectedLayer.geojson.features[0].properties = { ProfileId: '0', __geoport_uid: 'legacy-editor-key' }
  vm.selectedFeatureId = ''
  vm.photos = []
  let photoKey
  globalThis.__litePhotos = async (_fileId, id) => { photoKey = id; return [] }
  await vm.showFeatureHover(vm.selectedLayer, 'legacy-editor-key', { lat: 24, lng: 121 }, vm.hoverEpoch)
  assert.equal(photoKey, '0')
})

test('hover preview height follows its content rather than a fixed container', async () => {
  const { parse } = await import('@vue/compiler-sfc')
  const { default: postcss } = await import('postcss')
  const source = await readFile(new URL('../src/components/project/RustGISLite.vue', import.meta.url), 'utf8')
  const css = postcss.parse(parse(source).descriptor.styles[0].content)
  const rule = css.nodes.find(node => node.type === 'rule' && node.selector === '.gis-hover-preview')
  assert.equal(rule.nodes.some(node => node.prop === 'height' || node.prop === 'min-height'), false)
})

test('saving a hidden layer preserves its visibility setting', async () => {
  const vm = context()
  vm.layers[0].visible = false
  globalThis.__liteUpdate = async (pid, id, payload) => ({ ...payload, id, revision: 3, kind: 'vector' })
  await vm.saveLayer()
  assert.equal(vm.layers[0].visible, false)
})

test('a metadata-only save response reloads authoritative vector geometry', async () => {
  const vm = context()
  globalThis.__liteUpdate = async () => ({ id: 'l', kind: 'vector', name: 'Draft', revision: 3 })
  globalThis.__liteGet = async () => ({ id: 'l', kind: 'vector', name: 'Draft', revision: 3, geojson: { type: 'FeatureCollection', features: [] } })
  await vm.saveLayer()
  assert.equal(vm.layers[0].dirty, false)
  assert.equal(vm.layers[0].revision, 3)
  assert.equal(vm.layers[0].geojson.type, 'FeatureCollection')
})

test('failed save retains all edits and reports error instead of saved', async () => {
  const vm = context()
  const draft = vm.layers[0].geojson
  globalThis.__liteUpdate = async () => { throw new Error('Network unavailable') }
  await vm.saveLayer()
  assert.equal(vm.layers[0].dirty, true)
  assert.equal(vm.layers[0].geojson, draft)
  assert.equal(vm.layers[0].status, 'error')
  assert.match(vm.error, /Network/)
})

test('native engine queue unavailability surfaces the 503 message without clearing edits', async () => {
  const vm = context()
  globalThis.__liteUpdate = async () => { throw { response: { status: 503, data: { message: 'RustGIS queue busy' } } } }
  await vm.saveLayer()
  assert.equal(vm.selectedLayer.dirty, true)
  assert.equal(vm.selectedLayer.revision, 2)
  assert.equal(vm.selectedLayer.status, 'error')
  assert.equal(vm.error, 'RustGIS queue busy')
})

test('late save after project switch cannot alter the next project', async () => {
  const vm = context()
  let finish
  globalThis.__liteUpdate = () => new Promise(resolve => { finish = resolve })
  const saving = vm.saveLayer()
  vm.epoch++
  vm.project = { projectId: 'next' }
  vm.activeProjectId = 'next'
  vm.layers = [{ id: 'next-layer', revision: 9, dirty: true }]
  finish({ id: 'l', revision: 3 })
  await saving
  assert.equal(vm.layers[0].id, 'next-layer')
  assert.equal(vm.layers[0].revision, 9)
  assert.equal(vm.layers[0].dirty, true)
})

test('map event mutations update reactive layer state immediately', () => {
  const vm = context()
  const layer = vm.model({ id: 'map-layer', kind: 'vector', geojson: { type: 'FeatureCollection', features: [] } })
  const state = reactive({ layers: [layer] })
  let dirty
  effect(() => { dirty = state.layers[0].dirty })
  vm.stageChange(layer, 'name')
  layer.name = 'Changed by a map event'
  vm.markDirty(layer)
  assert.equal(dirty, true)
})

test('late project list cannot clear or populate a newer project', async () => {
  const vm = context()
  let finish
  globalThis.__liteList = () => new Promise(resolve => { finish = resolve })
  const loading = vm.loadProject()
  vm.epoch++
  vm.activeProjectId = 'next'
  vm.project = { projectId: 'next' }
  vm.layers = [{ id: 'next-layer' }]
  finish({ engine: { available: true }, layers: [{ id: 'old' }] })
  await loading
  assert.deepEqual(vm.layers, [{ id: 'next-layer' }])
})

const vector = id => ({ id, name: id, kind: 'vector', revision: 1, geojson: { type: 'FeatureCollection', features: [
  { type: 'Feature', properties: { ProfileId: `${id}-feature` }, geometry: { type: 'Point', coordinates: [121, 24] } }
] } })
async function lazyContext() {
  const vm = context()
  vm.map = {}
  const gets = [], renders = [], fits = []
  globalThis.__liteList = async () => ({ engine: { available: true }, layers: [
    { id: 'a', name: 'Large vector A', kind: 'vector', revision: 1 },
    vector('b'),
    { id: 'r', name: 'Large raster', kind: 'raster', revision: 1, storagePath: 'uploads/large.tif' }
  ] })
  globalThis.__liteGet = async (pid, id) => { gets.push(id); return vector(id) }
  vm.renderLayer = async layer => {
    renders.push(layer.id)
    vm.displays.set(layer.id, { layer: { addTo() {}, remove() {} }, features: new Map() })
  }
  vm.fitLayer = () => { fits.push(vm.selectedId) }
  await vm.loadProject()
  return { vm, gets, renders, fits }
}

test('initial project load retains hidden metadata only, without vector GETs or raster rendering', async () => {
  const { vm, gets, renders, fits } = await lazyContext()
  assert.deepEqual(gets, [])
  assert.deepEqual(renders, [])
  assert.deepEqual(fits, [])
  assert.equal(vm.layers.length, 3)
  assert.ok(vm.layers.every(layer => layer.visible === false && layer.loaded === false && !layer.geojson && !layer.history))
  assert.equal(vm.selectedId, '')
  assert.equal(vm.busy, false)
})

test('a layer name click requests only that vector and reuses its draft when shown again', async () => {
  const { vm, gets, renders, fits } = await lazyContext()
  gets.length = renders.length = fits.length = 0
  const layer = vm.layers.find(layer => layer.id === 'b')
  await vm.selectLayer(layer)
  assert.deepEqual(gets, ['b'])
  assert.deepEqual(renders, ['b'])
  assert.deepEqual(fits, ['b'])
  vm.selectedFeatureId = 'b-feature'
  vm.setLabel('Unsaved label')
  vm.commitHistory(layer)
  await vm.toggleLayer(layer, false)
  await vm.selectLayer(layer)
  assert.deepEqual(gets, ['b'])
  assert.equal(layer.geojson.features[0].properties.__geoport_label, 'Unsaved label')
  assert.equal(layer.visible, true)
  assert.equal(layer.dirty, true)
})

test('turning a layer on loads and selects only that layer; hiding it never fetches', async () => {
  const { vm, gets, renders } = await lazyContext()
  gets.length = renders.length = 0
  const a = vm.layers.find(layer => layer.id === 'a')
  await vm.toggleLayer(a, false)
  assert.deepEqual(gets, [])
  await vm.toggleLayer(a, true)
  assert.equal(vm.selectedId, 'a')
  assert.deepEqual(gets, ['a'])
  assert.deepEqual(renders, ['a'])
  assert.equal(vm.layers.find(layer => layer.id === 'r').visible, false)
})

test('closing aborts the selected vector request and rejects its late result', async () => {
  const { vm } = await lazyContext()
  let finish, signal
  globalThis.__liteGet = (pid, id, requestSignal) => { signal = requestSignal; return new Promise(resolve => { finish = resolve }) }
  const layer = vm.layers.find(layer => layer.id === 'a')
  const loading = vm.selectLayer(layer)
  assert.equal(typeof finish, 'function')
  assert.equal(vm.busy, true)
  assert.equal(vm.canWork, false)
  vm.confirmDiscard = () => true
  vm.requestClose()
  assert.equal(signal.aborted, true)
  finish(vector('a'))
  await loading
  assert.equal(vm.displays.size, 0)
  assert.equal(layer.geojson, undefined)
})

test('hide/show races discard the older vector result without ending the newer load', async () => {
  const { vm, renders } = await lazyContext()
  renders.length = 0
  const pending = []
  globalThis.__liteGet = (pid, id, signal) => new Promise(resolve => { pending.push({ resolve, signal }) })
  const layer = vm.layers.find(layer => layer.id === 'a')
  const first = vm.toggleLayer(layer, true)
  assert.equal(pending.length, 1)
  await vm.toggleLayer(layer, false)
  assert.equal(pending[0].signal.aborted, true)
  const second = vm.toggleLayer(layer, true)
  assert.equal(pending.length, 2)
  pending[0].resolve({ ...vector('a'), name: 'Obsolete' })
  await first
  assert.equal(vm.busy, true)
  assert.deepEqual(renders, [])
  pending[1].resolve({ ...vector('a'), name: 'Current' })
  await second
  assert.equal(layer.name, 'Current')
  assert.equal(vm.busy, false)
  assert.deepEqual(renders, ['a'])
})

test('reloading a project prevents a prior layer response from populating its new list', async () => {
  const { vm, renders } = await lazyContext()
  renders.length = 0
  let finish
  globalThis.__liteGet = () => new Promise(resolve => { finish = resolve })
  const old = vm.layers.find(layer => layer.id === 'a')
  const loading = vm.selectLayer(old)
  assert.equal(typeof finish, 'function')
  await vm.loadProject()
  finish(vector('a'))
  await loading
  assert.equal(vm.selectedId, '')
  assert.ok(vm.layers.every(layer => layer.visible === false && !layer.geojson))
  assert.deepEqual(renders, [])
})

test('new and imported vector bodies show immediately without downloading existing hidden sources', async () => {
  const { vm, gets, renders, fits } = await lazyContext()
  gets.length = renders.length = fits.length = 0
  await vm.addLayers(async () => vector('new'), false)
  await vm.addLayers(async () => ({ layers: [vector('imported')] }), true)
  assert.deepEqual(gets, [])
  assert.deepEqual(renders, ['new', 'imported'])
  assert.deepEqual(fits, ['new', 'imported'])
  assert.ok(vm.layers.filter(layer => ['a', 'b', 'r'].includes(layer.id)).every(layer => !layer.visible && !layer.loaded))
})

test('a failed selected vector stays hidden and retry does not request any other layer', async () => {
  const { vm, gets } = await lazyContext()
  const layer = vm.layers.find(layer => layer.id === 'a')
  globalThis.__liteGet = async (pid, id) => { gets.push(id); throw new Error('RustGIS busy') }
  await vm.selectLayer(layer)
  assert.equal(layer.visible, false)
  assert.equal(layer.loaded, false)
  assert.equal(layer.status, 'error')
  assert.equal(vm.busy, false)
  assert.equal(vm.error, 'RustGIS busy')
  globalThis.__liteGet = async (pid, id) => { gets.push(id); return vector(id) }
  await vm.selectLayer(layer)
  assert.deepEqual(gets, ['a', 'a'])
  assert.equal(layer.loaded, true)
  assert.equal(vm.error, '')
})

test('hiding an in-flight raster suppresses its tiles and a later show uses fresh TiTiler bounds', async () => {
  const { vm, gets } = await lazyContext()
  vm.renderLayer = component.methods.renderLayer.bind(vm)
  const pending = []
  let created = 0
  vm.rasterService = {
    fetchTiTilerBounds: () => new Promise(resolve => { pending.push(resolve) }),
    createTiTilerLayer() { created++; return { addTo() {}, remove() {} } }
  }
  const layer = vm.layers.find(layer => layer.id === 'r')
  const first = vm.toggleLayer(layer, true)
  assert.equal(pending.length, 1)
  await vm.toggleLayer(layer, false)
  pending[0]({ response: { ok: true }, bounds: [[24, 121], [25, 122]] })
  await first
  assert.equal(created, 0)
  assert.equal(vm.displays.has('r'), false)
  const second = vm.toggleLayer(layer, true)
  assert.equal(pending.length, 2)
  pending[1]({ response: { ok: true }, bounds: [[24, 121], [25, 122]] })
  await second
  assert.equal(created, 1)
  assert.equal(layer.visible, true)
  assert.deepEqual(gets, [])
  let fitted
  vm.map.fitBounds = bounds => { fitted = bounds }
  component.methods.fitLayer.call(vm)
  assert.deepEqual(fitted.bounds, [[24, 121], [25, 122]])
})

test('cancelled project switch keeps editing disabled until a fresh load', () => {
  const vm = context()
  vm.controller = new AbortController()
  vm.controller.abort()
  assert.equal(vm.canWork, false)
})

test('late photos cannot replace photos for a newer selection', async () => {
  const vm = context()
  vm.layers[0].dirty = false
  vm.layers[0].geojson.features = [{ properties: { ProfileId: 'one' }, geometry: null }]
  vm.selectedFeatureId = 'one'
  let finish
  globalThis.__litePhotos = () => new Promise(resolve => { finish = resolve })
  const loading = vm.loadPhotos()
  vm.photoEpoch++
  vm.photos = [{ upload_id: 'new' }]
  finish([{ upload_id: 'old', upload_type: 'image' }])
  await loading
  assert.deepEqual(vm.photos, [{ upload_id: 'new' }])
})

test('late TiTiler bounds cannot create a raster on the next project map', async () => {
  const vm = context()
  vm.map = {}
  const layer = { id: 'r', name: 'Raster', kind: 'raster', storagePath: 'uploads/a.tif', visible: true }
  vm.layers = [layer]
  let finish, created = 0
  vm.rasterService = { fetchTiTilerBounds: () => new Promise(resolve => { finish = resolve }), createTiTilerLayer() { created++ } }
  const loading = component.methods.renderLayer.call(vm, layer)
  vm.epoch++
  assert.equal(typeof finish, 'function')
  finish({ response: { ok: true }, bounds: [[24, 121], [25, 122]] })
  await loading
  assert.equal(created, 0)
  assert.equal(vm.displays.size, 0)
})

test('raster attribution does not interpret an imported layer name as HTML', async () => {
  const vm = context()
  vm.map = {}
  const layer = { id: 'r', name: '<img src=x onerror=alert(1)>', kind: 'raster', storagePath: 'uploads/a.tif', visible: true }
  vm.layers = [layer]
  let metadata
  vm.rasterService = { async fetchTiTilerBounds() { return { response: { ok: true }, bounds: [[24, 121], [25, 122]] } },
    createTiTilerLayer(url, value) { metadata = value; return { addTo() {} } } }
  await component.methods.renderLayer.call(vm, layer)
  assert.equal(metadata.name, 'GeoTIFF')
})

test('missing, offline and invalid TiTiler responses never fall back to a full TIFF download', async () => {
  const vm = context()
  vm.map = {}
  const layer = { id: 'r', name: 'Raster', kind: 'raster', storagePath: 'uploads/a.tif', visible: true }
  vm.layers = [layer]
  for (const result of [null, { response: { ok: false, status: 503 }, bounds: null }, { response: { ok: true }, bounds: null }, new Error('offline')]) {
    let fullDownloads = 0, created = 0
    vm.rasterService = {
      async fetchTiTilerBounds() { if (result instanceof Error) throw result; return result },
      loadGeoTIFF() { fullDownloads++ }, createTiTilerLayer() { created++ }
    }
    await assert.rejects(component.methods.renderLayer.call(vm, layer), /TiTiler/)
    assert.equal(fullDownloads, 0)
    assert.equal(created, 0)
  }
})

test('standalone TiTiler layer creation uses imported Leaflet without a global L', async t => {
  const previous = { L: globalThis.L, window: globalThis.window, document: globalThis.document }
  delete globalThis.L
  globalThis.window = { location: { origin: 'http://localhost' } }
  globalThis.document = { getElementById: () => ({}) }
  t.after(() => Object.assign(globalThis, previous))
  globalThis.__liteTile = { on() { return this }, createTile() {} }
  const { BaseMapService } = await loadSource('src/services/BaseMapService.js', { VITE_TITILER_URL: '/titiler' }, undefined, {
    'leaflet': 'export default {latLngBounds:bounds=>({bounds}),tileLayer:(url,options)=>{globalThis.__liteTile.url=url;globalThis.__liteTile.options=options;return globalThis.__liteTile}}'
  })
  const rasterService = new BaseMapService({})
  const layer = rasterService.createTiTilerLayer('/uploads/display_cog.tif', { name: 'GeoTIFF' }, [[24, 121], [25, 122]])
  assert.equal(layer, globalThis.__liteTile)
  assert.match(layer.url, /^\/titiler\/cog\/tiles\/WebMercatorQuad/)
  assert.deepEqual(layer.options.bounds.bounds, [[24, 121], [25, 122]])
  assert.equal(globalThis.L, undefined)
})

test('editing a label preserves all unknown feature properties', () => {
  const vm = context()
  vm.layers[0].geojson.features = [{ properties: { ProfileId: 'p', unknown: { nested: 'keep' } }, geometry: null }]
  vm.selectedFeatureId = 'p'
  vm.setLabel('New label')
  assert.deepEqual(vm.selectedFeature.properties, { ProfileId: 'p', unknown: { nested: 'keep' }, __geoport_label: 'New label' })
})

test('point edit mode cannot remove a marker without updating the saved feature collection', () => {
  const vm = context()
  vm.layers[0].geojson.features = [{ properties: { ProfileId: 'p' }, geometry: { type: 'Point', coordinates: [121, 24] } }]
  vm.selectedFeatureId = 'p'
  let options
  vm.displays.set('l', { features: new Map([['p', { pm: { enable(value) { options = value } } }]]) })
  vm.setTool('edit')
  assert.equal(options.preventMarkerRemoval, true)
})

test('close and browser reload protect unsaved edits', () => {
  const vm = context()
  let emitted = false
  vm.$emit = () => { emitted = true }
  const old = globalThis.window
  globalThis.window = { confirm: () => false }
  try {
    vm.requestClose()
    assert.equal(emitted, false)
    let prevented = false
    const event = { preventDefault() { prevented = true } }
    vm.beforeUnload(event)
    assert.equal(prevented, true)
    assert.equal(event.returnValue, '')
  } finally { globalThis.window = old }
})

function historyContext() {
  const vm = context()
  vm.layers = [vm.model({ id: 'l', name: 'Original', revision: 7, kind: 'vector', geojson: {
    type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [121, 24] },
      properties: { ProfileId: 'photo-key', __geoport_label: 'Original label', unknown: { keep: true } } }]
  } })]
  vm.selectedFeatureId = 'photo-key'
  vm.loadPhotos = () => {}
  return vm
}

for (const mib of [3, 19]) {
  test(`${mib} MiB layer label undo/redo keeps photo identity without retaining whole-layer snapshots`, () => {
    const vm = historyContext()
    const raw = { id: 'l', name: 'Large layer', kind: 'vector', revision: 7, geojson: { type: 'FeatureCollection', features: [
      { type: 'Feature', geometry: { type: 'Point', coordinates: [121, 24] }, properties: {
        ProfileId: 'photo-key', __geoport_label: 'Original label', payload: 'x'.repeat(mib * 1024 * 1024), unknown: { keep: true }
      } }
    ] } }
    vm.layers = [vm.model(raw)]
    const geometry = vm.selectedFeature.geometry
    const properties = vm.selectedFeature.properties
    vm.setLabel('Large layer edited label')
    vm.commitHistory(vm.selectedLayer)
    assert.equal(vm.canUndo, true)
    vm.undo()
    assert.equal(vm.selectedFeature.properties.__geoport_label, 'Original label')
    assert.equal(vm.selectedFeature.properties.ProfileId, 'photo-key')
    assert.equal(vm.selectedFeature.geometry, geometry)
    assert.equal(vm.selectedFeature.properties, properties)
    assert.equal(vm.selectedFeature.properties.payload.length, mib * 1024 * 1024)
    assert.deepEqual(vm.selectedFeature.properties.unknown, { keep: true })
    assert.equal(vm.selectedLayer.revision, 7)
    assert.equal(vm.selectedLayer.dirty, false)
    vm.redo()
    assert.equal(vm.selectedFeature.properties.__geoport_label, 'Large layer edited label')
    assert.equal(vm.selectedFeature.properties.ProfileId, 'photo-key')
    assert.ok(JSON.stringify(vm.selectedLayer.history).length < 16 * 1024)
  })
}

test('legacy project_id is accepted during initialization and watched for project changes', async () => {
  const vm = context()
  vm.project = { project_id: 'legacy-project', name: 'Legacy project' }
  let requested
  globalThis.__liteList = async pid => { requested = pid; return { engine: { available: true }, layers: [] } }
  await vm.loadProject()
  assert.equal(requested, 'legacy-project')
  assert.equal(vm.activeProjectId, 'legacy-project')
  assert.equal(vm.canWork, true)
  assert.equal(typeof component.watch['project.project_id'], 'function')
})

test('undo and redo restore labels, geometry, and photo identity without reverting revision', () => {
  const vm = historyContext()
  assert.equal(typeof vm.undo, 'function')
  vm.setLabel('Edited label')
  vm.commitHistory(vm.selectedLayer)
  vm.stageChange(vm.selectedLayer, 'geometry', vm.selectedFeatureId)
  vm.selectedFeature.geometry.coordinates = [122, 25]
  vm.markDirty(vm.selectedLayer, false)
  vm.commitHistory(vm.selectedLayer)
  vm.undo()
  assert.deepEqual(vm.selectedFeature.geometry.coordinates, [121, 24])
  assert.equal(vm.selectedFeature.properties.__geoport_label, 'Edited label')
  vm.undo()
  assert.equal(vm.selectedFeature.properties.__geoport_label, 'Original label')
  assert.equal(vm.selectedFeature.properties.ProfileId, 'photo-key')
  assert.deepEqual(vm.selectedFeature.properties.unknown, { keep: true })
  assert.equal(vm.selectedLayer.revision, 7)
  assert.equal(vm.selectedLayer.dirty, false)
  vm.redo()
  assert.equal(vm.selectedFeature.properties.__geoport_label, 'Edited label')
  assert.equal(vm.selectedLayer.dirty, true)
})

test('continuous geometry changes form one undo step and history is bounded per layer', () => {
  const vm = historyContext()
  assert.equal(typeof vm.commitHistory, 'function')
  for (let i = 0; i < 10; i++) {
    vm.stageChange(vm.selectedLayer, 'geometry', vm.selectedFeatureId)
    vm.selectedFeature.geometry.coordinates = [121 + i / 100, 24]
    vm.markDirty(vm.selectedLayer, false)
  }
  vm.commitHistory(vm.selectedLayer)
  assert.equal(vm.selectedLayer.history.past.length, 1)
  vm.undo()
  assert.deepEqual(vm.selectedFeature.geometry.coordinates, [121, 24])
  for (let i = 0; i < 45; i++) { vm.setLabel(`Label ${i}`); vm.commitHistory(vm.selectedLayer) }
  assert.ok(vm.selectedLayer.history.past.length <= 30)
  const other = vm.model({ ...vm.selectedLayer, id: 'other' })
  vm.layers.push(other)
  vm.selectedId = 'other'
  assert.equal(vm.canUndo, false)
  vm.selectedId = 'l'
  assert.equal(vm.canUndo, true)
})

test('large inserted feature records also respect the history byte budget', () => {
  const vm = historyContext()
  for (let i = 0; i < 12; i++) {
    vm.stageChange(vm.selectedLayer, 'feature', `new-${i}`, vm.selectedLayer.geojson.features.length)
    vm.selectedLayer.geojson.features.push({ type: 'Feature', geometry: null, properties: { ProfileId: `new-${i}`, payload: 'x'.repeat(512 * 1024) } })
    vm.markDirty(vm.selectedLayer)
  }
  const history = vm.selectedLayer.history
  const retained = [...history.past, ...history.future].reduce((sum, entry) => sum + JSON.stringify(entry).length * 2, 0)
  assert.ok(retained <= 8 * 1024 * 1024)
  assert.ok(history.bytes <= 8 * 1024 * 1024)
  assert.ok(history.past.length < 12)
})

test('an oversized single feature cannot retain unbounded history or allow undo across a skipped edit', () => {
  const vm = historyContext()
  vm.setLabel('Prior edit')
  vm.commitHistory(vm.selectedLayer)
  vm.undo()
  vm.stageChange(vm.selectedLayer, 'feature', 'large', 1)
  vm.selectedLayer.geojson.features.push({ type: 'Feature', geometry: null, properties: { ProfileId: 'large', payload: 'x'.repeat(5 * 1024 * 1024) } })
  vm.markDirty(vm.selectedLayer)
  assert.equal(vm.canUndo, false)
  assert.equal(vm.canRedo, false)
  assert.equal(vm.selectedLayer.history.bytes, 0)
  assert.ok(JSON.stringify(vm.selectedLayer.history).length < 16 * 1024)
  assert.equal(vm.selectedLayer.dirty, true)
  assert.match(vm.error, /8 MiB/)
  vm.setLabel('Later label')
  vm.commitHistory(vm.selectedLayer)
  vm.undo()
  assert.equal(vm.selectedFeature.properties.__geoport_label, 'Original label')
  assert.equal(vm.selectedLayer.geojson.features.length, 2)
  assert.equal(vm.selectedLayer.dirty, true)
})

test('label undo restores an absent label property and coalesced no-op edits preserve redo', () => {
  const vm = historyContext()
  delete vm.selectedFeature.properties.__geoport_label
  vm.setLabel('New label')
  vm.commitHistory(vm.selectedLayer)
  vm.undo()
  assert.equal(Object.hasOwn(vm.selectedFeature.properties, '__geoport_label'), false)
  vm.setLabel('Temporary')
  vm.setLabel(undefined)
  delete vm.selectedFeature.properties.__geoport_label
  vm.commitHistory(vm.selectedLayer)
  assert.equal(vm.canRedo, true)
  vm.redo()
  assert.equal(vm.selectedFeature.properties.__geoport_label, 'New label')
})

test('geometry events from a replaced display cannot overwrite an undo restoration', async () => {
  const vm = historyContext()
  vm.map = {}
  vm.selectedFeature.properties.__geoport_label = ''
  vm.selectedLayer.visible = false
  const handlers = {}
  globalThis.__liteGeoJSON = (geojson, options) => {
    const featureLayer = { unbindTooltip() {}, on(names, fn) { names.split(' ').forEach(name => { handlers[name] = fn }) },
      toGeoJSON() { return { geometry: { type: 'Point', coordinates: [122, 25] } } } }
    options.onEachFeature(geojson.features[0], featureLayer)
    return { remove() {} }
  }
  await component.methods.renderLayer.call(vm, vm.selectedLayer)
  vm.displays.delete('l')
  handlers['pm:dragend']({ type: 'pm:dragend' })
  assert.deepEqual(vm.selectedFeature.geometry.coordinates, [121, 24])
})

test('saving preserves local history and subsequent undo needs a new revisioned save', async () => {
  const vm = historyContext()
  assert.equal(typeof vm.undo, 'function')
  vm.setLabel('Saved label')
  globalThis.__liteUpdate = async (pid, id, payload) => ({ ...payload, id, kind: 'vector', revision: 8 })
  await vm.saveLayer()
  assert.equal(vm.selectedLayer.dirty, false)
  vm.undo()
  assert.equal(vm.selectedFeature.properties.__geoport_label, 'Original label')
  assert.equal(vm.selectedLayer.revision, 8)
  assert.equal(vm.selectedLayer.dirty, true)
  vm.setLabel('New branch')
  vm.commitHistory(vm.selectedLayer)
  assert.equal(vm.canRedo, false)
})

test('undoing a removal restores the exact ProfileId used by persisted photos', () => {
  const vm = historyContext()
  assert.equal(typeof vm.undo, 'function')
  const old = globalThis.window
  globalThis.window = { confirm: () => true }
  try { vm.removeFeature() } finally { globalThis.window = old }
  assert.equal(vm.selectedLayer.geojson.features.length, 0)
  vm.undo()
  assert.equal(vm.selectedFeature.properties.ProfileId, 'photo-key')
  assert.equal(vm.selectedFeature.properties.__geoport_label, 'Original label')
})

test('actual draw/remove entry points retain annotation identity through undo and redo', () => {
  const vm = historyContext()
  vm.stopTool = component.methods.stopTool.bind(vm)
  vm.tool = 'annotation'
  vm.onDraw({ layer: { toGeoJSON: () => ({ geometry: { type: 'Point', coordinates: [122, 25] } }), remove() {} } })
  const id = vm.selectedFeature.properties.ProfileId
  assert.equal(vm.selectedFeature.properties.__geoport_annotation, true)
  assert.equal(vm.selectedLayer.geojson.features.length, 2)
  vm.undo()
  assert.equal(vm.selectedLayer.geojson.features.length, 1)
  assert.equal(vm.selectedFeature.properties.ProfileId, 'photo-key')
  vm.redo()
  assert.equal(vm.selectedFeature.properties.ProfileId, id)
  const previous = globalThis.window
  globalThis.window = { confirm: () => true }
  try { vm.removeFeature() } finally { globalThis.window = previous }
  vm.undo()
  assert.equal(vm.selectedFeature.properties.ProfileId, id)
  assert.equal(vm.selectedFeature.properties.__geoport_annotation, true)
})

test('actual Geoman change events capture geometry before mutation and coalesce a drag', async () => {
  const vm = historyContext()
  vm.map = {}
  vm.bindLabel = () => {}
  vm.selectedLayer.visible = false
  const handlers = {}
  let geometry = { type: 'Point', coordinates: [122, 25] }
  globalThis.__liteGeoJSON = (geojson, options) => {
    const featureLayer = { on(names, fn) { names.split(' ').forEach(name => { handlers[name] = fn }) }, toGeoJSON: () => ({ geometry }) }
    options.onEachFeature(geojson.features[0], featureLayer)
    return { remove() {} }
  }
  await component.methods.renderLayer.call(vm, vm.selectedLayer)
  vm.selectedLayer.visible = true
  handlers['pm:change']({ type: 'pm:change' })
  geometry = { type: 'Point', coordinates: [123, 26] }
  handlers['pm:change']({ type: 'pm:change' })
  handlers['pm:edit']({ type: 'pm:edit' })
  assert.equal(vm.selectedLayer.history.past.length, 1)
  vm.undo()
  assert.deepEqual(vm.selectedFeature.geometry.coordinates, [121, 24])
  assert.equal(vm.selectedFeature.properties.ProfileId, 'photo-key')
  vm.redo()
  assert.deepEqual(vm.selectedFeature.geometry.coordinates, [123, 26])
})

test('read-only injection blocks mutation methods, not map browsing or exports', async () => {
  const vm = historyContext()
  assert.ok(component.inject?.canEdit)
  vm.canEdit = false
  assert.equal(vm.canWork, true)
  assert.equal(vm.editable, false)
  let writes = 0
  vm.addLayers = () => { writes++ }
  globalThis.__liteUpdate = async () => { writes++ }
  vm.setLabel('Forbidden')
  vm.renameLayer('Forbidden')
  vm.markDirty(vm.selectedLayer)
  await vm.saveLayer()
  await vm.newLayer()
  await vm.importFiles({ target: { files: [new File(['x'], 'a.json')], value: 'x' } })
  await vm.changePhoto(() => { writes++ })
  assert.equal(writes, 0)
  assert.equal(vm.selectedLayer.name, 'Original')
  assert.equal(vm.selectedFeature.properties.__geoport_label, 'Original label')
})

test('public close guard returns a decision and exposes both parent entry points', () => {
  const vm = context()
  assert.ok(component.expose?.includes('confirmDiscard'))
  assert.ok(component.expose?.includes('requestClose'))
  let emitted = 0
  vm.$emit = () => { emitted++ }
  vm.confirmDiscard = () => false
  assert.equal(vm.requestClose(), false)
  assert.equal(vm.active, true)
  vm.confirmDiscard = () => true
  assert.equal(vm.requestClose(), true)
  assert.equal(vm.active, false)
  assert.equal(emitted, 1)
})

test('SPA route guard consults the live unsaved-changes decision', async () => {
  const vm = context()
  globalThis.__liteRouteVm = vm
  const { default: routed } = await loadSource('src/components/project/RustGISLite.vue', {}, undefined, {
    ...componentStubs,
    'vue': 'export const markRaw=x=>x,reactive=x=>x,getCurrentInstance=()=>({proxy:globalThis.__liteRouteVm})',
    'vue-router': 'export const onBeforeRouteLeave=guard=>{globalThis.__liteRouteGuard=guard}'
  })
  routed.setup()
  vm.confirmDiscard = () => false
  assert.equal(globalThis.__liteRouteGuard(), false)
  vm.confirmDiscard = () => true
  assert.equal(globalThis.__liteRouteGuard(), true)
})

test('single add-layer menu focuses its commands and closes on Escape or outside interaction', async () => {
  const vm = context()
  assert.equal(typeof vm.toggleMenu, 'function')
  let commandFocused = 0, triggerFocused = 0, prevented = 0
  const inside = {}
  vm.$nextTick = async () => {}
  vm.$refs.addLayerButton = { focus() { triggerFocused++ } }
  vm.$refs.addLayerMenuRoot = { contains: target => target === inside }
  vm.$refs.addLayerMenu = { querySelector: () => ({ focus() { commandFocused++ } }) }
  await vm.toggleMenu('add')
  assert.equal(vm.openMenu, 'add')
  assert.equal(commandFocused, 1)
  vm.onMenuOutside({ target: inside })
  assert.equal(vm.openMenu, 'add')
  vm.onMenuKeydown({ key: 'Escape', preventDefault() { prevented++ } })
  assert.equal(vm.openMenu, '')
  assert.equal(triggerFocused, 1)
  assert.equal(prevented, 1)
  await vm.toggleMenu('add')
  vm.onMenuOutside({ target: {} })
  assert.equal(vm.openMenu, '')
  assert.equal(triggerFocused, 1)
  vm.canEdit = false
  await vm.toggleMenu('add')
  assert.equal(vm.openMenu, '')
})

test('file creation visibly lists accepted GIS formats and the Shapefile companion requirement', async () => {
  const source = await readFile(new URL('../src/components/project/RustGISLite.vue', import.meta.url), 'utf8')
  assert.match(source, /aria-describedby="gis-import-formats"/)
  assert.match(source, /<small id="gis-import-formats">KML、TIFF、GeoJSON<br\s*\/>SHP（ZIP 或成套檔案）<\/small>/)
})

test('blank and file creation commands use separate existing paths and enforce write permission', async () => {
  const vm = context()
  assert.equal(typeof vm.createBlankLayer, 'function')
  let creates = 0, pickers = 0
  vm.newLayer = async () => { creates++; assert.equal(vm.openMenu, '') }
  vm.$refs.importInput = { click() { pickers++; assert.equal(vm.openMenu, '') } }
  vm.openMenu = 'add'
  await vm.createBlankLayer()
  vm.openMenu = 'add'
  vm.createFromFile()
  assert.equal(creates, 1)
  assert.equal(pickers, 1)
  vm.canEdit = false
  await vm.createBlankLayer()
  vm.createFromFile()
  assert.equal(creates, 1)
  assert.equal(pickers, 1)
})

test('export is hidden for empty vectors and exposes only formats for the selected data layer', async () => {
  const vm = context()
  assert.equal(vm.canExport, false)
  assert.equal(typeof vm.exportSelected, 'function')
  let downloads = 0
  vm.exportLayer = async () => { downloads++; assert.equal(vm.openMenu, '') }
  vm.selectedLayer.dirty = false
  await vm.exportSelected('geojson')
  assert.equal(downloads, 0)
  vm.selectedLayer.geojson.features.push({ properties: { ProfileId: 'p' }, geometry: null })
  assert.equal(vm.canExport, true)
  assert.deepEqual(vm.exportOptions.map(option => option.label), ['GeoJSON', 'KML', 'SHP (ZIP)'])
  vm.openMenu = 'export'
  await vm.exportSelected('shp')
  assert.equal(downloads, 1)
  assert.equal(vm.exportFormat, 'shp')
  vm.selectedLayer.dirty = true
  await vm.exportSelected('kml')
  assert.equal(downloads, 1)
  vm.selectedLayer.kind = 'raster'
  delete vm.selectedLayer.geojson
  assert.equal(vm.canExport, true)
  assert.deepEqual(vm.exportOptions, [{ format: 'original', label: '原始 GeoTIFF' }])
})

test('layer UI separates the single add entry from existing-layer export commands', async () => {
  const source = await readFile(new URL('../src/components/project/RustGISLite.vue', import.meta.url), 'utf8')
  assert.match(source, /aria-label="新增圖層"/)
  assert.match(source, />空白圖層<\/button>/)
  assert.match(source, /<span>從檔案建立<\/span>/)
  assert.match(source, /匯出圖層<\/button>/)
  assert.match(source, /aria-label="選擇圖資檔案"/)
  assert.doesNotMatch(source, /aria-label="匯入圖資"|id="gis-export-format"/)
})

test('successful SHP download keeps the decoded loss warning visible inline', async t => {
  const vm = context()
  vm.selectedLayer.dirty = false
  vm.selectedLayer.geojson.features.push({ properties: { ProfileId: 'p' }, geometry: null })
  vm.exportFormat = 'shp'
  const previous = globalThis.document
  const anchor = { click() {} }
  globalThis.document = { createElement: () => anchor }
  t.after(() => { globalThis.document = previous })
  t.mock.method(globalThis, 'setTimeout', fn => { fn(); return 0 })
  globalThis.__liteDownload = async () => ({ blob: new Blob(['zip']), warning: 'SHP field names truncated to 10 characters' })
  await vm.exportLayer()
  assert.equal(vm.exportWarning, 'SHP field names truncated to 10 characters')
  assert.equal(anchor.download, 'Draft.zip')
  assert.equal(vm.error, '')
  assert.equal(vm.busy, false)
})

test('light and dark body text and controls meet contrast thresholds', async () => {
  const { parse } = await import('@vue/compiler-sfc')
  const { default: postcss } = await import('postcss')
  const source = await readFile(new URL('../src/components/project/RustGISLite.vue', import.meta.url), 'utf8')
  const css = postcss.parse(parse(source).descriptor.styles[0].content)
  const declarations = selector => Object.fromEntries(css.nodes.find(node => node.type === 'rule' && node.selector === selector).nodes.filter(node => node.type === 'decl').map(node => [node.prop, node.value]))
  const luminance = hex => {
    let value = hex.slice(1)
    if (value.length === 3) value = [...value].map(char => char + char).join('')
    return [0, 2, 4].map(index => parseInt(value.slice(index, index + 2), 16) / 255)
      .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
      .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0)
  }
  const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05)
  for (const selector of ['.gis-lite', '.gis-dark']) {
    const colors = declarations(selector)
    assert.ok(contrast(colors['--gis-text'], colors['--gis-bg']) >= 4.5)
    assert.ok(contrast(colors['--gis-muted'], colors['--gis-bg']) >= 4.5)
    assert.ok(contrast(colors['--gis-control-line'], colors['--gis-bg']) >= 3)
  }
  const warning = declarations('.gis-warning')
  assert.ok(contrast(warning.color, warning.background) >= 4.5)
})

test('finishing uses the installed public Geoman API and keeps an incomplete sketch active', async () => {
  const types = await readFile(new URL('../node_modules/@geoman-io/leaflet-geoman-free/dist/leaflet-geoman.d.ts', import.meta.url), 'utf8')
  const native = await readFile(new URL('../node_modules/@geoman-io/leaflet-geoman-free/dist/leaflet-geoman.js', import.meta.url), 'utf8')
  assert.match(types, /finishDraw\(\): boolean/)
  assert.match(native, /finishDraw\(\) \{/)
  const vm = context()
  vm.tool = 'Polygon'
  let stops = 0
  vm.stopTool = () => { stops++ }
  vm.map = { pm: { finishDraw: () => false } }
  assert.equal(vm.finishTool(), false)
  assert.equal(stops, 0)
  vm.map.pm.finishDraw = () => { vm.selectedLayer.geojson.features.push({}); return true }
  assert.equal(vm.finishTool(), true)
  assert.equal(stops, 1)
})

test('component uses Geoman, persistent photos, NLSC and escaped labels without iframe or local persistence', async () => {
  const source = await readFile(new URL('../src/components/project/RustGISLite.vue', import.meta.url), 'utf8').catch(() => '')
  assert.match(source, /@geoman-io\/leaflet-geoman-free/)
  assert.match(source, /wmts\.nlsc\.gov\.tw\/wmts\/EMAP/)
  assert.match(source, /textContent/)
  assert.match(source, /crossorigin="use-credentials"/)
  assert.match(source, /staticUrl/)
  assert.match(source, /onBeforeRouteLeave\(/)
  assert.match(source, /\{\{ exportWarning \}\}/)
  assert.doesNotMatch(source, /<iframe|localStorage|innerHTML|v-html/)
})
