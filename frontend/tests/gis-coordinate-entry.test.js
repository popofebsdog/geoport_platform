import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadSource } from './load-source.js'

test('coordinate paste uses a CSV parser and accepts quoted CSV and Excel tabs without guessing invalid numbers', async () => {
  const service = await loadSource('src/services/gisGeometryApi.js')
  assert.deepEqual(service.parseCoordinateText('X,Y\n"250000","2700000"\n250010,2700010'), [[250000, 2700000], [250010, 2700010]])
  assert.deepEqual(service.parseCoordinateText('121\t24\n121.01\t24.01'), [[121, 24], [121.01, 24.01]])
  for (const text of ['', '1,2,3', '121,', 'Infinity,24', 'x,wrong\n1,2', 'a,b', '1,2\n3']) assert.throws(() => service.parseCoordinateText(text))
})

test('coordinate entry emits typed ordered vertices and never saves a layer itself', async () => {
  const { default: component } = await loadSource('src/components/project/GISCoordinateEntry.vue')
  const values = []
  const vm = { ...component.data(), busy: false, $emit: (event, value) => values.push({ event, value }) }
  for (const [key, method] of Object.entries(component.methods)) vm[key] = method.bind(vm)
  vm.kind = 'LineString'; vm.crs = 'EPSG:3826'; vm.label = '測線'
  vm.rows = [{ x: '250000', y: '2700000' }, { x: '250010', y: '2700010' }]
  vm.submit()
  assert.deepEqual(values[0], { event: 'submit', value: { type: 'LineString', crs: 'EPSG:3826', points: [[250000, 2700000], [250010, 2700010]], label: '測線' } })
  vm.busy = true; vm.submit(); assert.equal(values.length, 1)
})
