<template>
  <figure>
    <img v-if="url && !failed && !imageFailed" :src="url" :alt="photo.description || photo.name" loading="lazy" @error="onError" />
    <div v-else class="publication-photo-state" role="status">{{ failed || imageFailed ? '影像無法載入，請查閱附件索引' : '載入中…' }}</div>
    <figcaption>{{ photo.caption }}<p v-if="photo.description" class="publication-photo-description">原始登錄說明：{{ photo.description }}</p></figcaption>
  </figure>
</template>

<script>
export default {
  name: 'PublicationPhoto',
  props: { photo: { type: Object, required: true }, url: String, failed: Boolean },
  data: () => ({ imageFailed: false }),
  watch: { url() { this.imageFailed = false } },
  methods: { onError() { this.imageFailed = true } }
}
</script>
