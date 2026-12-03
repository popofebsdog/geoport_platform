import { jest, beforeAll, afterAll, beforeEach, test, expect } from '@jest/globals';
import express from 'express';
import fs from 'node:fs/promises';

const regionId = '529e7dd0-b563-4fc8-a4b3-ac9aa7d132e7';
const layerId = '31614b13-0e36-4a86-8f31-db947c1da7ee';
const service = Object.fromEntries(['assertRegion', 'listLayers', 'getLayerDetail', 'importLayer', 'importLayerVersion', 'patchLayer',
  'publishLayer', 'rollbackLayer', 'disableLayer', 'listLayerVersions', 'getLayerVersion', 'getLayerData', 'getLayerTile', 'downloadLayer']
  .map(key => [key, jest.fn(async () => ({ id: layerId, revision: 1 }))]));
let uploaded;
jest.unstable_mockModule('../src/services/warningLayerService.js', () => ({ ...service,
  MAX_RASTER_BYTES: 1024, vectorLimit: 512,
  validateImportName: filename => {
    if (!/^[^/\\:%]+\.(geojson|shp|dbf|shx|prj|tif|zip)$/i.test(filename)) throw Object.assign(new Error('Invalid filename'), { status: 400 });
    return filename.match(/\.[^.]+$/)[0];
  }
}));
jest.unstable_mockModule('../src/middleware/privateDataAccess.js', () => ({ requireDataAccount: (req, res, next) => {
  const role = req.headers['x-test-role'];
  if (!role) return res.status(401).json({ success: false });
  req.user = { userId: layerId, role }; next();
} }));
const { default: router } = await import('../src/routes/warningManagedLayers.js');
let server, base;
beforeAll(async () => {
  const app = express();
  app.use(`/api/warning-management/regions/:regionId/layers`, router);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/warning-management/regions/${regionId}/layers`;
});
afterAll(async () => { await new Promise(resolve => server.close(resolve)); });
beforeEach(() => {
  jest.clearAllMocks(); uploaded = undefined;
  service.listLayers.mockResolvedValue({ layers: [{ id: layerId, active: true }] });
  service.importLayer.mockImplementation(async (_region, files, payload) => {
    uploaded = files[0]?.path;
    if (uploaded) expect(await fs.readFile(uploaded, 'utf8')).toBe('{}');
    return { id: layerId, ...payload };
  });
});
const request = (suffix = '', { role = 'editor', body, method = 'GET' } = {}) => fetch(base + suffix, {
  method, headers: { ...(role ? { 'x-test-role': role } : {}), ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) },
  ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {})
});
function multipart(content = '{}') {
  const body = new FormData(); body.append('name', 'Road'); body.append('purpose', 'road');
  body.append('files[]', new Blob([content]), 'road.geojson'); return body;
}
test('all reads require an account and preserve envelope/region scope', async () => {
  expect((await request('', { role: null })).status).toBe(401);
  const response = await request('', { role: 'viewer' });
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(await response.json()).toEqual({ success: true, data: { layers: [{ id: layerId, active: true }] } });
  expect(service.listLayers).toHaveBeenCalledWith(regionId);
});
test('admin authorization runs before publish/rollback and viewer before upload', async () => {
  expect((await request(`/${layerId}/publish`, { method: 'POST', body: { revision: 1 } })).status).toBe(403);
  expect((await request(`/${layerId}/rollback`, { method: 'POST', body: { revision: 1, version: 1 } })).status).toBe(403);
  expect((await request('', { method: 'POST', role: 'viewer', body: multipart() })).status).toBe(403);
  expect(service.importLayer).not.toHaveBeenCalled();
  expect(service.publishLayer).not.toHaveBeenCalled();
});
test('accepts JSON explicit legacy import and multipart private upload with automatic cleanup', async () => {
  const body = { legacyLayerId: layerId, name: 'Legacy copy', purpose: 'road' };
  expect((await request('', { method: 'POST', body })).status).toBe(201);
  expect(service.importLayer).toHaveBeenCalledWith(regionId, [], body, expect.objectContaining({ role: 'editor' }));
  expect((await request('', { method: 'POST', body: multipart() })).status).toBe(201);
  expect(uploaded).toBeTruthy();
  await expect(fs.stat(uploaded)).rejects.toMatchObject({ code: 'ENOENT' });
});
test('version upload parses a strict revision and cleans files on conflict', async () => {
  let staged;
  service.importLayerVersion.mockImplementationOnce(async (_region, _id, files, payload) => {
    staged = files[0].path;
    expect(payload).toEqual({ revision: 1 });
    throw Object.assign(new Error('internal path /private/data'), { status: 409 });
  });
  const body = new FormData(); body.append('revision', '1'); body.append('files', new Blob(['{}']), 'road.geojson');
  const response = await request(`/${layerId}/versions`, { method: 'POST', body });
  expect(response.status).toBe(409);
  expect(JSON.stringify(await response.json())).not.toContain('/private');
  await expect(fs.stat(staged)).rejects.toMatchObject({ code: 'ENOENT' });
});
test('bounded multipart rejects an oversized batch without handing it to the service', async () => {
  expect((await request('', { method: 'POST', body: multipart('x'.repeat(513)) })).status).toBe(413);
  expect(service.importLayer).not.toHaveBeenCalled();
});
test('draft preview rejects viewers before reading data and keeps the default published selector empty', async () => {
  expect((await request(`/${layerId}/data?draft=true`, { role: 'viewer' })).status).toBe(403);
  expect(service.getLayerData).not.toHaveBeenCalled();
  expect((await request(`/${layerId}/data`, { role: 'viewer' })).status).toBe(200);
  expect(service.getLayerData).toHaveBeenCalledWith(regionId, layerId, {}, expect.objectContaining({ role: 'viewer' }));
});
test('scoped tile endpoint passes coordinates only, rejects caller-provided paths and hides service errors', async () => {
  service.getLayerTile.mockResolvedValueOnce(Buffer.from('89504e470d0a1a0a', 'hex'));
  const response = await request(`/${layerId}/tiles/0/0/0.png`);
  expect(response.headers.get('content-type')).toContain('image/png');
  expect(service.getLayerTile).toHaveBeenCalledWith(regionId, layerId, ['0', '0', '0'], {}, expect.anything());
  expect((await request(`/${layerId}/tiles/0/0/0.png?url=http://evil`)).status).toBe(400);
});
test('invalid scoped IDs reject before any database work', async () => {
  expect((await request('/not-an-id/data')).status).toBe(400);
  expect(service.getLayerData).not.toHaveBeenCalled();
});

test('query arrays cannot masquerade as a single historical version selector', async () => {
  expect((await request(`/${layerId}/data?version[]=1`)).status).toBe(400);
  expect(service.getLayerData).not.toHaveBeenCalled();
});

test.each([
  [400, '圖資請求格式不正確'],
  [401, '請先登入'],
  [403, '目前帳號沒有此操作權限'],
  [404, '找不到地區、圖層或版本'],
  [409, '圖層已被更新，請重新載入後再儲存'],
  [413, '檔案或整批上傳資料超過大小限制'],
  [415, '不支援此圖資檔案格式'],
  [422, '圖資內容或座標系統無法通過驗證'],
  [503, '圖資服務暫時無法使用，請稍後重試'],
  [500, '圖資操作失敗，請稍後重試']
])('status %i returns a localized safe message without internal error details', async (status, message) => {
  service.getLayerData.mockRejectedValueOnce(Object.assign(new Error('PRIVATE_SECRET /private/server/path native failure'), { status }));
  const response = await request(`/${layerId}/data`);
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ success: false, message });
});

test('download failures return a localized safe message and clean temporary output', async () => {
  const cleanup = jest.fn(async () => {});
  service.downloadLayer.mockResolvedValueOnce({ path: '/nonexistent-warning-layer-test-file', filename: 'original.geojson', cleanup });
  const response = await request(`/${layerId}/download`);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ success: false, message: '原始檔案暫時無法下載，請稍後重試' });
  expect(cleanup).toHaveBeenCalledTimes(1);
});

test('published version selectors reach data, tiles and original downloads unchanged for viewers', async () => {
  const user = { userId: layerId, role: 'viewer' };
  const query = { version: '7' };
  service.getLayerData.mockResolvedValueOnce({ kind: 'raster', bounds: [121, 24, 122, 25],
    tileUrl: `${base}/${layerId}/tiles/{z}/{x}/{y}.png?version=7` });
  const data = await request(`/${layerId}/data?version=7`, { role: 'viewer' });
  expect(data.status).toBe(200);
  expect((await data.json()).data.tileUrl).toContain('?version=7');
  expect(service.getLayerData).toHaveBeenCalledWith(regionId, layerId, query, user);
  service.getLayerTile.mockResolvedValueOnce(Buffer.from('89504e470d0a1a0a', 'hex'));
  expect((await request(`/${layerId}/tiles/1/0/1.png?version=7`, { role: 'viewer' })).status).toBe(200);
  expect(service.getLayerTile).toHaveBeenCalledWith(regionId, layerId, ['1', '0', '1'], query, user);
  service.downloadLayer.mockRejectedValueOnce(Object.assign(new Error('Missing original fixture'), { status: 404 }));
  expect((await request(`/${layerId}/download?version=7`, { role: 'viewer' })).status).toBe(404);
  expect(service.downloadLayer).toHaveBeenCalledWith(regionId, layerId, query, user);
});

test.each(['/data', '/tiles/0/0/0.png', '/download'])('historical %s rejects mixed draft/version selectors before service access', async suffix => {
  expect((await request(`/${layerId}${suffix}?draft=true&version=1`)).status).toBe(400);
  expect(service.getLayerData).not.toHaveBeenCalled();
  expect(service.getLayerTile).not.toHaveBeenCalled();
  expect(service.downloadLayer).not.toHaveBeenCalled();
});
