import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { parse, compileTemplate } from '@vue/compiler-sfc'
import { loadSource } from './load-source.js'

const component = (await loadSource('src/components/project/ProjectPublicationSnapshot.vue')).default
const photo = (await loadSource('src/components/project/PublicationPhoto.vue')).default
const source = await readFile(new URL('../src/components/project/ProjectPublicationSnapshot.vue', import.meta.url), 'utf8')

test('report preview binds saved GIS entries, layer inventory and explicit missing-data flags', () => {
  const { descriptor } = parse(source)
  assert.match(descriptor.template.content, /section.inventory/)
  assert.match(descriptor.template.content, /section.featureEntries/)
  assert.match(descriptor.template.content, /report.appendix.featureEntries/)
  assert.match(descriptor.template.content, /entry.missing/)
  assert.match(descriptor.template.content, /已儲存 GIS 圖徵/)
  assert.match(descriptor.template.content, /圖層清單/)
  assert.deepEqual(compileTemplate({ source: descriptor.template.content, filename: 'ProjectPublicationSnapshot.vue', id: 'report-preview' }).errors, [])
  assert.match(source, /GeoPort Report Kai/)
  assert.match(source, /font-size:12pt/)
})

test('photo evidence keeps collection identity when attachment IDs collide', () => {
  const descriptor = { id: '1', collection: 'featurePhotos', caption: 'GIS photo' }
  const snapshot = { media: [
    { id: '1', collection: 'media', name: 'wrong' },
    { id: '1', collection: 'featurePhotos', name: 'correct', fileId: 'layer', featureId: '0' }
  ], report: { photos: [descriptor], embeddedPhotos: [descriptor] } }
  const vm = { snapshot }
  const images = component.computed.embeddedPhotos.call(vm)
  assert.equal(images[0].name, 'correct')
  assert.equal(images[0].featureId, '0')
  assert.equal(component.computed.photos.call(vm)[0].name, 'correct')
  assert.notEqual(component.methods.photoKey(snapshot.media[0]), component.methods.photoKey(snapshot.media[1]))
  assert.match(source, /photoUrls\[photoKey\(photo\)\]/)
})

test('old photo loads cannot replace a new snapshot or leak late object URLs', async t => {
  let complete
  const urls = []
  t.mock.method(URL, 'createObjectURL', () => { urls.push('created'); return 'blob:new' })
  t.mock.method(URL, 'revokeObjectURL', url => urls.push(url))
  const vm = { ...component.data(), embeddedPhotos: [{ id: '1', collection: 'featurePhotos' }],
    assetLoader: () => new Promise(resolve => { complete = resolve }) }
  for (const [key, method] of Object.entries(component.methods)) vm[key] = method.bind(vm)
  assert.equal(typeof vm.loadPhotos, 'function')
  const pending = vm.loadPhotos()
  vm.downloading = 'featurePhotos:1'
  vm.assetError = '舊報告下載錯誤'
  vm.embeddedPhotos = []
  await vm.loadPhotos()
  assert.equal(vm.downloading, '')
  assert.equal(vm.assetError, '')
  complete(new Blob(['old']))
  await pending
  assert.deepEqual(vm.photoUrls, {})
  assert.deepEqual(urls, [])
  vm.photoUrls = { 'featurePhotos:1': 'blob:old' }
  component.beforeUnmount.call(vm)
  assert.deepEqual(urls, ['blob:old'])
})

test('photo decode errors render a factual missing-image state while preserving caption and description', async () => {
  const source = await readFile(new URL('../src/components/project/PublicationPhoto.vue', import.meta.url), 'utf8')
  assert.equal(typeof photo.data, 'function')
  const vm = { ...photo.data() }
  photo.methods.onError.call(vm)
  assert.equal(vm.imageFailed, true)
  photo.watch.url.call(vm)
  assert.equal(vm.imageFailed, false)
  assert.match(source, /@error="onError"/)
  assert.match(source, /photo.description/)
  assert.match(source, /role="status"/)
  const { descriptor } = parse(source)
  assert.deepEqual(compileTemplate({ source: descriptor.template.content, filename: 'PublicationPhoto.vue', id: 'report-photo' }).errors, [])
})
