import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { parse, compileTemplate } from '@vue/compiler-sfc'
import { loadSource } from './load-source.js'

const path = 'src/components/project/GISPhotoPreview.vue'
const source = await readFile(new URL(`../${path}`, import.meta.url), 'utf8').catch(() => '')
const component = source ? (await loadSource(path, {}, undefined, {
  '@lucide/vue': 'export const X = {}, ChevronLeft = {}, ChevronRight = {}, Pencil = {}'
})).default : {}

function context() {
  assert.equal(typeof component.data, 'function', 'photo preview component exists')
  const calls = []
  const opener = { isConnected: true, focus: () => calls.push('restore') }
  const dialog = {
    open: false,
    ownerDocument: { activeElement: opener },
    showModal() { calls.push('modal'); this.open = true },
    close() { calls.push('close'); this.open = false },
    getBoundingClientRect: () => ({ left: 20, right: 300, top: 20, bottom: 400 })
  }
  const vm = {
    ...component.data(), photo: { url: '/uploads/photo.jpg', name: '現場照片.jpg' }, photos: [], featureName: '', canEdit: false,
    $refs: { dialog, closeButton: { focus: () => calls.push('focus-close') }, image: {} },
    $emit: event => calls.push(event)
  }
  for (const [name, fn] of Object.entries(component.methods)) vm[name] = fn.bind(vm)
  for (const [name, get] of Object.entries(component.computed || {})) Object.defineProperty(vm, name, { get: get.bind(vm) })
  return { vm, calls, opener, dialog }
}

test('preview contract uses native accessible dialog, contained photo and filename caption', () => {
  assert.equal(component.props?.photo?.required, true)
  assert.ok(component.emits.includes('close'))
  const { descriptor, errors } = parse(source)
  assert.deepEqual(errors, [])
  assert.match(descriptor.template.content, /<dialog[\s\S]*?aria-label="照片預覽"/)
  assert.match(descriptor.template.content, /aria-label="關閉照片預覽"/)
  assert.match(descriptor.template.content, /<X\b/)
  assert.match(descriptor.template.content, /<figcaption\b/)
  assert.match(descriptor.template.content, /\{\{ currentPhoto.name \}\}/)
  assert.match(descriptor.template.content, /:src="currentPhoto.url"/)
  assert.match(descriptor.template.content, /:alt="currentPhoto.name"/)
  assert.match(descriptor.template.content, /@cancel.prevent="requestClose"/)
  assert.match(descriptor.template.content, /@close="requestClose"/)
  assert.deepEqual(compileTemplate({ source: descriptor.template.content, filename: path, id: 'photo-preview' }).errors, [])
  const css = descriptor.styles.map(style => style.content).join('\n')
  assert.match(css, /object-fit:\s*contain/)
  assert.match(css, /100dvh/)
  assert.match(css, /overflow-wrap:\s*anywhere/)
  assert.match(css, /::backdrop/)
})

test('mount opens native modal and places focus on close button', () => {
  const { vm, calls } = context()
  component.mounted.call(vm)
  assert.deepEqual(calls, ['modal', 'focus-close'])
  assert.equal(vm.imageState, 'loading')
})

test('close button, Escape and native close share an idempotent close path with restored focus', () => {
  const { vm, calls } = context()
  component.mounted.call(vm)
  vm.requestClose()
  vm.requestClose()
  component.beforeUnmount.call(vm)
  assert.deepEqual(calls, ['modal', 'focus-close', 'close', 'restore', 'close'])
})

test('parent unmount closes dialog and restores focus without emitting close', () => {
  const { vm, calls } = context()
  component.mounted.call(vm)
  component.beforeUnmount.call(vm)
  assert.deepEqual(calls, ['modal', 'focus-close', 'close', 'restore'])
})

test('removed opener is not focused on close', () => {
  const { vm, calls, opener } = context()
  component.mounted.call(vm)
  opener.isConnected = false
  vm.requestClose()
  assert.equal(calls.includes('restore'), false)
})

test('backdrop closes only for a gesture that starts and ends outside dialog bounds', () => {
  const { vm, calls, dialog } = context()
  component.mounted.call(vm)
  const event = (x, y, target = dialog) => ({ clientX: x, clientY: y, target })
  vm.onPointerDown(event(40, 40))
  vm.onBackdropClick(event(5, 5))
  vm.onPointerDown(event(5, 5))
  vm.onBackdropClick(event(40, 40))
  vm.onPointerDown(event(5, 5, {}))
  vm.onBackdropClick(event(5, 5))
  assert.equal(calls.filter(call => call === 'close').length, 0)
  vm.onPointerDown(event(5, 5))
  vm.onBackdropClick(event(5, 5))
  assert.equal(calls.filter(call => call === 'close').length, 2)
})

test('image load and failure have visible accessible states', () => {
  const { vm } = context()
  vm.onImageLoad({ target: vm.$refs.image })
  assert.equal(vm.imageState, 'loaded')
  vm.onImageError({ target: vm.$refs.image })
  assert.equal(vm.imageState, 'error')
  assert.match(source, /role="status"[^>]*>照片載入中/)
  assert.match(source, /role="alert"[^>]*>無法載入照片/)
})

test('changing photo resets state and ignores late events for an old image', () => {
  const { vm } = context()
  vm.imageState = 'error'
  component.watch['currentPhoto.url'].call(vm)
  assert.equal(vm.imageState, 'loading')
  vm.onImageLoad({ target: {} })
  vm.onImageError({ target: {} })
  assert.equal(vm.imageState, 'loading')
  assert.match(source, /:key="imageKey"/)
})

test('gallery defaults to single photo, supports photos and feature name props', () => {
  const { vm } = context()
  assert.deepEqual(component.props.photos.default(), [])
  assert.equal(component.props.featureName.default, '')
  assert.deepEqual(vm.items, [vm.photo])
  assert.equal(vm.currentPhoto, vm.photo)
  assert.equal(vm.imageKey, `0:${vm.photo.url}`)
})

test('gallery initially selects photo by id, then URL, otherwise first item', () => {
  const { vm } = context()
  vm.photos = [
    { id: 'a', url: '/a.jpg', name: 'a' },
    { id: 'b', url: '/b.jpg', name: 'b', description: '完整敘述\n第二行' }
  ]
  vm.photo = { id: 'b', url: '/old.jpg' }
  component.mounted.call(vm)
  assert.equal(vm.currentPhoto, vm.photos[1])
  vm.photo = { url: '/a.jpg' }
  component.watch['photo.url'].call(vm)
  assert.equal(vm.currentPhoto, vm.photos[0])
  vm.photo = { id: 'b', url: '/missing.jpg' }
  component.watch['photo.id'].call(vm)
  assert.equal(vm.currentPhoto, vm.photos[1])
  vm.photos = [vm.photos[0]]
  component.watch.photos.call(vm)
  assert.equal(vm.currentPhoto, vm.photos[0])
})

test('arrow controls switch in bounds and reset loading without closing or moving focus', () => {
  const { vm, calls } = context()
  vm.photos = [{ url: '/a.jpg', name: 'a' }, { url: '/b.jpg', name: 'b' }]
  vm.imageState = 'loaded'
  vm.changePhoto(-1)
  assert.equal(vm.index, 0)
  assert.equal(vm.imageState, 'loaded')
  vm.changePhoto(1)
  assert.equal(vm.index, 1)
  assert.equal(vm.currentPhoto, vm.photos[1])
  assert.equal(vm.imageState, 'loading')
  vm.changePhoto(1)
  assert.equal(vm.index, 1)
  vm.changePhoto(-1)
  assert.equal(vm.index, 0)
  assert.deepEqual(calls, [])
  assert.match(source, /aria-label="上一張照片"/)
  assert.match(source, /aria-label="下一張照片"/)
  assert.match(source, /@click="changePhoto\(-1\)"/)
  assert.match(source, /@click="changePhoto\(1\)"/)
  assert.match(source, /:disabled="index === 0"/)
  assert.match(source, /:disabled="index === items.length - 1"/)
})

test('left and right keyboard shortcuts navigate, leaving modified and editable keys alone', () => {
  const { vm } = context()
  vm.photos = [{ url: '/a.jpg' }, { url: '/b.jpg' }]
  let prevented = 0
  const event = (key, extra = {}) => ({ key, target: { closest: () => null }, preventDefault() { prevented++ }, ...extra })
  vm.onKeydown(event('ArrowRight'))
  assert.equal(vm.index, 1)
  vm.onKeydown(event('ArrowLeft', { ctrlKey: true }))
  vm.onKeydown(event('ArrowLeft', { target: { closest: () => ({}) } }))
  vm.onKeydown(event('Escape'))
  assert.equal(vm.index, 1)
  assert.equal(prevented, 1)
  vm.onKeydown(event('ArrowLeft'))
  assert.equal(vm.index, 0)
  assert.equal(prevented, 2)
  assert.match(source, /@keydown="onKeydown"/)
})

test('each gallery image has a distinct key even for duplicate URLs and ignores late old events', () => {
  const { vm } = context()
  vm.photos = [{ url: '/a.jpg' }, { url: '/a.jpg', description: '另一份敘述' }]
  const oldKey = vm.imageKey
  const oldImage = vm.$refs.image
  vm.changePhoto(1)
  assert.notEqual(vm.imageKey, oldKey)
  vm.$refs.image = {}
  vm.onImageLoad({ target: oldImage })
  assert.equal(vm.imageState, 'loading')
  vm.onImageLoad({ target: vm.$refs.image })
  assert.equal(vm.imageState, 'loaded')
})

test('gallery footer renders optional description safely and stage remains fixed when caption changes', () => {
  const { descriptor } = parse(source)
  const template = descriptor.template.content
  const css = descriptor.styles.map(style => style.content).join('\n')
  assert.match(template, /v-if="featureName"/)
  assert.match(template, /\{\{ featureName \}\}/)
  assert.match(template, /\{\{ index \+ 1 \}\} \/ \{\{ items.length \}\}/)
  assert.match(template, /v-if="currentPhoto.description"/)
  assert.match(template, /\{\{ currentPhoto.description \}\}/)
  assert.doesNotMatch(template, /v-html|尚無敘述|無敘述/)
  assert.match(css, /grid-template-rows:\s*minmax\(0, 1fr\) min\(160px, 28dvh\)/)
  assert.match(css, /\.caption-body\s*\{[^}]*overflow:\s*auto/s)
  assert.match(css, /white-space:\s*pre-wrap/)
  assert.match(css, /background:\s*#18181b/)
  assert.match(css, /width:\s*min\(1200px, calc\(100vw - 24px\)\)/)
})

test('description editing is opt-in and readonly template omits the edit button', () => {
  assert.equal(component.props.canEdit?.type, Boolean)
  assert.equal(component.props.canEdit.default, false)
  const { descriptor } = parse(source)
  assert.match(descriptor.template.content,
    /<button v-if="canEdit"[^>]*aria-label="編輯照片敘述"[^>]*@click="editDescription"[^>]*>[\s\S]*?<Pencil\b[^>]*\/>編輯敘述<\/button>/)
})

test('edit description emits the current gallery photo including its id without closing or mutation', () => {
  const { vm, calls } = context()
  const emitted = []
  vm.$emit = (...args) => emitted.push(args)
  vm.photos = [{ id: 'first', url: '/a.jpg' }, { id: 'second', url: '/b.jpg', description: '原敘述' }]
  vm.changePhoto(1)
  assert.equal(typeof vm.editDescription, 'function')
  vm.editDescription()
  assert.deepEqual(emitted, [])
  vm.canEdit = true
  vm.editDescription()
  assert.ok(component.emits.includes('edit-description'))
  assert.deepEqual(emitted, [['edit-description', vm.photos[1]]])
  assert.equal(emitted[0][1], vm.currentPhoto)
  assert.equal(vm.currentPhoto.description, '原敘述')
  assert.equal(vm.closing, false)
  assert.deepEqual(calls, [])
  vm.closing = true
  vm.editDescription()
  assert.equal(emitted.length, 1)
})
