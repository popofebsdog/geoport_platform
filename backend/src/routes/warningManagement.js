import express from 'express';
import { requireDataAccount } from '../middleware/privateDataAccess.js';
import { isValidUUID } from '../utils/validators.js';
import {
  defaultWarningConfig, validateWarningConfig, getSettings, saveDraft,
  publishSettings, listVersions, getVersion, rollbackSettings
} from '../services/warningSettingsService.js';

const KINDS = ['microseismic', 'rainfall', 'earthquake'];
const fail = (status = 400) => { throw Object.assign(new Error('預警請求格式不正確'), { status }); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function bodyFields(body, allowed) {
  if (!object(body) || Object.keys(body).some(key => !allowed.includes(key))) fail();
  return body;
}

function revision(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) fail();
}

function numericVersion(value) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) fail();
  return Number(value);
}

function access(roles) {
  return (req, res, next) => roles.includes(req.user?.role)
    ? next()
    : res.status(403).json({ success: false, message: '此帳號沒有操作權限' });
}

function endpoint(handler) {
  return async (req, res, next) => {
    try { res.json({ success: true, data: await handler(req) }); } catch (error) { next(error); }
  };
}

function runtimeCallback(callback) {
  if (typeof callback !== 'function') fail(503);
  return callback;
}

export function createWarningManagementRouter({ getMonitoring, trialSettings, testSource, damanLight } = {}) {
  const router = express.Router();
  router.use(requireDataAccount, access(['viewer', 'editor', 'admin']), (_req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  });
  router.use(express.json({ limit: '1mb' }));
  router.param('regionId', (_req, _res, next, regionId) => {
    if (!isValidUUID(regionId)) return next(Object.assign(new Error('區域識別碼格式不正確'), { status: 400 }));
    next();
  });
  const root = '/regions/:regionId';
  const editor = access(['editor', 'admin']);
  const admin = access(['admin']);

  router.get(`${root}/settings`, endpoint(req => getSettings(req.params.regionId)));
  router.put(`${root}/settings`, editor, endpoint(req => {
    const body = bodyFields(req.body, ['revision', 'config', 'reason']);
    return saveDraft(req.params.regionId, body, req.user.userId);
  }));
  router.post(`${root}/publish`, admin, endpoint(req => {
    const body = bodyFields(req.body, ['revision', 'reason']);
    return publishSettings(req.params.regionId, body, req.user.userId);
  }));
  router.get(`${root}/versions`, endpoint(req => listVersions(req.params.regionId)));
  router.get(`${root}/versions/:version`, endpoint(req => getVersion(req.params.regionId, numericVersion(req.params.version))));
  router.post(`${root}/rollback`, admin, endpoint(req => {
    const body = bodyFields(req.body, ['revision', 'version', 'reason']);
    return rollbackSettings(req.params.regionId, body, req.user.userId);
  }));

  router.get(`${root}/monitoring`, endpoint(async req => {
    await getSettings(req.params.regionId);
    return runtimeCallback(getMonitoring)(req.params.regionId);
  }));
  router.get(`${root}/daman/traffic-light`, endpoint(req => runtimeCallback(damanLight?.trafficLight)(req.params.regionId)));
  router.put(`${root}/daman/traffic-light/locations/:lightId`, editor, endpoint(req => {
    const body = bodyFields(req.body, ['sourceUrl']);
    return runtimeCallback(damanLight?.bindTrafficLight)(req.params.regionId, req.params.lightId, body.sourceUrl);
  }));
  router.delete(`${root}/daman/traffic-light/locations/:lightId`, editor, endpoint(req =>
    runtimeCallback(damanLight?.unbindTrafficLight)(req.params.regionId, req.params.lightId)));
  router.post(`${root}/trial`, editor, endpoint(async req => {
    const body = bodyFields(req.body ?? {}, ['revision', 'config', 'samples']);
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > 1048576) fail(413);
    if (body.samples !== undefined && (!Array.isArray(body.samples) || body.samples.length > 200 || body.samples.some(sample => !object(sample) || !KINDS.includes(sample.kind)))) fail();
    if (body.config !== undefined) validateWarningConfig(body.config);
    const settings = await getSettings(req.params.regionId);
    if (body.revision !== undefined) {
      revision(body.revision);
      if (body.revision !== settings.revision) fail(409);
    }
    return runtimeCallback(trialSettings)(req.params.regionId, body, req.user.userId);
  }));
  router.post(`${root}/sources/:kind/test`, editor, endpoint(async req => {
    const body = bodyFields(req.body ?? {}, ['source']);
    const kind = req.params.kind;
    if (!KINDS.includes(kind)) fail();
    const settings = await getSettings(req.params.regionId);
    const source = body.source === undefined ? settings.draft.sources[kind] : body.source;
    const config = defaultWarningConfig();
    config.sources[kind] = source;
    const validated = validateWarningConfig(config).sources[kind];
    return runtimeCallback(testSource)(req.params.regionId, { kind, source: validated }, req.user.userId);
  }));

  router.use((error, _req, res, _next) => {
    const messages = {
      400: '預警請求格式或設定數值不正確',
      403: '此帳號沒有操作權限',
      404: '找不到此預警區域或設定版本',
      409: '設定已更新或尚未儲存，請重新讀取',
      413: '試算資料超過允許大小',
      429: '來源測試忙碌中，請稍後重試',
      503: '預警執行服務尚未啟用或暫時無法使用'
    };
    const status = Object.hasOwn(messages, error.status) ? Number(error.status) : 500;
    res.status(status).json({ success: false, message: messages[status] || '預警管理暫時無法使用，請稍後重試' });
  });
  return router;
}

export default createWarningManagementRouter();
