import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadSource } from './load-source.js'
import { generateWarningLightHTML } from '../src/utils/warningLightMarkerHelper.js'

function instance(component, extra = {}) {
  const context = { ...component.data.call(extra), ...component.methods, ...extra }
  for (const [key, get] of Object.entries(component.computed || {})) Object.defineProperty(context, key, { get: () => get.call(context) })
  return context
}

test('external colors refresh only the linked marker and update both summary cards without changing warning status', async () => {
  const page = (await loadSource('src/views/EarlyWarning.vue', { VITE_WARNING_MANAGEMENT_ENABLED: 'true' })).default
  const sourceUrl = 'http://140.113.21.54/GeoSlop/trafficlight.html'
  const external = { light_id: 'linked', region_id: 't7', mileage: '049K+400', latitude: 24.67, longitude: 121.4,
    current_level: 'green', metadata: { externalLight: { provider: 'collab-daman', sourceUrl } } }
  const manual = { ...external, light_id: 'manual', metadata: {} }
  const icons = []
  const marker = light => ({ setIcon: html => icons.push([light.light_id, html]), isPopupOpen: () => false })
  const map = { getZoom: () => 17, hasLayer: () => true, closePopup() {} }
  const vm = instance(page, { selectedRegionId: 't7', selectedRegionCode: '台7線', currentAlertLights: [external, manual],
    monitorStatusSummary: [{ enabled: false, level: 'unknown' }],
    alertLightMarkers: [external, manual].map(data => ({ data, marker: marker(data) })), $refs: { projectMap: { map } } })
  vm.alertLightIcon = (light, zoom) => generateWarningLightHTML(vm.alertLightVisual(light), zoom)
  const checkDisplay = (distribution, abnormal, tone) => {
    const cards = new Map(vm.priorityCards.map(card => [card.label, card]))
    assert.equal(cards.get('燈號分布').value, distribution)
    assert.equal(cards.get('異常燈號').value, `${abnormal} 處`)
    assert.equal(cards.get('燈號分布').level, tone)
    assert.equal(cards.get('異常燈號').level, tone)
    assert.equal(vm.highestAlertLabel, '-')
    assert.equal(vm.pendingIncidentCount, 0)
  }

  assert.match(vm.alertLightIcon(external), /data-light-level="unknown"/)
  checkDisplay('0/0/1', 0, 'unknown')
  vm.handleDamanLightReading({ regionId: 'other', lightId: 'linked', color: 'red' })
  vm.handleDamanLightReading({ regionId: 't7', lightId: 'manual', color: 'red' })
  assert.equal(icons.length, 0)

  for (const [color, distribution, abnormal, tone] of [
    ['red', '1/0/1', 1, 'high'], ['yellow', '0/1/1', 1, 'medium'],
    ['green', '0/0/2', 0, 'normal'], [null, '0/0/1', 0, 'unknown']
  ]) {
    vm.handleDamanLightReading({ regionId: 't7', lightId: 'linked', color })
    const [id, html] = icons.at(-1)
    assert.equal(id, 'linked')
    assert.match(html, new RegExp(`data-light-level="${color || 'unknown'}"`))
    assert.doesNotMatch(html, /不建議通行/)
    checkDisplay(distribution, abnormal, tone)
  }
  assert.match(vm.priorityCards.find(card => card.label === '燈號分布').hint, /1 處未確認/)
  assert.match(vm.mapLightSummaryLabel, /未確認 1/)
  assert.match(icons.at(-1)[1], /#78818b/)
  assert.equal(icons.length, 4)

  vm.updateAlertLightMarkersVisibility()
  assert.match(icons.at(-2)[1], /data-light-level="unknown"/)
  assert.match(icons.at(-1)[1], /data-light-level="green"/)
  vm.alertSourceTarget = external
  vm.applyAlertLightSource({ lightId: 'linked', sourceUrl: null })
  assert.equal(vm.damanAlertLight, null)
  assert.match(icons.at(-1)[1], /data-light-source="manual"/)
  checkDisplay('0/0/2', 0, 'normal')
  assert.equal(external.current_level, 'green')
  assert.deepEqual(vm.alertLightSummary, { red: 0, yellow: 0, green: 2 })
})

test('the external card relays the checked reading and clears it after a failed or mismatched poll', async t => {
  let next = { lightId: 'linked', color: 'green', observedAt: '2026-12-13T14:00:09.000Z' }
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => {
      if (next instanceof Error) throw next
      return { success: true, data: next }
    }
  }))
  const component = (await loadSource('src/components/warning/DamanExternalLight.vue', {}, undefined, {
    '@/utils/urls.js': 'export const apiUrl = path => path; export const fetchWithAccount = (...args) => fetch(...args);'
  })).default
  const readings = []
  const vm = instance(component, { regionId: 't7', lightId: 'linked', $emit: (event, data) => readings.push([event, data]) })
  vm.schedule = () => {}
  await vm.refresh()
  assert.equal(vm.lampText, '原頁燈號：綠燈')
  assert.equal(vm.displayTime(vm.snapshot.observedAt), '2026/12/13 22:00:09')
  assert.deepEqual(readings.at(-1), ['reading-changed', { regionId: 't7', lightId: 'linked', color: 'green' }])
  next = new Error('offline')
  await vm.refresh()
  assert.equal(vm.lampText, '原頁燈號無法讀取')
  assert.equal(readings.at(-1)[1].color, null)
  next = { lightId: 'manual', color: 'red' }
  await vm.refresh()
  assert.equal(vm.missingLink, true)
  assert.equal(readings.at(-1)[1].color, null)
})
