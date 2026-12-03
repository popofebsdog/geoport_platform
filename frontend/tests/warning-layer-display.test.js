import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadSource } from './load-source.js'

test('active warning layers retain multiple entries of the same purpose and published styles', async () => {
  const { activeWarningLayers } = await loadSource('src/services/warningLayerDisplay.js')
  const rows = [{ id: 'a', active: true, purpose: 'road', order: 2 }, { id: 'b', active: true, purpose: 'road', order: 1 },
    { id: 'c', active: false, purpose: 'hotspot' }]
  assert.deepEqual(activeWarningLayers(rows).map(row => row.id), ['b', 'a'])
  assert.deepEqual(rows.map(row => row.id), ['a', 'b', 'c'])
})

test('layer data reads are scoped, account-aware and fail rather than accepting an unsuccessful body', async t => {
  const old = { window: globalThis.window, localStorage: globalThis.localStorage }
  globalThis.window = { location: { origin: 'https://app.test' } }
  globalThis.localStorage = { getItem: () => 'test-account' }
  t.after(() => Object.assign(globalThis, old))
  const { readWarningLayer } = await loadSource('src/services/warningLayerDisplay.js')
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/warning-management/regions/region%2Fa/layers/legacy%3Alayer%2Fb/data')
    assert.equal(options.credentials, 'include')
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test-account')
    return new Response(JSON.stringify({ success: false, message: '圖層無法讀取' }), { status: 200 })
  })
  await assert.rejects(readWarningLayer('region/a', 'legacy:layer/b'), /圖層無法讀取/)
})

test('managed data reads pin the displayed publication version', async t => {
  const old = { window: globalThis.window, localStorage: globalThis.localStorage }
  globalThis.window = { location: { origin: 'https://app.test' } }
  globalThis.localStorage = { getItem: () => null }
  t.after(() => Object.assign(globalThis, old))
  const { readWarningLayer } = await loadSource('src/services/warningLayerDisplay.js')
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, '/api/warning-management/regions/r/layers/l/data?version=3')
    return new Response(JSON.stringify({ success: true, data: { kind: 'vector' } }))
  })
  assert.equal((await readWarningLayer('r', 'l', undefined, 3)).kind, 'vector')
})
