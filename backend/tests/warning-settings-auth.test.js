import { jest, test, expect, beforeEach, afterEach } from '@jest/globals';
import express from 'express';

process.env.JWT_SECRET = 'warning-settings-test-only-secret';
const regionId = '11111111-1111-4111-8111-111111111111';
const actorId = '22222222-2222-4222-8222-222222222222';
const { User } = await import('../src/models/User.js');
const { signToken } = await import('../src/services/authTokenService.js');
const actualService = await import('../src/services/warningSettingsService.js');
const getSettings = jest.fn();
const saveDraft = jest.fn();
const publishSettings = jest.fn();
jest.unstable_mockModule('../src/services/warningSettingsService.js', () => ({ ...actualService, getSettings, saveDraft, publishSettings }));
const { createWarningManagementRouter } = await import('../src/routes/warningManagement.js');
let server, user;
const findByPk = jest.spyOn(User, 'findByPk');

beforeEach(() => {
  jest.clearAllMocks();
  user = { user_id: actorId, username: '測試帳號', role: 'viewer', password_hash: 'test-only-hash', is_active: true };
  findByPk.mockImplementation(async () => user);
  getSettings.mockResolvedValue({ revision: 0, draft: actualService.defaultWarningConfig(), published: null, publishedVersion: 0, legacyAvailable: false });
  saveDraft.mockResolvedValue({ revision: 1 });
  publishSettings.mockResolvedValue({ revision: 2 });
});
afterEach(async () => {
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  server = undefined;
});

async function request({ method = 'GET', path = 'settings', token = signToken(user), cookie = false, body } = {}) {
  const app = express();
  app.use(express.json());
  app.use('/api/warning-management', createWarningManagementRouter());
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers[cookie ? 'Cookie' : 'Authorization'] = cookie ? `geoport_asset_session=${token}` : `Bearer ${token}`;
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/warning-management/regions/${regionId}/${path}`, {
    method, headers, ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { status: response.status, body: await response.json() };
}

test('真實登入中介層拒絕匿名設定讀取', async () => {
  expect((await request({ token: null })).status).toBe(401);
  expect(getSettings).not.toHaveBeenCalled();
});

test('真實登入中介層允許瀏覽者 Cookie 讀取且驗證目前帳號', async () => {
  expect((await request({ cookie: true })).status).toBe(200);
  expect(findByPk).toHaveBeenCalledWith(actorId);
  expect(getSettings).toHaveBeenCalledWith(regionId);
});

test.each(['settings', 'publish', 'trial'])('真實瀏覽者不能修改或執行 %s', async path => {
  const response = await request({ method: path === 'settings' ? 'PUT' : 'POST', path, body: {} });
  expect(response.status).toBe(403);
  expect(saveDraft).not.toHaveBeenCalled();
  expect(publishSettings).not.toHaveBeenCalled();
});

test('權限依目前帳號，不採用舊管理者 token 角色', async () => {
  const token = signToken({ ...user, role: 'admin' });
  user.role = 'editor';
  const response = await request({ method: 'POST', path: 'publish', token, body: { revision: 1, reason: '測試' } });
  expect(response.status).toBe(403);
  expect(publishSettings).not.toHaveBeenCalled();
});

test('真實編輯者可以儲存並傳遞實際帳號', async () => {
  user.role = 'editor';
  const body = { revision: 0, config: actualService.defaultWarningConfig() };
  expect((await request({ method: 'PUT', body })).status).toBe(200);
  expect(saveDraft).toHaveBeenCalledWith(regionId, body, actorId);
});

test('真實管理者可以發布', async () => {
  user.role = 'admin';
  expect((await request({ method: 'POST', path: 'publish', body: { revision: 1, reason: '測試核准' } })).status).toBe(200);
  expect(publishSettings).toHaveBeenCalledWith(regionId, { revision: 1, reason: '測試核准' }, actorId);
});

test('已停用帳號不能讀取設定', async () => {
  user.is_active = false;
  expect((await request()).status).toBe(401);
  expect(getSettings).not.toHaveBeenCalled();
});
