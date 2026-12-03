import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadSource } from './load-source.js'

test('managed status uses server evaluation and never local thresholds', async () => {
  const { managedStatus } = await loadSource('src/services/warningMonitoringView.js')
  const config = { sources: { rainfall: { enabled: true } }, rules: { rainfall: { enabled: true } } }
  assert.equal(managedStatus('rainfall', { dataStatus: 'ok', evaluation: { level: 'high', reason: '正式規則超標' } }, config).level, 'high')
  assert.equal(managedStatus('rainfall', { dataStatus: 'error', evaluation: { level: 'normal' } }, config).level, 'unknown')
  assert.equal(managedStatus('rainfall', { dataStatus: 'stale', evaluation: { level: 'high', reason: '上次紅色警戒' } }, config).level, 'high')
  assert.equal(managedStatus('rainfall', null, null).level, 'unknown')
  assert.equal(managedStatus('rainfall', null, { ...config, rules: { rainfall: { enabled: false } } }).enabled, false)
})

test('managed payload preserves saved observation and exposes failure rather than zero or normal', async () => {
  const { managedChartPayload } = await loadSource('src/services/warningMonitoringView.js')
  const source = { dataStatus: 'stale', data: { time_series: [{ hourly: 3 }], observationTime: '2026-12-02T00:00:00Z' } }
  const body = managedChartPayload(source)
  assert.equal(body.dataStatus, 'stale')
  assert.equal(body.time_series[0].hourly, 3)
  assert.equal(source.data.dataStatus, undefined)
  assert.equal(managedChartPayload(null).dataStatus, 'not_configured')
})

test('data-health helper rejects stale, disabled and unpublished managed measurements', async () => {
  const { getMonitoringState } = await loadSource('src/utils/monitoringData.js')
  for (const dataStatus of ['stale', 'disabled', 'unpublished', 'pending', 'missing', 'invalid', 'config_changed']) {
    assert.equal(getMonitoringState({ dataStatus, time_series: [{ hourly: 0 }] }).available, false)
  }
})

test('explicitly validated historical charts are viewable without making stale sources normal', async () => {
  const { managedChartPayload, managedStatus } = await loadSource('src/services/warningMonitoringView.js')
  const { getMonitoringState } = await loadSource('src/utils/monitoringData.js')
  const source = { chartStatus: 'historical', dataStatus: 'stale', data: { dataType: 'microseismic', time_series: [{ type: 'TYPE NOISE', value: 68.4 }] }, evaluation: { level: 'normal' } }
  const body = managedChartPayload(source)
  assert.equal(body.dataStatus, 'historical')
  assert.match(body.monitoringNotice, /過期/)
  assert.equal(getMonitoringState(body).available, true)
  assert.equal(managedStatus('microseismic', source, { sources: { microseismic: { enabled: true } }, rules: { microseismic: { enabled: true } } }).level, 'unknown')
  for (const dataStatus of ['error', 'invalid', 'config_changed', 'disabled']) {
    assert.equal(managedChartPayload({ ...source, dataStatus }).dataStatus, dataStatus)
  }
})

test('strong-motion historical chart has an explicit non-live notice', async () => {
  const { managedChartPayload } = await loadSource('src/services/warningMonitoringView.js')
  const result = managedChartPayload({ chartStatus: 'historical', dataStatus: 'stale', data: { dataType: 'strong_motion', parsed: { timeSeries: [{ time: 0, absAcceleration: 4.2 }] } } })
  assert.equal(result.dataStatus, 'historical')
  assert.match(result.monitoringNotice, /歷史/)
})

test('connection test wording distinguishes an accessible stale feed from a failed connection', async () => {
  const { default: tab } = await loadSource('src/components/warning/WarningSourcesTab.vue')
  const vm = { ...tab.methods }
  assert.match(vm.testStatus({ success: true, dataStatus: 'stale', observedAt: '2025-12-19T04:23:28Z' }), /可連線/)
  assert.doesNotMatch(vm.testStatus({ success: false, dataStatus: 'error' }), /可連線/)
})
