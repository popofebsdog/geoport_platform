import { test, expect } from '@jest/globals';
import { assessWarningObservation, evaluateWarningRule, normalizeWarningObservation } from '../src/services/warningRuleEvaluator.js';
import * as evaluator from '../src/services/warningRuleEvaluator.js';
import { earthquakeArchive, microseismicArchive } from './fixtures/warning-waveform.js';

const now = '2026-12-03T04:00:00.000Z';
const source = { enabled: true, staleSeconds: 600, pollSeconds: 30 };
const rule = { enabled: true, metric: 'pga', yellow: 5, red: 10, triggerSeconds: 0, recoverySeconds: 0 };
const observation = { observedAt: now, fetchedAt: now, payload: { pga: 0 }, dataStatus: 'ok' };
const run = (changes = {}) => evaluateWarningRule({ kind: 'earthquake', rule, source, observation, now, published: true, ...changes });

test.each([[0, 'normal'], [5, 'medium'], [10, 'high']])('PGA %s evaluates to %s without fabricated defaults', (pga, level) => {
  expect(run({ observation: { ...observation, payload: { pga } } })).toMatchObject({ level, value: pga, reason: expect.any(String), text: expect.any(String) });
});
test.each([
  { published: false }, { rule: { ...rule, enabled: false } }, { source: { ...source, enabled: false } },
  { observation: null }, { observation: { ...observation, observedAt: 'bad' } },
  { observation: { ...observation, observedAt: '2020-01-01T00:00:00Z' } },
  { observation: { ...observation, observedAt: '2027-01-01T00:00:00Z' } },
  { observation: { ...observation, payload: { pga: null } } },
  { observation: { ...observation, dataStatus: 'error' } }, { rule: { ...rule, yellow: null } }
])('unhealthy or inactive configuration never becomes normal: %j', changes => {
  expect(run(changes).level).toBe('unknown');
});
test('degraded readings retain high alert, not a normal reading or candidate duration', () => {
  const previous = { level: 'high', candidateLevel: 'normal', candidateSince: now };
  expect(run({ previous, observation: null })).toMatchObject({ level: 'high', dataStatus: 'missing', candidateLevel: null });
  expect(run({ previous: { level: 'normal' }, observation: null }).level).toBe('unknown');
});
test('trigger duration requires advancing observation time, not repeated fetches', () => {
  const changes = { rule: { ...rule, triggerSeconds: 60 }, observation: { ...observation, payload: { pga: 11 } } };
  const pending = run(changes);
  expect(pending).toMatchObject({ level: 'unknown', candidateLevel: 'high', candidateSince: now });
  expect(run({ ...changes, now: '2026-12-03T04:01:00Z', previous: pending }).level).toBe('unknown');
  expect(run({ ...changes, now: '2026-12-03T04:01:00Z', previous: pending,
    observation: { ...changes.observation, observedAt: '2026-12-03T04:01:00Z' } }).level).toBe('high');
});
test('recovery duration retains high alert until continuous valid recovery', () => {
  const changes = { rule: { ...rule, recoverySeconds: 60 }, previous: { level: 'high' } };
  const pending = run(changes);
  expect(pending.level).toBe('high');
  expect(run({ ...changes, previous: pending, now: '2026-12-03T04:01:00Z', observation: { ...observation, observedAt: '2026-12-03T04:01:00Z' } }).level).toBe('normal');
});
test('rainfall uses exact configured rolling window, never whole-day accumulated totals', () => {
  const timeSeries = [
    { observedAt: '2026-12-03T01:00:00Z', accumulated: 50, hourly: 0 },
    { observedAt: '2026-12-03T02:00:00Z', accumulated: 60, hourly: 10 },
    { observedAt: '2026-12-03T03:00:00Z', accumulated: 70, hourly: 10 },
    { observedAt: now, accumulated: 80, hourly: 10 }
  ];
  const changes = { kind: 'rainfall', rule: { ...rule, metric: 'accumulated', windowHours: 2, yellow: 25, red: 50 },
    observation: { ...observation, payload: { accumulated: 80, timeSeries } } };
  expect(run(changes)).toMatchObject({ level: 'normal', value: 20 });
  expect(run({ ...changes, observation: { ...observation, payload: { timeSeries: timeSeries.slice(-2) } } }).level).toBe('unknown');
});
test('rainfall counter reset, gaps and malformed values cannot create normal', () => {
  const base = { kind: 'rainfall', rule: { ...rule, metric: 'accumulated', windowHours: 1 } };
  for (const end of [1, null, NaN]) {
    expect(run({ ...base, observation: { ...observation, payload: { timeSeries: [
      { observedAt: '2026-12-03T03:00:00Z', accumulated: 20 }, { observedAt: now, accumulated: end }
    ] } } }).level).toBe('unknown');
  }
});
test('microseismic uses configured exact types, not numeric duration or hardcoded labels', () => {
  const microRule = { enabled: true, warningTypes: ['TYPE A'], alertTypes: ['TYPE B'], triggerSeconds: 0, recoverySeconds: 0 };
  for (const [types, level] of [[[], 'normal'], [['TYPE A'], 'medium'], [['TYPE B'], 'high']]) {
    expect(run({ kind: 'microseismic', rule: microRule, observation: { ...observation, payload: { types } } }).level).toBe(level);
  }
  expect(run({ kind: 'microseismic', rule: microRule, observation: { ...observation, payload: {} } }).level).toBe('unknown');
});
test('fixed feed normalization retains observation and fetch timestamps separately', () => {
  const result = { success: true, timestamp: now, data: { pga: 0, observedAt: '2026-12-03T03:59:00Z', dataStatus: 'ok' } };
  expect(normalizeWarningObservation('earthquake', result)).toMatchObject({ observedAt: '2026-12-03T03:59:00Z', fetchedAt: now, payload: result.data });
});

test('managed microseismic evaluates exact recent catalog types with a valid flag heartbeat', () => {
  const microRule = { enabled: true, warningTypes: ['TYPE A'], alertTypes: ['TYPE B'], triggerSeconds: 0, recoverySeconds: 0 };
  const payload = { flagsObservedAt: now, warningFlags: [{ Measurements: [{ Value: 0, TimeStamp: now }] }],
    catalog: { date: '20261203', headers: ['No', 'DateTime(UTC+0)', 'Time(sec)', 'Type'], records: [{ 'DateTime(UTC+0)': '2026-12-03-03-59-00', Type: 'TYPE B' }] } };
  expect(run({ kind: 'microseismic', rule: microRule, observation: { ...observation, payload } }).level).toBe('high');
  payload.catalog.records = [];
  expect(run({ kind: 'microseismic', rule: microRule, observation: { ...observation, payload } }).level).toBe('normal');
  payload.catalog.date = '20250101';
  expect(run({ kind: 'microseismic', rule: microRule, observation: { ...observation, payload } }).level).toBe('unknown');
});

test('hourly metric is the latest hourly value, not a rolling sum of overlapping samples', () => {
  const timeSeries = [
    { observedAt: '2026-12-03T03:00:00Z', hourly: 1 },
    { observedAt: '2026-12-03T03:30:00Z', hourly: 1 },
    { observedAt: now, hourly: 1 }
  ];
  expect(run({ kind: 'rainfall', rule: { ...rule, metric: 'hourly', windowHours: 24 },
    observation: { ...observation, payload: { timeSeries, hourly: 1, accumulated: 100 } } })).toMatchObject({ level: 'normal', value: 1 });
});

test('adapter-declared empty or invalid raw data cannot normalize to healthy measurements', () => {
  expect(normalizeWarningObservation('earthquake', { success: true, timestamp: now,
    dataStatus: 'empty', data: { observedAt: now, pga: 0, dataStatus: 'empty' } }).dataStatus).toBe('invalid');
});

test('initial normal observations do not wait for an alert trigger duration', () => {
  expect(run({ rule: { ...rule, triggerSeconds: 60, recoverySeconds: 0 } }).level).toBe('normal');
});

test('stale gaps break continuous duration evidence, and backward samples are degraded', () => {
  const pending = run({ rule: { ...rule, triggerSeconds: 60 }, observation: { ...observation, payload: { pga: 11 } } });
  const later = '2026-12-03T04:11:00Z';
  expect(run({ rule: { ...rule, triggerSeconds: 60 }, previous: pending, now: later,
    observation: { ...observation, observedAt: later, payload: { pga: 11 } } })).toMatchObject({ level: 'unknown', candidateSince: new Date(later).toISOString() });
  expect(run({ previous: { level: 'high', dataStatus: 'ok', observedAt: '2026-12-03T04:01:00Z' } })).toMatchObject({ level: 'high', dataStatus: 'invalid' });
});

test('disabling a rule returns unknown even when its last active alert was high', () => {
  expect(run({ rule: { ...rule, enabled: false }, previous: { level: 'high' } })).toMatchObject({ level: 'unknown', dataStatus: 'disabled' });
});

test.each([[], undefined, ['No', 'DateTime(UTC+0)', 'wrong', 'Type']])('previously persisted unparsed catalog headers %j cannot clear an alert', headers => {
  const result = { success: true, dataStatus: 'empty', timestamp: now, data: {
    flagsObservedAt: now, warningFlags: [{ Measurements: [{ Value: 0, TimeStamp: now }] }],
    catalog: { date: '20261203', headers, records: [], count: 0 }
  } };
  expect(normalizeWarningObservation('microseismic', result).dataStatus).toBe('invalid');
  const stored = { ...observation, payload: result.data };
  expect(assessWarningObservation({ kind: 'microseismic', source, observation: stored, now }).dataStatus).toBe('invalid');
  expect(run({ kind: 'microseismic', observation: stored, previous: { level: 'high' },
    rule: { enabled: true, warningTypes: ['TYPE A'], alertTypes: ['TYPE B'], triggerSeconds: 0, recoverySeconds: 0 }
  })).toMatchObject({ level: 'high', dataStatus: 'invalid' });
});

test('24000-point legacy waveform normalizes below 1 MiB without losing samples or mutating raw data', () => {
  const result = earthquakeArchive();
  expect(Buffer.byteLength(JSON.stringify(result.data))).toBeGreaterThan(8 * 1048576);
  const normalized = normalizeWarningObservation('earthquake', result);
  expect(Buffer.byteLength(JSON.stringify(normalized))).toBeLessThan(1048576);
  expect(normalized.payload.parsed.timeSeries).toHaveLength(24000);
  expect(normalized.payload.parsed.timeSeries).toEqual(result.data.parsed.timeSeries.map(({ time, absAcceleration }) => ({ time, absAcceleration })));
  expect(normalized.payload).toMatchObject({ pga: 4.2, pgv: 0.6, parsed: { metadata: result.data.parsed.metadata } });
  for (const key of ['raw', 'lines', 'time_series', 'values', 'labels']) expect(normalized.payload).not.toHaveProperty(key);
  expect(normalized.payload.parsed).not.toHaveProperty('raw');
  expect(result.data.raw).toHaveLength(984329);
  expect(result.data.parsed.timeSeries[0]).toHaveProperty('u');
});

test('normalization retains actual acceleration fallback without turning invalid samples into zero', () => {
  const result = { success: true, timestamp: now, data: { observedAt: now, pga: 2, parsed: {
    timeSeries: [{ time: 0, acceleration: -2 }, { time: 1, acceleration: null }]
  } } };
  const normalized = normalizeWarningObservation('earthquake', result);
  expect(normalized.payload.parsed.timeSeries).toEqual([{ time: 0, absAcceleration: 2 }, { time: 1, absAcceleration: null }]);
});

test('chart eligibility validates real waveform/catalog series independently of age', () => {
  expect(typeof evaluator.canDisplayWarningChart).toBe('function');
  for (const [kind, raw] of [['earthquake', earthquakeArchive()], ['microseismic', microseismicArchive()]]) {
    const normalized = normalizeWarningObservation(kind, raw);
    expect(evaluator.canDisplayWarningChart(kind, normalized)).toBe(true);
    for (const change of [{ dataStatus: 'error' }, { dataStatus: 'invalid' }, { observedAt: null }]) {
      expect(evaluator.canDisplayWarningChart(kind, { ...normalized, ...change })).toBe(false);
    }
  }
  const micro = normalizeWarningObservation('microseismic', microseismicArchive());
  expect(evaluator.canDisplayWarningChart('microseismic', { ...micro, payload: { ...micro.payload, catalog: { ...micro.payload.catalog, headers: [] } } })).toBe(false);
  expect(evaluator.canDisplayWarningChart('microseismic', { ...micro, payload: { ...micro.payload, time_series: [{ time: 'bad', value: 1 }] } })).toBe(false);
  for (const field of ['catalog', 'time_series']) {
    for (const timestamp of ['2027-01-01-00-00-00', '2026-12-03T04:00:01', '2026-12-03 04:00:01']) {
      const future = structuredClone(micro);
      if (field === 'catalog') future.payload.catalog.records[0]['DateTime(UTC+0)'] = timestamp;
      else future.payload.time_series[0].time = future.payload.time_series[0].timestamp = timestamp;
      expect(evaluator.canDisplayWarningChart('microseismic', future)).toBe(false);
    }
  }
  expect(evaluator.canDisplayWarningChart('rainfall', micro)).toBe(false);
  for (const timeSeries of [[], [{ time: 0, absAcceleration: null }], [{ time: '0', absAcceleration: 1 }],
    [{ time: 0, absAcceleration: Infinity }], [{ time: 0, absAcceleration: -1 }], [{ time: 1, absAcceleration: 1 }, { time: 0, absAcceleration: 1 }]]) {
    expect(evaluator.canDisplayWarningChart('earthquake', { ...observation, payload: { pga: 1, parsed: { timeSeries } } })).toBe(false);
  }
});

test.each([
  [{ time: 1, absAcceleration: 0 }, { time: 0, absAcceleration: 0 }],
  [{ time: -1, absAcceleration: 0 }], [{ time: 0, absAcceleration: -1 }],
  [{ time: 0, absAcceleration: null }], [null], [], null
])('present invalid waveform %j cannot clear a high alert despite PGA zero', timeSeries => {
  const current = { ...observation, payload: { pga: 0, parsed: { timeSeries } } };
  expect(assessWarningObservation({ kind: 'earthquake', source, observation: current, now }).dataStatus).toBe('invalid');
  expect(run({ observation: current, previous: { level: 'high' } })).toMatchObject({ level: 'high', dataStatus: 'invalid', candidateLevel: null });
});

test('valid fresh zero waveform and absent-waveform PGA-only trial still evaluate normally', () => {
  const current = { ...observation, payload: { pga: 0, parsed: { timeSeries: [{ time: 0, absAcceleration: 0 }, { time: 1, absAcceleration: 0 }] } } };
  expect(assessWarningObservation({ kind: 'earthquake', source, observation: current, now }).dataStatus).toBe('ok');
  expect(run({ observation: current, previous: { level: 'high' } }).level).toBe('normal');
  expect(run({ observation, previous: { level: 'high' } }).level).toBe('normal');
});
