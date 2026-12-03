import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { loadSource, frontendRoot } from './load-source.js'

test('assistant client uses account API only, sends history and supports cancellation', async () => {
  const requests = []
  globalThis.__assistantRequest = async (url, options) => { requests.push({ url, options }); return { ok: true, json: async () => ({ success: true, data: { answer: '回答' } }) } }
  const { gisAssistantApi } = await loadSource('src/services/gisAssistantApi.js', {}, undefined, {
    '@/utils/urls.js': 'export const apiUrl = p => `/api/${p}`; export const fetchWithAccount = (...args) => globalThis.__assistantRequest(...args)'
  })
  const signal = new AbortController().signal
  await gisAssistantApi.chat('project', [{ role: 'user', content: '圖層？' }], null, signal)
  assert.equal(requests[0].url, '/api/gis-assistant/project/chat')
  assert.equal(requests[0].options.signal, signal)
  assert.equal(JSON.parse(requests[0].options.body).messages[0].role, 'user')
  delete globalThis.__assistantRequest
})

test('closing floating dialog cancels and discards late answers; plain text rendering and private-only mount', async () => {
  const { default: component } = await loadSource('src/components/project/GISAssistantDialog.vue')
  let resolve
  const api = { status: async () => ({ available: true }), chat: () => new Promise(done => { resolve = done }) }
  const vm = { ...component.data(), open: true, projectId: 'project', selectedLayerId: '', enabled: true, api, $nextTick: async () => {}, $refs: {}, $emit: () => {} }
  for (const [key, method] of Object.entries(component.methods)) vm[key] = method.bind(vm)
  vm.status = { available: true }; vm.input = '圖層？'
  const pending = vm.send()
  assert.equal(vm.busy, true)
  const signal = vm.controller.signal
  vm.stop()
  assert.equal(signal.aborted, true)
  resolve({ answer: '過期答案', sources: [] }); await pending
  assert.equal(vm.messages.some(item => item.content === '過期答案'), false)
  const source = await readFile(`${frontendRoot}/src/components/project/GISAssistantDialog.vue`, 'utf8')
  assert.doesNotMatch(source, /v-html|showModal\(/)
  assert.match(source, /\.show\(/)
  const shared = await readFile(`${frontendRoot}/src/components/project/SharedGISMap.vue`, 'utf8')
  assert.doesNotMatch(shared, /GISAssistant|gisAssistant/)
})
