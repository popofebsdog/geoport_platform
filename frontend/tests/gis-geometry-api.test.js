import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadSource } from './load-source.js'

const path = 'src/services/gisGeometryApi.js'
const stubs = { '@/services/api.js': 'export default { post: (...args) => globalThis.__geometryPost(...args) }' }

test('coordinate and measurement tools unwrap the shared API response and forward payload/signal', async () => {
  const calls = []
  const geometry = { type: 'Point', coordinates: [121, 24] }
  const measured = { kind: 'area', squareMetres: 123, perimeterMetres: 45 }
  globalThis.__geometryPost = async (...args) => {
    calls.push(args)
    return { success: true, data: calls.length === 1 ? { geometry } : measured }
  }
  try {
    const { gisGeometryApi } = await loadSource(path, {}, undefined, stubs)
    const signal = new AbortController().signal
    const coordinates = { type: 'Point', crs: 'EPSG:3826', points: [[250000, 2700000]] }
    const measurement = { kind: 'area', points: [[121, 24], [122, 24], [122, 25]] }
    assert.deepEqual(await gisGeometryApi.coordinates('p/a', coordinates, signal), { geometry })
    assert.equal(await gisGeometryApi.measure('p/a', measurement, signal), measured)
    assert.deepEqual(calls, [
      ['/gis/p%2Fa/tools/coordinates', coordinates, { signal, timeout: 0 }],
      ['/gis/p%2Fa/tools/measure', measurement, { signal, timeout: 0 }]
    ])
  } finally { delete globalThis.__geometryPost }
})

test('tools reject unsuccessful envelopes and preserve server messages/status and transport errors', async () => {
  try {
    const { gisGeometryApi } = await loadSource(path, {}, undefined, stubs)
    for (const method of ['coordinates', 'measure']) {
      globalThis.__geometryPost = async () => ({ success: false, status: 422, message: 'Invalid geometry' })
      await assert.rejects(gisGeometryApi[method]('p', {}), error => error.message === 'Invalid geometry' && error.status === 422)
      globalThis.__geometryPost = async () => ({ success: false })
      await assert.rejects(gisGeometryApi[method]('p', {}), /操作失敗/)
      const failure = new Error('Request cancelled')
      globalThis.__geometryPost = async () => { throw failure }
      await assert.rejects(gisGeometryApi[method]('p', {}), error => error === failure)
    }
  } finally { delete globalThis.__geometryPost }
})

test('coordinate dialog accepts parent errors without owning persistence or clearing submitted rows', async () => {
  const { default: component } = await loadSource('src/components/project/GISCoordinateEntry.vue')
  assert.equal(component.props.serverError.type, String)
  assert.equal(component.props.serverError.default, '')
  const events = []
  const vm = { ...component.data(), busy: false, serverError: 'Server validation failed', $emit: (...args) => events.push(args) }
  for (const [key, method] of Object.entries(component.methods)) vm[key] = method.bind(vm)
  vm.rows = [{ x: '121', y: '24' }]
  vm.submit()
  assert.equal(vm.serverError, 'Server validation failed')
  assert.deepEqual(vm.rows, [{ x: '121', y: '24' }])
  assert.equal(events[0][0], 'submit')
})
