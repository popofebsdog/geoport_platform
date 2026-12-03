import { jest, test, expect, beforeEach, afterEach } from '@jest/globals';
import { createWarningMonitoringService } from '../src/services/warningMonitoringService.js';
import { earthquakeArchive, microseismicArchive } from './fixtures/warning-waveform.js';

const time = new Date('2026-12-03T04:00:00Z');
const source = { enabled: true, endpoint: 'http://140.113.16.140', pollSeconds: 30, staleSeconds: 600, credentialEnv: '' };
const rule = { enabled: true, metric: 'pga', yellow: 5, red: 10, triggerSeconds: 0, recoverySeconds: 0 };
let clock, config, settings, states, runs, service, client, locked, db, State, Run, Settings, Region;

beforeEach(() => {
  clock = new Date(time);
  config = { rules: { earthquake: rule }, sources: { earthquake: source } };
  settings = { regionId: 'region', revision: 2, publishedVersion: 1, draft: config, published: config };
  states = new Map(); runs = []; locked = false;
  let queue = Promise.resolve();
  db = { transaction: fn => {
    const next = queue.then(async () => { locked = true; try { return await fn({ LOCK: { UPDATE: 'UPDATE' } }); } finally { locked = false; } });
    queue = next.catch(() => {}); return next;
  } };
  const wrap = data => ({ ...data, async update(values) { Object.assign(this, values); return this; } });
  State = {
    findOrCreate: jest.fn(async ({ where, defaults }) => {
      const key = `${where.regionId}:${where.kind}`;
      if (!states.has(key)) states.set(key, wrap({ ...defaults, ...where }));
      return [states.get(key), false];
    }),
    findOne: jest.fn(async ({ where }) => states.get(`${where.regionId}:${where.kind}`) ?? null),
    findAll: jest.fn(async () => [...states.values()])
  };
  Run = { create: jest.fn(async data => { runs.push(data); return data; }), findAll: jest.fn(async () => runs.slice(-200).reverse()) };
  Settings = { findByPk: jest.fn(async () => settings), findAll: jest.fn(async () => settings ? [settings] : []) };
  Region = { findOne: jest.fn(async () => ({ region_id: 'region' })) };
  client = { collect: jest.fn(async () => {
    expect(locked).toBe(false);
    return { success: true, timestamp: clock.toISOString(), data: { observedAt: clock.toISOString(), pga: 0, dataStatus: 'ok' } };
  }) };
  service = createWarningMonitoringService({ sequelize: db, State, Run, WarningSettings: Settings, sourceClient: client,
    WarningRegion: Region,
    validateWarningConfig: value => structuredClone(value), defaultWarningConfig: () => ({ rules: {}, sources: {} }), now: () => new Date(clock) });
});
afterEach(() => jest.useRealTimers());

test('GET monitoring never fetches or writes, unpublished values are not normal', async () => {
  settings = null;
  const result = await service.getMonitoring('region');
  expect(result).toMatchObject({ settingsVersion: 0, sources: { earthquake: { data: null, dataStatus: 'unpublished', evaluation: { level: 'unknown' } } } });
  expect(client.collect).not.toHaveBeenCalled(); expect(State.findOrCreate).not.toHaveBeenCalled(); expect(runs).toHaveLength(0);
});
test('collection persists observation time, acquisition time, version, evaluation and immutable run', async () => {
  await service.collectRegion('region', 'earthquake');
  const result = await service.getMonitoring('region');
  expect(result).toMatchObject({ settingsVersion: 1, sources: { earthquake: { data: { pga: 0 }, lastSuccessAt: time,
    lastAttemptAt: time, dataStatus: 'ok', evaluation: { level: 'normal' } } } });
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ regionId: 'region', kind: 'earthquake', settingsVersion: 1, observedAt: time, fetchedAt: time, evaluation: { level: 'normal' } });
});
test('two workers share leases and never hold row locks across network calls', async () => {
  let finish;
  client.collect.mockImplementation(() => { expect(locked).toBe(false); return new Promise(resolve => { finish = resolve; }); });
  const first = service.collectRegion('region', 'earthquake');
  await new Promise(resolve => setImmediate(resolve));
  await service.collectRegion('region', 'earthquake');
  expect(client.collect).toHaveBeenCalledTimes(1);
  finish({ success: true, timestamp: time.toISOString(), data: { pga: 0, observedAt: time.toISOString() } });
  await first;
  expect(runs).toHaveLength(1);
});
test('failed attempt retains last valid payload and high evaluation with degraded health', async () => {
  client.collect.mockResolvedValueOnce({ success: true, timestamp: time.toISOString(), data: { pga: 11, observedAt: time.toISOString() } });
  await service.collectRegion('region', 'earthquake');
  clock = new Date(time.getTime() + 31000);
  client.collect.mockRejectedValue(new Error('secret=do-not-expose'));
  await service.collectRegion('region', 'earthquake');
  const result = await service.getMonitoring('region');
  expect(result.sources.earthquake).toMatchObject({ data: { pga: 11 }, lastSuccessAt: time, lastAttemptAt: clock, dataStatus: 'error', evaluation: { level: 'high' } });
  expect(JSON.stringify(result)).not.toContain('do-not-expose');
  expect(JSON.stringify(runs)).not.toContain('do-not-expose');
  expect(runs).toHaveLength(2);
});
test('read-time stale check removes normal without updating stored history', async () => {
  await service.collectRegion('region', 'earthquake');
  clock = new Date(time.getTime() + 601000);
  expect((await service.getMonitoring('region')).sources.earthquake).toMatchObject({ data: { pga: 0 }, dataStatus: 'stale', evaluation: { level: 'unknown' } });
  expect(runs).toHaveLength(1);
});
test('changed publication cannot accept a late green result', async () => {
  client.collect.mockImplementation(async () => {
    settings = { ...settings, publishedVersion: 2 };
    return { success: true, timestamp: time.toISOString(), data: { pga: 0, observedAt: time.toISOString() } };
  });
  await service.collectRegion('region', 'earthquake');
  expect((await service.getMonitoring('region')).sources.earthquake.evaluation.level).toBe('unknown');
  expect(runs[0].status).toBe('superseded');
});
test('lease expiry and token takeover discard obsolete completion', async () => {
  client.collect.mockImplementation(async () => {
    states.get('region:earthquake').leaseToken = 'other-owner';
    return { success: true, timestamp: time.toISOString(), data: { pga: 0, observedAt: time.toISOString() } };
  });
  await service.collectRegion('region', 'earthquake');
  expect(runs).toHaveLength(0);
});
test('disabled and unpublished configurations never poll', async () => {
  settings.published = null;
  await service.collectRegion('region');
  settings.published = { ...config, sources: { earthquake: { ...source, enabled: false } } };
  await service.collectRegion('region');
  expect(client.collect).not.toHaveBeenCalled();
});

test('source-only publication collects and retains history while disabled rules remain unknown', async () => {
  settings.published = { ...config, rules: { earthquake: { ...rule, enabled: false, yellow: null, red: null } } };
  settings.draft = settings.published;
  await service.collectRegion('region', 'earthquake');
  expect(client.collect).toHaveBeenCalledTimes(1);
  expect((await service.getMonitoring('region')).sources.earthquake).toMatchObject({ data: { pga: 0 }, dataStatus: 'ok',
    evaluation: { level: 'unknown', dataStatus: 'disabled' } });
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ status: 'ok', payload: { payload: { pga: 0 } }, evaluation: { level: 'unknown' } });
  expect(await service.testSource('region', 'earthquake', source)).toMatchObject({ success: true, dataStatus: 'ok' });
  const preview = await service.trialRules('region', { config });
  expect(preview.results[0].evaluation.level).toBe('normal');
  clock = new Date(time.getTime() + 601000);
  expect((await service.getMonitoring('region')).sources.earthquake).toMatchObject({ data: { pga: 0 }, dataStatus: 'stale', evaluation: { level: 'unknown' } });
});

test('incomplete rule window does not discard structurally valid fresh rainfall graphs', async () => {
  config.rules.rainfall = { ...rule, metric: 'accumulated', windowHours: 24 };
  config.sources.rainfall = source;
  client.collect.mockResolvedValue({ success: true, timestamp: time.toISOString(), data: {
    observedAt: time.toISOString(), hourly: 0, timeSeries: [{ observedAt: time.toISOString(), hourly: 0, accumulated: 10 }]
  } });
  await service.collectRegion('region', 'rainfall');
  expect((await service.getMonitoring('region')).sources.rainfall).toMatchObject({ data: { hourly: 0 }, dataStatus: 'ok',
    evaluation: { level: 'unknown', dataStatus: 'invalid' } });
  expect(runs[0].status).toBe('ok');
});

test('invalid rule thresholds cannot stop an independently validated source', async () => {
  settings.published.rules.earthquake = { ...rule, red: null };
  const independent = createWarningMonitoringService({ sequelize: db, State, Run, WarningRegion: Region, WarningSettings: Settings,
    sourceClient: client, now: () => new Date(clock), defaultWarningConfig: () => ({ rules: { earthquake: { ...rule, enabled: false } }, sources: {} }),
    validateWarningConfig: candidate => {
      if (candidate.rules.earthquake.enabled && candidate.rules.earthquake.red === null) throw new Error('Invalid rule');
      return structuredClone(candidate);
    } });
  await independent.collectRegion('region', 'earthquake');
  expect((await independent.getMonitoring('region')).sources.earthquake).toMatchObject({ data: { pga: 0 }, dataStatus: 'ok', evaluation: { level: 'unknown', dataStatus: 'invalid' } });
});
test('connection tests are nonpersistent and do not create actual alerts', async () => {
  expect(await service.testSource('region', 'earthquake', source)).toMatchObject({ success: true, dataStatus: 'ok', message: '來源已回傳有效觀測資料' });
  expect(states.size).toBe(0); expect(runs).toHaveLength(0);
});
test('historical trial is bounded, sequential and nonpersistent', async () => {
  const samples = [{ kind: 'earthquake', observedAt: time.toISOString(), payload: { pga: 11 } }];
  expect(await service.trialRules('region', { config, samples })).toMatchObject({ results: [{ kind: 'earthquake', evaluation: { level: 'high' } }] });
  await expect(service.trialRules('region', { config, samples: Array(201).fill(samples[0]) })).rejects.toThrow();
  await expect(service.trialRules('region', { config, samples: [{ ...samples[0], payload: { value: 'x'.repeat(1048577) } }] })).rejects.toThrow();
  await expect(service.trialRules('region', { revision: 1, config, samples })).rejects.toMatchObject({ status: 409 });
  expect(client.collect).not.toHaveBeenCalled(); expect(runs).toHaveLength(0); expect(states.size).toBe(0);
});
test('start is idempotent, ticks independently of browser and stop awaits active work', async () => {
  jest.useFakeTimers();
  service.start({ intervalMs: 1000 }); service.start({ intervalMs: 1000 });
  await jest.advanceTimersByTimeAsync(2000);
  await service.stop();
  expect(client.collect).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(2000);
  expect(client.collect).toHaveBeenCalledTimes(1);
});

test('soft-deleted regions cannot acquire data even when published settings remain', async () => {
  Region.findOne.mockResolvedValue(null);
  await service.collectRegion('region');
  expect(client.collect).not.toHaveBeenCalled();
});

test('concurrent source probes reserve their bound before asynchronous settings reads', async () => {
  const releases = [];
  client.collect.mockImplementation(() => new Promise(resolve => { releases.push(resolve); }));
  const attempts = [service.testSource('region', 'earthquake', source), service.testSource('region', 'earthquake', source)];
  const third = service.testSource('region', 'earthquake', source);
  const outcome = third.then(() => 'accepted', e => e.status);
  await new Promise(resolve => setImmediate(resolve));
  releases.forEach(release => release({ success: false }));
  await Promise.all(attempts);
  expect(await outcome).toBe(429);
});

test('older observations cannot overwrite the last valid reading or recover a high alert', async () => {
  client.collect.mockResolvedValueOnce({ success: true, timestamp: time.toISOString(), data: { observedAt: time.toISOString(), pga: 11 } });
  await service.collectRegion('region', 'earthquake');
  clock = new Date(time.getTime() + 31000);
  client.collect.mockResolvedValueOnce({ success: true, timestamp: clock.toISOString(), data: { observedAt: new Date(time - 1000).toISOString(), pga: 0 } });
  await service.collectRegion('region', 'earthquake');
  expect((await service.getMonitoring('region')).sources.earthquake).toMatchObject({ data: { pga: 11 }, dataStatus: 'invalid', evaluation: { level: 'high' } });
});

test('historical trial handles failed runs without observations as degraded evidence', async () => {
  await service.collectRegion('region', 'earthquake');
  clock = new Date(time.getTime() + 31000);
  client.collect.mockRejectedValue(new Error('unavailable'));
  await service.collectRegion('region', 'earthquake');
  const trial = await service.trialRules('region', {});
  expect(trial.results).toHaveLength(2);
  expect(trial.results[1].evaluation).toMatchObject({ level: 'unknown', dataStatus: 'error' });
  expect(runs).toHaveLength(2);
});

test.each(['earthquake', 'microseismic'])('first stale %s collection retains safe historical charts without declaring normal', async kind => {
  config.sources[kind] = source;
  config.rules[kind] = kind === 'earthquake' ? rule : { enabled: true, warningTypes: ['TYPE A'], alertTypes: ['TYPE B'], triggerSeconds: 0, recoverySeconds: 0 };
  const raw = kind === 'earthquake' ? earthquakeArchive() : microseismicArchive();
  client.collect.mockResolvedValue(raw);
  await service.collectRegion('region', kind);
  const result = (await service.getMonitoring('region')).sources[kind];
  expect(result).toMatchObject({ dataStatus: 'stale', chartStatus: 'historical', lastSuccessAt: time, evaluation: { level: 'unknown', dataStatus: 'stale' } });
  expect(result.data).not.toBeNull();
  expect(runs[0]).toMatchObject({ status: 'stale', evaluation: { level: 'unknown' } });
  if (kind === 'earthquake') expect(result.data.parsed.timeSeries).toHaveLength(24000);
});

test('fresh waveform becomes historical at read time and stale collection cannot clear a high alert', async () => {
  const raw = earthquakeArchive();
  raw.data.observedAt = time.toISOString();
  raw.data.pga = 11;
  raw.dataStatus = raw.data.dataStatus = 'ok';
  client.collect.mockResolvedValue(raw);
  await service.collectRegion('region', 'earthquake');
  expect((await service.getMonitoring('region')).sources.earthquake).toMatchObject({ chartStatus: 'ok', evaluation: { level: 'high' } });
  clock = new Date(time.getTime() + 601000);
  expect((await service.getMonitoring('region')).sources.earthquake).toMatchObject({ chartStatus: 'historical', dataStatus: 'stale', evaluation: { level: 'high' } });
  await service.collectRegion('region', 'earthquake');
  expect((await service.getMonitoring('region')).sources.earthquake).toMatchObject({ chartStatus: 'historical', dataStatus: 'stale', evaluation: { level: 'high' } });
});

test('disabled draft source can probe a full historical waveform without activating or persisting it', async () => {
  const disabled = { ...source, enabled: false };
  settings.draft = { ...config, sources: { earthquake: disabled } };
  client.collect.mockResolvedValue(earthquakeArchive());
  expect(await service.testSource('region', 'earthquake', disabled)).toMatchObject({ success: true, dataStatus: 'stale', message: expect.stringContaining('歷史') });
  expect(settings.draft.sources.earthquake.enabled).toBe(false);
  expect(disabled.enabled).toBe(false);
  expect(states.size).toBe(0);
  expect(runs).toHaveLength(0);
});

test('historical probe keeps the 1 MiB bound and rejects invalid catalogs without writing', async () => {
  const oversized = earthquakeArchive();
  oversized.data.parsed.metadata.extra = 'x'.repeat(1048576);
  client.collect.mockResolvedValue(oversized);
  expect(await service.testSource('region', 'earthquake', source)).toMatchObject({ success: false, dataStatus: 'error' });
  config.sources.microseismic = source;
  const invalid = microseismicArchive(); invalid.data.catalog.headers = [];
  client.collect.mockResolvedValue(invalid);
  expect(await service.testSource('region', 'microseismic', source)).toMatchObject({ success: false, dataStatus: 'invalid' });
  expect(states.size).toBe(0); expect(runs).toHaveLength(0);
});

test.each(['catalog', 'time_series'])('future microseismic %s event cannot be stored or displayed behind a stale heartbeat', async field => {
  config.sources.microseismic = source;
  config.rules.microseismic = { enabled: true, warningTypes: [], alertTypes: ['TYPE B'], triggerSeconds: 0, recoverySeconds: 0 };
  const invalid = microseismicArchive();
  if (field === 'catalog') invalid.data.catalog.records[0]['DateTime(UTC+0)'] = '2027-01-01-00-00-00';
  else invalid.data.time_series[0].time = invalid.data.time_series[0].timestamp = '2027-01-01-00-00-00';
  client.collect.mockResolvedValue(invalid);
  await service.collectRegion('region', 'microseismic');
  expect((await service.getMonitoring('region')).sources.microseismic).toMatchObject({ data: null, chartStatus: null, evaluation: { level: 'unknown' } });
  expect(await service.testSource('region', 'microseismic', source)).toMatchObject({ success: false });
});

test.each(['future', 'invalid-series', 'failed', 'superseded', 'backward'])('unsafe %s waveforms never receive chart display status', async scenario => {
  const raw = earthquakeArchive();
  if (scenario === 'future') raw.data.observedAt = '2027-01-01T00:00:00Z';
  if (scenario === 'invalid-series') raw.data.parsed.timeSeries[0].absAcceleration = null;
  if (scenario === 'failed') raw.success = false;
  client.collect.mockImplementation(async () => {
    if (scenario === 'superseded') settings.publishedVersion = 2;
    return raw;
  });
  if (scenario === 'backward') {
    const fresh = earthquakeArchive(); fresh.data.observedAt = time.toISOString();
    client.collect.mockResolvedValueOnce(fresh);
    await service.collectRegion('region', 'earthquake');
    clock = new Date(time.getTime() + 31000);
  }
  await service.collectRegion('region', 'earthquake');
  expect((await service.getMonitoring('region')).sources.earthquake.chartStatus).toBeNull();
  if (scenario !== 'backward') expect((await service.getMonitoring('region')).sources.earthquake.data).toBeNull();
});

test('fresh invalid zero waveform retains last valid high payload and source health becomes invalid', async () => {
  const fresh = earthquakeArchive(); fresh.data.observedAt = time.toISOString(); fresh.data.pga = 11;
  client.collect.mockResolvedValueOnce(fresh);
  await service.collectRegion('region', 'earthquake');
  clock = new Date(time.getTime() + 31000);
  client.collect.mockResolvedValueOnce({ success: true, timestamp: clock.toISOString(), data: {
    observedAt: clock.toISOString(), pga: 0, parsed: { timeSeries: [{ time: 1, absAcceleration: 0 }, { time: 0, absAcceleration: 0 }] }
  } });
  await service.collectRegion('region', 'earthquake');
  expect((await service.getMonitoring('region')).sources.earthquake).toMatchObject({ dataStatus: 'invalid', chartStatus: null,
    lastSuccessAt: time, data: { pga: 11 }, evaluation: { level: 'high', dataStatus: 'invalid' } });
  expect(runs.at(-1)).toMatchObject({ status: 'invalid', evaluation: { level: 'high' } });
});
