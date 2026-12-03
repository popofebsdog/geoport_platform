import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { parse, compileTemplate } from '@vue/compiler-sfc'
import { loadSource } from './load-source.js'

const path = 'src/components/project/GISAttachmentPanel.vue'
async function setup(props = {}, api = {}) {
  globalThis.__attachmentAPI = api
  const { default: component } = await loadSource(path, {}, undefined, {
    '@/services/gisAttachmentApi.js': `export const gisAttachmentApi = new Proxy({}, { get: (_, key) => (...args) => globalThis.__attachmentAPI[key](...args) });
      export const parseAttachmentCSV = (...args) => globalThis.__attachmentAPI.parse(...args);
      export const validateAttachmentConfig = config => config;
      export const TIME_FORMATS = ['auto','YYYY-MM-DD','YYYY/MM/DD','YYYY-MM-DD HH:mm:ss','YYYY/MM/DD HH:mm:ss','YYYYMMDD'];`,
    '@lucide/vue': 'export const Plus={},X={},Pencil={},Trash2={},Download={},ChartLine={},Image={},RefreshCw={},Upload={};'
  })
  const events = []
  const vm = { ...component.data(), projectId: 'p', layerId: 'l', featureId: null, readOnly: false, isDarkMode: false, shareToken: '',
    ...props, $refs: {}, $emit: (...args) => events.push(args), $nextTick: async () => {} }
  for (const [key, method] of Object.entries(component.methods)) vm[key] = method.bind(vm)
  for (const [key, getter] of Object.entries(component.computed || {})) Object.defineProperty(vm, key, { get: getter.bind(vm) })
  return { component, vm, events }
}

test('panel exposes stable target props, pending guard, busy/dirty and shared forced read-only', async () => {
  const { component, vm } = await setup({ shareToken: 's' })
  for (const prop of ['projectId', 'layerId', 'featureId', 'readOnly', 'isDarkMode', 'shareToken']) assert.ok(component.props[prop])
  for (const event of ['busy', 'dirty', 'changed']) assert.ok(component.emits.includes(event))
  assert.equal(vm.canEdit, false)
  assert.equal(vm.hasPending(), false)
  await vm.beginAdd('chart')
  assert.equal(vm.draft, null)
})

test('late list response cannot replace a newer target and unmount aborts reads/revokes images', async () => {
  const pending = []
  const { component, vm } = await setup({}, { list: (target, signal) => new Promise(resolve => pending.push({ target, signal, resolve })) })
  const first = vm.loadAttachments()
  vm.featureId = 'new-stable-id'
  const second = vm.loadAttachments()
  assert.equal(pending[0].signal.aborted, true)
  pending[1].resolve({ attachments: [{ id: 'new', kind: 'chart' }] }); await second
  pending[0].resolve({ attachments: [{ id: 'old', kind: 'chart' }] }); await first
  assert.deepEqual(vm.attachments.map(item => item.id), ['new'])
  component.beforeUnmount.call(vm)
  assert.equal(pending[1].signal.aborted, true)
})

test('unsaved draft vetoes dismissal and target switches do not silently destroy it', async () => {
  const { vm } = await setup()
  vm.draft = { kind: 'chart', name: '尚未儲存', target: vm.target }
  const previous = globalThis.confirm
  globalThis.confirm = () => false
  try {
    assert.equal(vm.confirmDiscard(), false)
    assert.equal(vm.draft.name, '尚未儲存')
    vm.saving = true
    globalThis.confirm = () => true
    assert.equal(vm.confirmDiscard(), false)
    vm.saving = false
    assert.equal(vm.confirmDiscard(), true)
    assert.equal(vm.draft, null)
  } finally { globalThis.confirm = previous }
})

test('editing hydrates saved chart config and PATCH keeps original revision, CSV and target', async () => {
  const config = { xColumn: 'day', yColumns: ['v'], xType: 'datetime', timeFormat: 'YYYYMMDD', unit: '' }
  const calls = []
  const item = { id: 'a', kind: 'chart', name: '原圖', description: '舊敘述', revision: 8, config }
  const { vm, events } = await setup({}, {
    chart: async () => ({ config, headers: ['day', 'v'], series: [], rowCount: 2 }),
    update: async (...args) => { calls.push(args); return item }, list: async () => ({ attachments: [item] })
  })
  await vm.beginEdit(item)
  assert.deepEqual(vm.draft.config, config)
  vm.draft.description = '新敘述'
  await vm.saveDraft()
  assert.equal(calls[0][1].revision, 8)
  assert.deepEqual(calls[0][2], { name: '原圖', description: '新敘述', config })
  assert.equal(Object.hasOwn(calls[0][2], 'file'), false)
  assert.equal(vm.draft, null)
  assert.ok(events.some(([name]) => name === 'changed'))
})

test('failed save leaves draft editable; public and busy panel cannot delete or download CSV', async () => {
  let deleted = 0
  const { vm } = await setup({}, { update: async () => { throw new Error('版本衝突') }, remove: async () => { deleted++ } })
  vm.draft = { item: { id: 'a', revision: 1 }, target: vm.target, kind: 'photo', name: 'A', description: '保留' }
  await vm.saveDraft()
  assert.equal(vm.draft.description, '保留')
  assert.match(vm.error, /版本衝突/)
  vm.shareToken = 's'
  await vm.removeItem({ id: 'a', kind: 'chart' })
  await vm.downloadCSV({ id: 'a', kind: 'chart' })
  assert.equal(deleted, 0)
})

test('native chart/editor dialogs, CSV preview and gallery template compile with compact theme vars', async () => {
  const source = await readFile(new URL(`../${path}`, import.meta.url), 'utf8')
  const { descriptor, errors } = parse(source)
  assert.deepEqual(errors, [])
  assert.deepEqual(compileTemplate({ source: descriptor.template.content, filename: path, id: 'attachment-panel' }).errors, [])
  assert.match(source, /<GISPhotoPreview/)
  assert.match(source, /<GISAttachmentChart/)
  assert.match(source, /<dialog[^>]*ref="chartDialog"/)
  assert.match(source, /<dialog[^>]*ref="draftDialog"/)
  assert.match(source, /@cancel.prevent/)
  assert.match(source, /<table/)
  assert.match(source, /--gis-bg/)
  assert.match(source, /beforeunload/)
})

test('openFirst queues a direct chart click while list loads and never opens a previous target', async () => {
  let resolve
  let opened = ''
  const { vm } = await setup({}, { list: () => new Promise(done => { resolve = done }) })
  vm.openChart = async item => { opened = item.id }
  const loading = vm.loadAttachments()
  await vm.openFirst('chart')
  resolve({ attachments: [{ id: 'chart-a', kind: 'chart' }] })
  await loading
  assert.equal(opened, 'chart-a')
  vm.openFirstRequest = { kind: 'chart', key: 'previous-target' }
  opened = ''
  const reload = vm.loadAttachments()
  resolve({ attachments: [{ id: 'chart-b', kind: 'chart' }] })
  await reload
  assert.equal(opened, '')
})

test('openFirst defaults to any, preferring a photo and waiting for its URL before gallery', async () => {
  let resolveList, resolvePhoto
  const { vm } = await setup({}, {
    list: () => new Promise(resolve => { resolveList = resolve }),
    file: () => new Promise(resolve => { resolvePhoto = resolve })
  })
  const loading = vm.loadAttachments()
  await vm.openFirst()
  assert.equal(vm.openFirstRequest.kind, 'any')
  resolveList({ attachments: [{ id: 'c', kind: 'chart' }, { id: 'p', kind: 'photo', name: '照片' }] })
  await loading
  assert.equal(vm.selectedPhoto, null)
  assert.equal(vm.openFirstRequest.kind, 'photo')
  resolvePhoto(new Blob(['photo']))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(vm.selectedPhoto.id, 'p')
  vm.clearPhotos()
  vm.attachments = [{ id: 'chart-only', kind: 'chart' }]
  let opened
  vm.openChart = async item => { opened = item.id }
  await vm.openFirst('any')
  assert.equal(opened, 'chart-only')
})

test('unexpected target change preserves draft but forbids saving to either target', async () => {
  let saved = false
  const { component, vm } = await setup({}, { list: async () => ({ attachments: [] }), update: async () => { saved = true } })
  vm.draft = { item: { id: 'a', revision: 1 }, kind: 'photo', name: '保留', description: '', target: vm.target }
  vm.featureId = 'another-feature'
  component.watch.targetKey.call(vm)
  assert.equal(vm.draft.name, '保留')
  assert.equal(vm.draftStale, true)
  await vm.saveDraft()
  assert.equal(saved, false)
})

test('unmount revokes gallery blobs, upload preview and aborts all request scopes', async () => {
  const { component, vm } = await setup()
  const original = URL.revokeObjectURL
  const revoked = []
  URL.revokeObjectURL = url => revoked.push(url)
  try {
    for (const key of ['loadController', 'chartController', 'draftController', 'mutationController', 'downloadController']) vm.controller(key)
    vm.photoURLs = { p: 'blob:gallery' }
    vm.draft = { photoURL: 'blob:upload', item: null }
    component.beforeUnmount.call(vm)
    assert.deepEqual(revoked.sort(), ['blob:gallery', 'blob:upload'])
    for (const key of ['loadController', 'chartController', 'draftController', 'mutationController', 'downloadController']) assert.equal(vm[key].signal.aborted, true)
  } finally { URL.revokeObjectURL = original }
})

test('a queued native close event never discards a newly opened editor', async () => {
  const { vm } = await setup()
  vm.draft = { name: '新編輯' }
  vm.$refs.draftDialog = { open: true }
  let confirmations = 0
  vm.confirmDiscard = () => { confirmations++; return false }
  await vm.reopenDraft()
  assert.equal(confirmations, 0)
})

test('a queued chart close event cannot cancel a reopened native chart dialog', async () => {
  const { vm } = await setup()
  vm.selectedChart = { id: 'new' }
  const controller = vm.controller('chartController')
  vm.$refs.chartDialog = { open: true }
  vm.nativeChartClose()
  assert.equal(controller.signal.aborted, false)
  vm.$refs.chartDialog.open = false
  vm.nativeChartClose()
  assert.equal(controller.signal.aborted, true)
  assert.equal(vm.selectedChart, null)
})
