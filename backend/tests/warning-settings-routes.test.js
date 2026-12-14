import { jest, test, expect, beforeEach, afterEach } from '@jest/globals';
import express from 'express';

const regionId = '11111111-1111-4111-8111-111111111111';
const actorId = '22222222-2222-4222-8222-222222222222';
let role = 'viewer', authenticated = true, server;
const requireDataAccount = jest.fn((req, res, next) => {
  if (!authenticated) return res.status(401).json({ success: false, message: '請先登入' });
  req.user = { userId: actorId, role };
  return next();
});
const actualService = await import('../src/services/warningSettingsService.js');
const calls = Object.fromEntries(['getSettings', 'saveDraft', 'publishSettings', 'listVersions', 'getVersion', 'rollbackSettings'].map(name => [name, jest.fn()]));
jest.unstable_mockModule('../src/middleware/privateDataAccess.js', () => ({ requireDataAccount }));
jest.unstable_mockModule('../src/services/warningSettingsService.js', () => ({ ...actualService, ...calls }));
const routes = await import('../src/routes/warningManagement.js');
const runtime = { getMonitoring: jest.fn(), trialSettings: jest.fn(), testSource: jest.fn() };

beforeEach(() => {
  jest.clearAllMocks();
  role = 'viewer'; authenticated = true;
  calls.getSettings.mockReset().mockResolvedValue({ revision: 2, draft: actualService.defaultWarningConfig(), published: null, publishedVersion: 0, legacyAvailable: false });
  for (const name of ['saveDraft', 'publishSettings', 'rollbackSettings']) calls[name].mockReset().mockResolvedValue({ revision: 3 });
  calls.listVersions.mockReset().mockResolvedValue({ versions: [] });
  calls.getVersion.mockReset().mockResolvedValue({ version: 1 });
  runtime.getMonitoring.mockReset().mockResolvedValue({ settingsVersion: 0, sources: {} });
  runtime.trialSettings.mockReset().mockResolvedValue({ results: [] });
  runtime.testSource.mockReset().mockResolvedValue({ dataStatus: 'empty' });
});
afterEach(async () => {
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  server = undefined;
});

async function request(path, method = 'GET', body, callbacks = runtime) {
  expect(routes.createWarningManagementRouter).toEqual(expect.any(Function));
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/warning-management', routes.createWarningManagementRouter(callbacks));
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/warning-management/regions/${regionId}/${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
}

test('預設 Router 可直接掛載', () => {
  expect(routes.default).toEqual(expect.any(Function));
});

test('未登入拒絕所有讀取', async () => {
  authenticated = false;
  expect((await request('settings')).status).toBe(401);
  expect(calls.getSettings).not.toHaveBeenCalled();
  expect(requireDataAccount).toHaveBeenCalled();
});

test.each(['settings', 'versions', 'versions/1', 'monitoring'])('瀏覽者可以讀取 %s', async path => {
  const response = await request(path);
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ success: true, data: expect.any(Object) });
  expect(response.cache).toContain('no-store');
});

test.each([
  ['settings', 'PUT'], ['publish', 'POST'], ['rollback', 'POST'], ['trial', 'POST'], ['sources/rainfall/test', 'POST']
])('瀏覽者不能操作 %s', async (path, method) => {
  expect((await request(path, method, {})).status).toBe(403);
  expect(calls.saveDraft).not.toHaveBeenCalled();
  expect(runtime.trialSettings).not.toHaveBeenCalled();
  expect(runtime.testSource).not.toHaveBeenCalled();
});

test('編輯者儲存草稿但不能發布', async () => {
  role = 'editor';
  const body = { revision: 2, config: actualService.defaultWarningConfig(), reason: '調整草稿' };
  expect((await request('settings', 'PUT', body)).status).toBe(200);
  expect(calls.saveDraft).toHaveBeenCalledWith(regionId, body, actorId);
});

test.each(['publish', 'rollback'])('編輯者不能 %s', async path => {
  role = 'editor';
  expect((await request(path, 'POST', { revision: 2, version: 1, reason: '測試' })).status).toBe(403);
  expect(calls.publishSettings).not.toHaveBeenCalled();
  expect(calls.rollbackSettings).not.toHaveBeenCalled();
});

test.each(['publish', 'rollback'])('管理者可 %s 並傳入目前操作人', async path => {
  role = 'admin';
  const body = { revision: 2, reason: '核准', ...(path === 'rollback' ? { version: 1 } : {}) };
  expect((await request(path, 'POST', body)).status).toBe(200);
  expect(calls[path === 'publish' ? 'publishSettings' : 'rollbackSettings']).toHaveBeenCalledWith(regionId, body, actorId);
});

test('試算可省略 samples 使用歷史，送出前檢查區域及 revision', async () => {
  role = 'editor';
  const body = { revision: 2, config: actualService.defaultWarningConfig() };
  expect((await request('trial', 'POST', body)).status).toBe(200);
  expect(runtime.trialSettings).toHaveBeenCalledWith(regionId, body, actorId);
  expect(calls.getSettings).toHaveBeenCalledWith(regionId);
});

test('過期試算 revision 回傳衝突且不執行', async () => {
  role = 'editor';
  expect((await request('trial', 'POST', { revision: 1 })).status).toBe(409);
  expect(runtime.trialSettings).not.toHaveBeenCalled();
});

test.each([
  [{ samples: Array(201).fill({ kind: 'rainfall', payload: {} }) }, 400],
  [{ samples: '錯誤' }, 400],
  [{ samples: [{ kind: 'other' }] }, 400],
  [{ samples: [{ kind: 'rainfall', payload: 'x'.repeat(1048576) }] }, 413],
  [{ config: { runtimePath: '/private' } }, 400]
])('試算限制樣本、大小及設定格式', async (body, status) => {
  role = 'editor';
  expect((await request('trial', 'POST', body)).status).toBe(status);
  expect(runtime.trialSettings).not.toHaveBeenCalled();
});

test('來源測試只傳已驗證來源與固定種類', async () => {
  role = 'editor';
  const source = actualService.defaultWarningConfig().sources.rainfall;
  source.endpoint = 'https://rain.example';
  expect((await request('sources/rainfall/test', 'POST', { source })).status).toBe(200);
  expect(runtime.testSource).toHaveBeenCalledWith(regionId, { kind: 'rainfall', source }, actorId);
});

test.each([
  ['sources/other/test', {}],
  ['sources/rainfall/test', { source: { token: '秘密' } }],
  ['sources/rainfall/test', { source: null }],
  ['publish', { revision: 2, reason: '核准', publishedVersion: 999 }]
])('拒絕未知種類與額外輸入欄位 %s', async (path, body) => {
  role = 'admin';
  expect((await request(path, 'POST', body)).status).toBe(400);
  expect(runtime.testSource).not.toHaveBeenCalled();
  expect(calls.publishSettings).not.toHaveBeenCalled();
});

test.each(['trial', 'sources/rainfall/test', 'monitoring'])('不存在或刪除區域不得執行 %s', async path => {
  role = 'editor';
  calls.getSettings.mockRejectedValue(Object.assign(new Error('/private/secret'), { status: 404 }));
  const response = await request(path, path === 'monitoring' ? 'GET' : 'POST', path === 'monitoring' ? undefined : {});
  expect(response.status).toBe(404);
  expect(JSON.stringify(response.body)).not.toMatch(/private|secret/);
  for (const callback of Object.values(runtime)) expect(callback).not.toHaveBeenCalled();
});

test.each([400, 409, 500])('服務錯誤 %s 使用中文安全訊息', async status => {
  calls.getSettings.mockRejectedValue(Object.assign(new Error('/private/token=秘密'), { status }));
  const response = await request('settings');
  expect(response.status).toBe(status);
  expect(response.body).toMatchObject({ success: false, message: expect.stringMatching(/[\u4e00-\u9fff]/) });
  expect(JSON.stringify(response.body)).not.toMatch(/private|token|秘密/);
});

test('未注入執行服務不連外並回傳未啟用', async () => {
  expect((await request('monitoring', 'GET', undefined, {})).status).toBe(503);
});

test('來源測試併發已滿回傳 429 中文安全訊息', async () => {
  role = 'editor';
  runtime.testSource.mockRejectedValue(Object.assign(new Error('/private/token=秘密'), { status: 429 }));
  const response = await request('sources/rainfall/test', 'POST', {});
  expect(response.status).toBe(429);
  expect(response.body).toEqual({ success: false, message: '來源測試忙碌中，請稍後重試' });
});

test.each(['0', '1tail', '-1', '9007199254740992'])('版本路徑 %s 不得寬鬆轉型', async version => {
  expect((await request(`versions/${version}`)).status).toBe(400);
  expect(calls.getVersion).not.toHaveBeenCalled();
});

test('external light read is private and does not need to evaluate a warning rule', async () => {
  const snapshot = { lightId: actorId, color: 'green', observedAt: null };
  const trafficLight = jest.fn(async () => snapshot);
  const response = await request('daman/traffic-light', 'GET', undefined, { damanLight: { trafficLight } });
  expect(response).toMatchObject({ status: 200, body: { success: true, data: snapshot }, cache: 'private, no-store' });
  expect(trafficLight).toHaveBeenCalledWith(regionId);
  expect(calls.getSettings).not.toHaveBeenCalled();
});

test('external light cannot be read without a data account', async () => {
  authenticated = false;
  const trafficLight = jest.fn();
  expect((await request('daman/traffic-light', 'GET', undefined, { damanLight: { trafficLight } })).status).toBe(401);
  expect(trafficLight).not.toHaveBeenCalled();
});

test.each(['PUT', 'DELETE'])('external light %s cannot be performed by a viewer', async method => {
  const damanLight = { bindTrafficLight: jest.fn(), unbindTrafficLight: jest.fn() };
  expect((await request(`daman/traffic-light/locations/${actorId}`, method, {}, { damanLight })).status).toBe(403);
  expect(damanLight.bindTrafficLight).not.toHaveBeenCalled();
  expect(damanLight.unbindTrafficLight).not.toHaveBeenCalled();
});

test('editor saves the source without writing settings or deciding an alert', async () => {
  role = 'editor';
  const sourceUrl = 'http://140.113.21.54/GeoSlop/trafficlight.html';
  const bindTrafficLight = jest.fn(async () => ({ lightId: actorId, sourceUrl }));
  const response = await request(`daman/traffic-light/locations/${actorId}`, 'PUT', { sourceUrl }, { damanLight: { bindTrafficLight } });
  expect(response.status).toBe(200);
  expect(bindTrafficLight).toHaveBeenCalledWith(regionId, actorId, sourceUrl);
  expect(calls.saveDraft).not.toHaveBeenCalled();
  expect(calls.publishSettings).not.toHaveBeenCalled();
});
