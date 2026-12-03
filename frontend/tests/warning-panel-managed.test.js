import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadSource } from './load-source.js'

const panel = (await loadSource('src/components/warning/ChartDataPanel.vue')).default
function vm(props = {}, component = panel) {
  const value = { ...component.data(), ...props, $nextTick: async () => {} }
  for (const [key, method] of Object.entries(component.methods)) value[key] = method.bind(value)
  for (const [key, get] of Object.entries(component.computed)) Object.defineProperty(value, key, { get: get.bind(value), configurable: true })
  return value
}

const kinds = ['microseismic', 'rainfall', 'earthquake']
const published = yellow => ({
  sources: Object.fromEntries(kinds.map(kind => [kind, { enabled: true }])),
  rules: Object.fromEntries(kinds.map(kind => [kind, { enabled: true, yellow, red: yellow + 10 }]))
})
const monitoring = version => ({ settingsVersion: version, sources: Object.fromEntries(kinds.map(kind => [kind, {
  dataStatus: 'ok', evaluation: { level: 'normal' }, data: { time_series: [{ hourly: 0, accumulated: 0, pga: 0 }], observedAt: `version-${version}` }
}])) })

async function managedLoader(t, response) {
  const calls = [], polls = []
  const previous = globalThis.__managedPanelGet
  globalThis.__managedPanelGet = async path => { calls.push(path); return { success: true, data: response(path) } }
  t.after(() => { globalThis.__managedPanelGet = previous })
  const { default: component } = await loadSource('src/components/warning/ChartDataPanel.vue', {}, undefined, {
    '@/services/api': 'export default { get: (...args) => globalThis.__managedPanelGet(...args) };'
  })
  const realTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay !== 15000) return realTimeout(callback, delay, ...args)
    const poll = { callback, delay }; polls.push(poll); return poll
  })
  t.mock.method(globalThis, 'clearTimeout', timer => {
    if (timer?.delay !== 15000) return realClearTimeout(timer)
    const index = polls.indexOf(timer); if (index >= 0) polls.splice(index, 1)
  })
  return { value: vm({ managedMonitoring: true, regionId: 'r' }, component), calls, polls }
}

for (const [settingsVersion, monitoringVersion, previousLevel] of [[2, 1, 'normal'], [1, 2, 'high']]) {
  test(`managed chart rejects settings v${settingsVersion} with monitoring v${monitoringVersion} without immediate retry`, async t => {
    const { value, calls, polls } = await managedLoader(t, path => path.endsWith('/settings')
      ? { publishedVersion: settingsVersion, published: published(50) } : monitoring(monitoringVersion))
    value.managedSettings = { publishedVersion: 1, published: published(20) }
    value.rainfallThresholds = { yellow: 20, red: 30 }
    value.managedSources = Object.fromEntries(kinds.map(kind => [kind, { dataStatus: 'ok', evaluation: { level: previousLevel } }]))
    await value.loadManagedMonitoring()
    assert.equal(value.resolveRainfallStatus(value.chartData.chart2).level, 'unknown')
    assert.match(value.managedError, /版本.*不一致/)
    assert.equal(value.managedSettings, null)
    assert.deepEqual(value.rainfallThresholds, { yellow: null, red: null })
    for (const [key, kind] of [['chart1', 'microseismic'], ['chart2', 'rainfall'], ['chart3', 'earthquake']]) {
      assert.equal(value.managedSources[kind].dataStatus, 'error')
      assert.equal(value.chartData[key].dataStatus, 'error')
      assert.equal(value.chartData[key].observedAt, undefined)
    }
    assert.deepEqual(value.loading, { chart1: false, chart2: false, chart3: false })
    assert.equal(value.managedLoad, null)
    assert.equal(calls.length, 2)
    assert.equal(polls.length, 1)
  })
}

test('managed version mismatch recovers only on the next scheduled coherent poll', async t => {
  let monitoringVersion = 1
  const { value, calls, polls } = await managedLoader(t, path => path.endsWith('/settings')
    ? { publishedVersion: 2, published: published(50) } : monitoring(monitoringVersion))
  await value.loadManagedMonitoring()
  assert.equal(value.resolveRainfallStatus(value.chartData.chart2).level, 'unknown')
  assert.equal(calls.length, 2)
  assert.equal(polls.length, 1)
  monitoringVersion = 2
  await polls.shift().callback()
  assert.equal(calls.length, 4)
  assert.equal(polls.length, 1)
  assert.equal(value.managedError, '')
  assert.equal(value.managedSettings.publishedVersion, 2)
  assert.deepEqual(value.rainfallThresholds, { yellow: 50, red: 60 })
  assert.equal(value.chartData.chart2.observedAt, 'version-2')
  assert.equal(value.resolveRainfallStatus(value.chartData.chart2).level, 'normal')
})

test('managed chart status follows saved server rules, not browser rainfall values or region name', () => {
  const value = vm({ managedMonitoring: true, regionId: 'r', regionName: '非台七地區' })
  value.managedSettings = { published: { sources: { rainfall: { enabled: true }, earthquake: { enabled: true } }, rules: { rainfall: { enabled: true }, earthquake: { enabled: true } } } }
  value.managedSources = { rainfall: { dataStatus: 'ok', evaluation: { level: 'high' } }, earthquake: { dataStatus: 'ok', evaluation: { level: 'medium' } } }
  value.rainfallThresholds = { yellow: 999999, red: 9999999 }
  assert.equal(value.resolveRainfallStatus({ time_series: [{ accumulated: 0 }] }).level, 'high')
  assert.equal(value.resolveStrongMotionStatus({ time_series: [{ pga: 0 }] }).level, 'medium')
  assert.equal(value.shouldShowStrongMotion, true)
  value.managedSettings = null
  assert.equal(value.resolveRainfallStatus({ time_series: [{ accumulated: 0 }] }).level, 'unknown')
})

test('central mode never writes local browser thresholds and exposes formal null values', t => {
  const previous = globalThis.localStorage
  let writes = 0
  globalThis.localStorage = { setItem() { writes++ } }
  t.after(() => { globalThis.localStorage = previous })
  const value = vm({ managedMonitoring: true, regionId: 'r' })
  value.rainfallThresholds = { yellow: null, red: null }
  value.setRainfallThreshold('red', '40')
  assert.equal(value.rainfallThresholds.red, null)
  assert.equal(writes, 0)
})

test('new platform permits one healthy configured indicator but never no configured indicators', async () => {
  const { default: page } = await loadSource('src/views/EarlyWarning.vue')
  const value = { warningManagementEnabled: true, selectedRegionCode: 'r', alertLightSummary: { red: 0, yellow: 0 }, monitorStatusSummary: [{ level: 'normal', enabled: true }] }
  assert.equal(page.computed.overallRiskLevel.call(value), 'normal')
  value.monitorStatusSummary = [{ level: 'unknown', enabled: false }]
  assert.equal(page.computed.overallRiskLevel.call(value), 'unknown')
})

test('leaving the warning page respects unsaved manager changes', async () => {
  const { default: page } = await loadSource('src/views/EarlyWarning.vue')
  assert.equal(page.beforeRouteLeave.call({ $refs: { regionManager: { confirmDiscard: () => false } } }), false)
  assert.equal(page.beforeRouteLeave.call({ $refs: { regionManager: { confirmDiscard: () => true } } }), true)
  assert.equal(page.beforeRouteLeave.call({ $refs: {} }), true)
})
