import { randomUUID } from 'node:crypto';
import { Op } from 'sequelize';
import { createWarningSourceClient, validateWarningSource, WARNING_KINDS } from './warningSourceClient.js';
import { assessWarningObservation, canDisplayWarningChart, evaluateWarningRule, normalizeWarningObservation } from './warningRuleEvaluator.js';

const MAX_SAMPLES = 200;
const MAX_BYTES = 1048576;
const LEASE_MS = 35000;
const error = (message, status = 400) => Object.assign(new Error(message), { status, statusCode: status });
const asDate = value => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
};
const checkKind = kind => { if (!WARNING_KINDS.includes(kind)) throw error('Invalid warning source kind'); };
function boundedJson(value) {
  let json;
  try { json = JSON.stringify(value); } catch { throw error('Invalid preview data'); }
  if (!json || Buffer.byteLength(json) > MAX_BYTES) throw error('Warning preview exceeds 1 MiB');
  return JSON.parse(json);
}

export function createWarningMonitoringService(options = {}) {
  const sourceClient = options.sourceClient || createWarningSourceClient();
  const now = options.now || (() => new Date());
  let dependencies;
  let timer;
  let activeTick;
  let cursor;
  let stopping = false;
  let activeTests = 0;

  async function deps() {
    if (!dependencies) dependencies = (async () => {
      const models = options.State && options.Run ? {} : await import('../models/WarningMonitoring.js');
      const settingsModel = options.WarningSettings ? {} : await import('../models/WarningSettings.js');
      const regionModel = options.WarningRegion ? {} : await import('../models/WarningRegionLayer.js');
      const database = options.sequelize ? {} : await import('../config/database.js');
      const settingsService = options.validateWarningConfig && options.defaultWarningConfig ? {} : await import('./warningSettingsService.js');
      return { State: options.State || models.WarningMonitoringState, Run: options.Run || models.WarningMonitoringRun,
        WarningSettings: options.WarningSettings || settingsModel.WarningSettings, WarningRegion: options.WarningRegion || regionModel.WarningRegion,
        sequelize: options.sequelize || database.sequelize,
        validate: options.validateWarningConfig || settingsService.validateWarningConfig,
        defaults: options.defaultWarningConfig || settingsService.defaultWarningConfig };
    })();
    return dependencies;
  }

  async function activeRegion(regionId, transaction) {
    const { WarningRegion } = await deps();
    return WarningRegion.findOne({ where: { region_id: regionId, deleted_at: null }, attributes: ['region_id'],
      ...(transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {}) });
  }

  function publishedConfig(settings, validate, defaults) {
    if (!settings?.published || !settings.publishedVersion) return null;
    try { return validate(settings.published); } catch {
      // A malformed rule must not prevent independently valid source acquisition.
      try {
        const sourceOnly = defaults();
        sourceOnly.sources = settings.published.sources;
        return { ...settings.published, sources: validate(sourceOnly).sources };
      } catch { return null; }
    }
  }

  function evaluationFor(kind, config, state, version, at) {
    let observation = state?.payload ?? null;
    if (observation && (state.settingsVersion !== version || observation.settingsVersion !== version)) {
      observation = { ...observation, dataStatus: 'config_changed' };
    } else if (state?.dataStatus && state.dataStatus !== 'ok') {
      observation = { ...(observation || {}), dataStatus: state.dataStatus };
    }
    const context = { kind, source: config?.sources?.[kind], observation, now: at, published: Boolean(config) };
    return { evaluation: evaluateWarningRule({ ...context, rule: config?.rules?.[kind], previous: state?.evaluation }),
      health: assessWarningObservation(context) };
  }

  async function getMonitoring(regionId) {
    if (!await activeRegion(regionId)) throw error('Warning region not found', 404);
    const { State, WarningSettings, validate, defaults } = await deps();
    const settings = await WarningSettings.findByPk(regionId);
    const rows = await State.findAll({ where: { regionId } });
    const config = publishedConfig(settings, validate, defaults);
    const settingsVersion = settings?.publishedVersion || 0;
    const sources = {};
    for (const kind of WARNING_KINDS) {
      const state = rows.find(row => row.kind === kind);
      const { evaluation, health } = evaluationFor(kind, config, state, settingsVersion, now());
      sources[kind] = { data: state?.payload?.payload ?? null, lastSuccessAt: state?.lastSuccessAt ?? null,
        lastAttemptAt: state?.lastAttemptAt ?? null, observedAt: state?.lastObservedAt ?? null,
        dataStatus: health.dataStatus, chartStatus: ['ok', 'stale'].includes(health.dataStatus) && canDisplayWarningChart(kind, state?.payload)
          ? health.dataStatus === 'stale' ? 'historical' : 'ok' : null, evaluation };
    }
    return { settingsVersion, sources };
  }

  async function claim(regionId, kind) {
    const { State, WarningSettings, sequelize, validate, defaults } = await deps();
    return sequelize.transaction(async transaction => {
      if (!await activeRegion(regionId, transaction)) return null;
      const settings = await WarningSettings.findByPk(regionId, { transaction, lock: transaction.LOCK.UPDATE });
      const config = publishedConfig(settings, validate, defaults);
      const source = config?.sources?.[kind];
      if (!source?.enabled) return null;
      if (!Number.isInteger(source.pollSeconds) || source.pollSeconds < 30 || source.pollSeconds > 86400) return null;
      await State.findOrCreate({ where: { regionId, kind }, defaults: { settingsVersion: 0, dataStatus: 'missing' }, transaction });
      const state = await State.findOne({ where: { regionId, kind }, transaction, lock: transaction.LOCK.UPDATE });
      const attemptedAt = now();
      if (asDate(state.leaseUntil) > attemptedAt || (state.settingsVersion === settings.publishedVersion && asDate(state.nextPollAt) > attemptedAt)) return null;
      const token = randomUUID();
      await state.update({ leaseToken: token, leaseUntil: new Date(attemptedAt.getTime() + LEASE_MS), lastAttemptAt: attemptedAt }, { transaction });
      return { token, config, source, settingsVersion: settings.publishedVersion, attemptedAt };
    });
  }

  async function collectOne(regionId, kind) {
    const acquired = await claim(regionId, kind);
    if (!acquired) return { kind, collected: false };
    let observation;
    try {
      observation = normalizeWarningObservation(kind, await sourceClient.collect(kind, acquired.source, { rule: acquired.config.rules?.[kind] }));
      observation = boundedJson(observation);
    } catch {
      observation = { payload: null, observedAt: null, fetchedAt: now().toISOString(), dataStatus: 'error' };
    }
    observation.settingsVersion = acquired.settingsVersion;
    const { State, Run, WarningSettings, sequelize } = await deps();
    return sequelize.transaction(async transaction => {
      const regionExists = await activeRegion(regionId, transaction);
      const settings = await WarningSettings.findByPk(regionId, { transaction, lock: transaction.LOCK.UPDATE });
      const state = await State.findOne({ where: { regionId, kind }, transaction, lock: transaction.LOCK.UPDATE });
      const finishedAt = now();
      if (!state || state.leaseToken !== acquired.token || asDate(state.leaseUntil) <= finishedAt) return { kind, collected: false };
      const superseded = !regionExists || !settings?.published || settings.publishedVersion !== acquired.settingsVersion;
      if (state.settingsVersion === acquired.settingsVersion && asDate(observation.observedAt) && asDate(state.lastObservedAt) &&
        asDate(observation.observedAt) < asDate(state.lastObservedAt)) observation.dataStatus = 'invalid';
      const previous = state.settingsVersion === acquired.settingsVersion ? state.evaluation
        : state.evaluation ? { ...state.evaluation, dataStatus: 'config_changed', candidateSince: null, candidateLevel: null } : null;
      const context = { kind, source: acquired.source, observation: superseded ? { ...observation, dataStatus: 'config_changed' } : observation,
        now: finishedAt, published: true };
      const health = assessWarningObservation(context);
      const evaluation = evaluateWarningRule({ ...context, rule: acquired.config.rules?.[kind], previous });
      const retainable = health.dataStatus === 'ok' || (health.dataStatus === 'stale' && canDisplayWarningChart(kind, observation));
      await Run.create({ regionId, kind, settingsVersion: acquired.settingsVersion,
        status: superseded ? 'superseded' : health.dataStatus, payload: observation, evaluation,
        observedAt: asDate(observation.observedAt), fetchedAt: asDate(observation.fetchedAt) || finishedAt,
        attemptedAt: acquired.attemptedAt }, { transaction });
      const values = { leaseToken: null, leaseUntil: null,
        nextPollAt: superseded ? finishedAt : new Date(finishedAt.getTime() + acquired.source.pollSeconds * 1000),
        dataStatus: superseded ? 'config_changed' : health.dataStatus, evaluation };
      if (!superseded) values.settingsVersion = acquired.settingsVersion;
      if (retainable && !superseded) Object.assign(values, { payload: observation, lastSuccessAt: finishedAt, lastObservedAt: asDate(observation.observedAt) });
      await state.update(values, { transaction });
      return { kind, collected: true, dataStatus: values.dataStatus };
    });
  }

  async function collectRegion(regionId, kind) {
    if (kind) checkKind(kind);
    const results = [];
    for (const selected of kind ? [kind] : WARNING_KINDS) results.push(await collectOne(regionId, selected));
    return { results };
  }

  async function executeSourceTest(regionId, kind, override) {
    checkKind(kind);
    if (!await activeRegion(regionId)) throw error('Warning region not found', 404);
    const { WarningSettings, validate, defaults } = await deps();
    const settings = await WarningSettings.findByPk(regionId);
    const config = boundedJson(settings?.draft || settings?.published || defaults());
    config.sources ||= {};
    if (override !== undefined) config.sources[kind] = boundedJson(override);
    const checked = validate(config);
    const source = validateWarningSource(checked.sources[kind]);
    try {
      const observation = boundedJson(normalizeWarningObservation(kind, await sourceClient.collect(kind, source)));
      const health = assessWarningObservation({ kind, source: { ...source, enabled: true }, observation, now: now(), published: true });
      const historical = health.dataStatus === 'stale' && canDisplayWarningChart(kind, observation);
      return { success: health.dataStatus === 'ok' || historical, dataStatus: health.dataStatus,
        observedAt: observation.observedAt, fetchedAt: observation.fetchedAt,
        // A connection probe is not an alert publication.
        message: historical ? '來源已回傳有效歷史觀測資料，可顯示圖表但不代表即時警戒'
          : health.dataStatus === 'ok' ? '來源已回傳有效觀測資料' : '來源觀測資料尚未符合有效條件' };
    } catch {
      return { success: false, dataStatus: 'error', message: '資料來源連線失敗，請確認來源設定' };
    }
  }

  async function testSource(regionId, kind, override) {
    if (activeTests >= 2) throw error('Warning source tests are busy', 429);
    activeTests++;
    try { return await executeSourceTest(regionId, kind, override); }
    finally { activeTests--; }
  }

  async function trialRules(regionId, { revision, config: suppliedConfig, samples: suppliedSamples } = {}) {
    if (!await activeRegion(regionId)) throw error('Warning region not found', 404);
    const { WarningSettings, Run, validate, defaults } = await deps();
    const settings = await WarningSettings.findByPk(regionId);
    if (revision !== undefined && revision !== (settings?.revision || 0)) throw error('Warning settings revision conflict', 409);
    const config = validate(boundedJson(suppliedConfig || settings?.draft || settings?.published || defaults()));
    let samples;
    if (suppliedSamples === undefined) {
      const history = await Run.findAll({ where: { regionId }, order: [['createdAt', 'DESC']], limit: MAX_SAMPLES });
      samples = history.slice().reverse().map(row => ({ kind: row.kind, ...row.payload, fetchedAt: row.fetchedAt?.toISOString?.() || row.payload?.fetchedAt }));
    } else {
      if (!Array.isArray(suppliedSamples) || suppliedSamples.length > MAX_SAMPLES) throw error('Warning trial accepts at most 200 samples');
      samples = boundedJson(suppliedSamples);
    }
    const previous = {};
    const results = [];
    samples.sort((a, b) => new Date(a?.fetchedAt || a?.observedAt) - new Date(b?.fetchedAt || b?.observedAt));
    for (const sample of samples) {
      if (!sample || typeof sample !== 'object') throw error('Invalid warning sample');
      checkKind(sample.kind);
      if ((suppliedSamples !== undefined && !asDate(sample.observedAt)) || (sample.fetchedAt && !asDate(sample.fetchedAt))) throw error('Invalid warning sample timestamp');
      const observation = { ...sample, dataStatus: sample.dataStatus || 'ok' };
      const evaluation = evaluateWarningRule({ kind: sample.kind, rule: config.rules[sample.kind], source: config.sources[sample.kind],
        observation, previous: previous[sample.kind], now: sample.fetchedAt || sample.observedAt, published: true });
      previous[sample.kind] = evaluation;
      results.push({ kind: sample.kind, observedAt: sample.observedAt, evaluation });
    }
    return { settingsVersion: settings?.publishedVersion || 0, preview: true, results };
  }

  async function runTick() {
    const { WarningSettings } = await deps();
    const rows = await WarningSettings.findAll({ where: { publishedVersion: { [Op.gt]: 0 }, ...(cursor ? { regionId: { [Op.gt]: cursor } } : {}) },
      order: [['regionId', 'ASC']], limit: 20 });
    cursor = rows.length === 20 ? rows.at(-1).regionId : undefined;
    for (const row of rows) {
      if (stopping) break;
      try { await collectRegion(row.regionId); } catch { /* A failed region must not stop collection for other regions. */ }
    }
  }
  function tick() {
    if (!activeTick) activeTick = runTick().finally(() => { activeTick = undefined; });
    return activeTick;
  }
  function start({ intervalMs = 1000 } = {}) {
    if (timer) return;
    if (!Number.isInteger(intervalMs) || intervalMs < 100 || intervalMs > 60000) throw error('Invalid monitoring tick interval');
    stopping = false;
    const invoke = () => { tick().catch(() => {}); };
    timer = setInterval(invoke, intervalMs);
    timer.unref?.();
    invoke();
  }
  async function stop() {
    stopping = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    if (activeTick) await activeTick;
  }
  return { getMonitoring, testSource, trialRules, trial: trialRules, collectRegion, tick, start, stop };
}

const monitoring = createWarningMonitoringService();
export const getMonitoring = (...args) => monitoring.getMonitoring(...args);
export const testSource = (...args) => monitoring.testSource(...args);
export const trialRules = (...args) => monitoring.trialRules(...args);
export const trialSettings = trialRules;
export const startWarningMonitoring = (...args) => monitoring.start(...args);
export const stopWarningMonitoring = (...args) => monitoring.stop(...args);
export default monitoring;
