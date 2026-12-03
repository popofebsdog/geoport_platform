<template>
  <dialog ref="dialog" class="photo-preview" aria-label="照片預覽"
    @cancel.prevent="requestClose" @close="requestClose"
    @pointerdown="onPointerDown" @click="onBackdropClick" @keydown="onKeydown">
    <header>
      <strong v-if="featureName" class="feature-name" :title="featureName">{{ featureName }}</strong>
      <span class="photo-count" aria-live="polite" aria-atomic="true">{{ index + 1 }} / {{ items.length }}</span>
      <button ref="closeButton" type="button" autofocus aria-label="關閉照片預覽"
        title="關閉照片預覽" @click="requestClose"><X :size="20" aria-hidden="true" /></button>
    </header>
    <figure>
      <div class="image-stage" :aria-busy="imageState === 'loading'">
        <img v-show="imageState === 'loaded'" :key="imageKey" ref="image"
          :src="currentPhoto.url" :alt="currentPhoto.name" @load="onImageLoad" @error="onImageError" />
        <p v-if="imageState === 'loading'" role="status">照片載入中</p>
        <p v-else-if="imageState === 'error'" role="alert">無法載入照片</p>
        <template v-if="items.length > 1">
          <button type="button" class="previous" aria-label="上一張照片" title="上一張照片"
            :disabled="index === 0" @click="changePhoto(-1)"><ChevronLeft :size="24" aria-hidden="true" /></button>
          <button type="button" class="next" aria-label="下一張照片" title="下一張照片"
            :disabled="index === items.length - 1" @click="changePhoto(1)"><ChevronRight :size="24" aria-hidden="true" /></button>
        </template>
      </div>
      <figcaption>
        <div class="caption-body" tabindex="0" role="region" aria-label="照片資訊">
          <div class="caption-heading">
            <div class="filename">{{ currentPhoto.name }}</div>
            <button v-if="canEdit" type="button" class="edit-description" aria-label="編輯照片敘述"
              @click="editDescription"><Pencil :size="14" aria-hidden="true" />編輯敘述</button>
          </div>
          <p v-if="currentPhoto.description" class="description">{{ currentPhoto.description }}</p>
        </div>
      </figcaption>
    </figure>
  </dialog>
</template>

<script>
import { X, ChevronLeft, ChevronRight, Pencil } from '@lucide/vue'

export default {
  name: 'GISPhotoPreview',
  components: { X, ChevronLeft, ChevronRight, Pencil },
  props: {
    photo: { type: Object, required: true },
    photos: { type: Array, default: () => [] },
    featureName: { type: String, default: '' },
    canEdit: { type: Boolean, default: false }
  },
  emits: ['close', 'edit-description'],
  data() {
    return { index: 0, imageState: 'loading', returnFocus: null, closing: false, backdropPointer: false }
  },
  computed: {
    items() { return this.photos.length ? this.photos : [this.photo] },
    currentPhoto() { return this.items[this.index] || this.items[0] },
    imageKey() { return `${this.index}:${this.currentPhoto.url}` }
  },
  watch: {
    'photo.url'() { this.syncSelection() },
    'photo.id'() { this.syncSelection() },
    photos() { this.syncSelection() },
    'items.length'() { this.syncSelection() },
    'currentPhoto.url'() { this.imageState = 'loading' }
  },
  mounted() {
    this.syncSelection()
    this.returnFocus = this.$refs.dialog.ownerDocument.activeElement
    this.$refs.dialog.showModal()
    this.$refs.closeButton.focus()
  },
  beforeUnmount() {
    this.closing = true
    if (this.$refs.dialog.open) this.$refs.dialog.close()
    this.restoreFocus()
  },
  methods: {
    editDescription() {
      if (this.canEdit && !this.closing) this.$emit('edit-description', this.currentPhoto)
    },
    syncSelection() {
      let index = this.photo.id == null ? -1 : this.items.findIndex(item => item.id === this.photo.id)
      if (index < 0) index = this.items.findIndex(item => item.url === this.photo.url)
      this.changePhoto(Math.max(0, index) - this.index)
    },
    changePhoto(step) {
      const index = this.index + step
      if (this.closing || index < 0 || index >= this.items.length || index === this.index) return
      this.index = index
      this.imageState = 'loading'
    },
    onKeydown(event) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        event.target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      this.changePhoto(event.key === 'ArrowLeft' ? -1 : 1)
    },
    restoreFocus() {
      if (this.returnFocus?.isConnected) this.returnFocus.focus()
      this.returnFocus = null
    },
    requestClose() {
      if (this.closing) return
      this.closing = true
      if (this.$refs.dialog.open) this.$refs.dialog.close()
      this.restoreFocus()
      this.$emit('close')
    },
    isBackdrop(event) {
      const dialog = this.$refs.dialog
      if (event.target !== dialog) return false
      const bounds = dialog.getBoundingClientRect()
      return event.clientX < bounds.left || event.clientX > bounds.right ||
        event.clientY < bounds.top || event.clientY > bounds.bottom
    },
    onPointerDown(event) { this.backdropPointer = this.isBackdrop(event) },
    onBackdropClick(event) {
      if (this.backdropPointer && this.isBackdrop(event)) this.requestClose()
      this.backdropPointer = false
    },
    onImageLoad(event) {
      if (!this.closing && event.target === this.$refs.image) this.imageState = 'loaded'
    },
    onImageError(event) {
      if (!this.closing && event.target === this.$refs.image) this.imageState = 'error'
    }
  }
}
</script>

<style scoped>
.photo-preview {
  box-sizing: border-box;
  width: min(1200px, calc(100vw - 24px));
  height: min(900px, calc(100dvh - 24px));
  max-width: calc(100vw - 24px);
  max-height: calc(100dvh - 24px);
  margin: auto;
  padding: 0;
  border: 1px solid #52525b;
  border-radius: 8px;
  color: #f4f4f5;
  background: #18181b;
  font-size: 14px;
  letter-spacing: 0;
  overflow: hidden;
}
.photo-preview[open] { display: grid; grid-template-rows: 56px minmax(0, 1fr); }
.photo-preview::backdrop { background: rgb(0 0 0 / 80%); }
header { display: flex; align-items: center; gap: 12px; padding: 6px 12px; border-bottom: 1px solid #3f3f46; }
.feature-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; }
.photo-count { flex-shrink: 0; margin-left: auto; color: #d4d4d8; font-size: 12px; font-variant-numeric: tabular-nums; }
button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  flex-shrink: 0;
  padding: 0;
  border: 1px solid #71717a;
  border-radius: 4px;
  color: inherit;
  background: #27272a;
  cursor: pointer;
}
button:hover:not(:disabled) { background: #3f3f46; }
button:disabled { opacity: 0.4; cursor: default; }
button:focus-visible, .caption-body:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
figure { display: grid; grid-template-rows: minmax(0, 1fr) min(160px, 28dvh); min-width: 0; min-height: 0; margin: 0; }
.image-stage { position: relative; display: grid; place-items: center; min-width: 0; min-height: 0; overflow: hidden; }
img { position: absolute; inset: 0; box-sizing: border-box; width: 100%; height: 100%; padding: 16px; object-fit: contain; }
.previous, .next { position: absolute; top: 50%; transform: translateY(-50%); }
.previous { left: 12px; }
.next { right: 12px; }
p { margin: 0; }
figcaption { min-height: 0; padding: 16px 20px; color: #27272a; background: #fafafa; border-top: 1px solid #d4d4d8; }
.caption-body { height: 100%; overflow: auto; overflow-wrap: anywhere; line-height: 1.6; }
.caption-heading { display: flex; align-items: flex-start; gap: 8px; }
.filename { flex: 1; min-width: 0; font-weight: 600; }
.edit-description { width: auto; height: 32px; gap: 6px; padding: 4px 8px; color: #3f3f46; background: #fff; font-size: 12px; white-space: nowrap; }
.edit-description:hover { background: #e4e4e7; }
.description { margin-top: 8px; color: #52525b; white-space: pre-wrap; }
@media (max-width: 480px) {
  header { gap: 8px; padding-inline: 8px; }
  img { padding: 8px; }
  figcaption { padding: 12px; }
  .previous { left: 8px; }
  .next { right: 8px; }
}
</style>
