import { sequelize } from '../config/database.js';
import { WarningRegion } from '../models/WarningRegionLayer.js';
import { WarningSettings, WarningSettingsVersion } from '../models/WarningSettings.js';
import { isValidUUID } from '../utils/validators.js';

const KINDS = ['microseismic', 'rainfall', 'earthquake'];
const invalid = () => Object.assign(new Error('預警設定格式或數值不正確'), { status: 400 });
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const plain = value => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
};

function exactKeys(value, keys) {
  if (!plain(value) || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw invalid();
}

function number(value, min, max, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isSafeInteger(value))) throw invalid();
}

function text(value, max) {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw invalid();
}

function endpoint(value, legacy = false) {
  text(value, 2048);
  if (!value) return;
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || value !== value.trim() || (!legacy && url.pathname !== '/')) throw invalid();
}

export function defaultWarningConfig(legacyApiConfig = {}) {
  const sources = Object.fromEntries(KINDS.map(kind => {
    let copiedEndpoint = '';
    const candidate = legacyApiConfig?.[kind]?.endpoint;
    if (typeof candidate === 'string') {
      try { endpoint(candidate, true); copiedEndpoint = candidate; } catch { /* 舊憑證網址不可進入新草稿。 */ }
    }
    return [kind, {
      enabled: false, endpoint: copiedEndpoint, pollSeconds: 60, staleSeconds: 1200,
      credentialEnv: '', stationCode: '', stationName: '', latitude: null, longitude: null
    }];
  }));
  return {
    rules: {
      rainfall: { enabled: false, metric: 'accumulated', windowHours: 24, yellow: null, red: null, triggerSeconds: 0, recoverySeconds: 0 },
      earthquake: { enabled: false, metric: 'pga', yellow: null, red: null, triggerSeconds: 0, recoverySeconds: 0 },
      microseismic: { enabled: false, warningTypes: [], alertTypes: [], triggerSeconds: 0, recoverySeconds: 0 }
    },
    sources
  };
}

export function validateWarningConfig(config) {
  exactKeys(config, ['rules', 'sources']);
  exactKeys(config.rules, KINDS);
  exactKeys(config.sources, KINDS);
  for (const kind of KINDS) {
    const rule = config.rules[kind];
    const fields = kind === 'microseismic' ? ['warningTypes', 'alertTypes'] : ['metric', 'yellow', 'red', ...(kind === 'rainfall' ? ['windowHours'] : [])];
    exactKeys(rule, ['enabled', ...fields, 'triggerSeconds', 'recoverySeconds']);
    if (typeof rule.enabled !== 'boolean') throw invalid();
    number(rule.triggerSeconds, 0, 86400, true);
    number(rule.recoverySeconds, 0, 86400, true);
    if (kind === 'microseismic') {
      for (const field of fields) {
        if (!Array.isArray(rule[field]) || rule[field].length > 100) throw invalid();
        for (const value of rule[field]) { text(value, 100); if (!value.trim()) throw invalid(); }
      }
    } else {
      if (!(kind === 'rainfall' ? ['accumulated', 'hourly'] : ['pga']).includes(rule.metric)) throw invalid();
      if (kind === 'rainfall') number(rule.windowHours, 1, 168, true);
      for (const field of ['yellow', 'red']) {
        if (rule[field] !== null || rule.enabled) number(rule[field], 0, Number.MAX_VALUE);
      }
      if (rule.yellow !== null && rule.red !== null && rule.yellow >= rule.red) throw invalid();
    }
    const source = config.sources[kind];
    exactKeys(source, ['enabled', 'endpoint', 'pollSeconds', 'staleSeconds', 'credentialEnv', 'stationCode', 'stationName', 'latitude', 'longitude']);
    if (typeof source.enabled !== 'boolean') throw invalid();
    endpoint(source.endpoint);
    if (source.enabled && !source.endpoint) throw invalid();
    number(source.pollSeconds, 30, 86400, true);
    number(source.staleSeconds, source.pollSeconds, 604800, true);
    text(source.credentialEnv, 128);
    if (source.credentialEnv && !/^WARNING_SOURCE_TOKEN_[A-Z0-9_]{1,100}$/.test(source.credentialEnv)) throw invalid();
    text(source.stationCode, 100);
    text(source.stationName, 200);
    if (source.latitude !== null) number(source.latitude, -90, 90);
    if (source.longitude !== null) number(source.longitude, -180, 180);
  }
  return structuredClone(config);
}

async function requireRegion(regionId, transaction) {
  if (!isValidUUID(regionId)) fail(400, '區域識別碼格式不正確');
  // 明確選取舊欄位，避免擴充或修改既有 WarningRegion 模型。
  const region = await WarningRegion.findOne({
    where: { region_id: regionId, deleted_at: null },
    attributes: ['region_id', 'api_config', 'deleted_at'],
    ...(transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {})
  });
  if (!region) fail(404, '找不到此預警區域');
  return region;
}

function legacyConfig(region) {
  return typeof region.get === 'function' ? region.get('api_config') : region.api_config;
}

function settingsDto(row, region) {
  const legacy = legacyConfig(region);
  return {
    revision: row?.revision ?? 0,
    draft: row ? validateWarningConfig(row.draft) : defaultWarningConfig(legacy),
    published: row?.published ? validateWarningConfig(row.published) : null,
    publishedVersion: row?.publishedVersion ?? 0,
    legacyAvailable: KINDS.some(kind => Boolean(legacy?.[kind]?.endpoint))
  };
}

function versionDto(row, includeConfig = false) {
  return {
    version: row.version, createdAt: row.createdAt, actorId: row.actorId, reason: row.reason, action: row.action,
    ...(includeConfig ? { config: validateWarningConfig(row.config) } : {})
  };
}

function revisionNumber(revision) {
  number(revision, 0, Number.MAX_SAFE_INTEGER - 1, true);
}

function versionNumber(version) {
  number(version, 1, Number.MAX_SAFE_INTEGER - 1, true);
}

function writeReason(reason, required = false) {
  if (reason === undefined && !required) return '';
  text(reason, 1000);
  if (required && !reason.trim()) fail(400, '發布或回復必須填寫原因');
  return reason.trim();
}

export async function getSettings(regionId) {
  const region = await requireRegion(regionId);
  const row = await WarningSettings.findOne({ where: { regionId } });
  return settingsDto(row, region);
}

async function changeSettings(regionId, revision, actorId, change) {
  revisionNumber(revision);
  if (!isValidUUID(actorId)) fail(400, '操作帳號識別碼格式不正確');
  return sequelize.transaction(async transaction => {
    // 父列鎖可序列化首次建立，也可與舊區域刪除操作互斥。
    const region = await requireRegion(regionId, transaction);
    const row = await WarningSettings.findOne({ where: { regionId }, transaction, lock: transaction.LOCK.UPDATE });
    if ((row?.revision ?? 0) !== revision) fail(409, '設定已被其他人更新，請重新讀取');
    const updated = await change(row, transaction);
    return settingsDto(updated, region);
  });
}

export async function saveDraft(regionId, { revision, config, reason } = {}, actorId) {
  const draft = validateWarningConfig(config);
  writeReason(reason);
  return changeSettings(regionId, revision, actorId, async (row, transaction) => {
    if (!row) return WarningSettings.create({ regionId, revision: 1, draft, published: null, publishedVersion: 0 }, { transaction });
    return row.update({ draft, revision: row.revision + 1 }, { transaction });
  });
}

async function appendPublication(regionId, row, config, actorId, reason, action, transaction) {
  const snapshot = validateWarningConfig(config);
  const version = row.publishedVersion + 1;
  await WarningSettingsVersion.create({ regionId, version, config: structuredClone(snapshot), actorId, reason, action }, { transaction });
  return row.update({ published: snapshot, publishedVersion: version, revision: row.revision + 1 }, { transaction });
}

export async function publishSettings(regionId, { revision, reason } = {}, actorId) {
  const explanation = writeReason(reason, true);
  return changeSettings(regionId, revision, actorId, async (row, transaction) => {
    if (!row) fail(409, '請先儲存草稿再發布');
    return appendPublication(regionId, row, row.draft, actorId, explanation, 'publish', transaction);
  });
}

export async function listVersions(regionId) {
  await requireRegion(regionId);
  const versions = await WarningSettingsVersion.findAll({ where: { regionId }, order: [['version', 'DESC']] });
  return { versions: versions.map(row => versionDto(row)) };
}

export async function getVersion(regionId, version) {
  versionNumber(version);
  await requireRegion(regionId);
  const row = await WarningSettingsVersion.findOne({ where: { regionId, version } });
  if (!row) fail(404, '找不到此區域的設定版本');
  return versionDto(row, true);
}

export async function rollbackSettings(regionId, { revision, version, reason } = {}, actorId) {
  versionNumber(version);
  const explanation = writeReason(reason, true);
  return changeSettings(regionId, revision, actorId, async (row, transaction) => {
    if (!row) fail(404, '找不到此區域的設定版本');
    const previous = await WarningSettingsVersion.findOne({ where: { regionId, version }, transaction });
    if (!previous) fail(404, '找不到此區域的設定版本');
    return appendPublication(regionId, row, previous.config, actorId, explanation, 'rollback', transaction);
  });
}
