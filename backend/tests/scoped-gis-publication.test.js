import { jest, beforeEach, afterAll, test, expect } from '@jest/globals';
import { Op } from 'sequelize';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-public-gis-'));
const originalEnv = process.env;
process.env = { ...originalEnv, JWT_SECRET: 'public-gis-fixture-secret', UPLOADS_ROOT: path.join(root, 'uploads'),
  DATA_ROOT: path.join(root, 'data'), TITILER_INTERNAL_URL: 'http://127.0.0.1:8082', TITILER_ASSET_ORIGIN: 'http://127.0.0.1:3003' };
const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444',
  '55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666',
  '77777777-7777-4777-8777-777777777777', '88888888-8888-4888-8888-888888888888'];
const [pid, childId, vectorId, rasterId, otherId, photoId, otherPhotoId, ownerId] = ids;
let files, photos, share, projectDeleted;
const match = (row, where) => Object.entries(where || {}).every(([key, value]) => {
  if (value && typeof value === 'object' && Op.in in value) return value[Op.in].includes(row[key]);
  return (row[key] ?? null) === value;
});
const DataFile = { findAll: jest.fn(async ({ where, limit }) => files.filter(row => match(row, where)).slice(0, limit)),
  findOne: jest.fn(async ({ where }) => files.find(row => match(row, where)) || null),
  findAndCountAll: jest.fn(async ({ where, limit }) => ({ count: files.filter(row => match(row, where)).length,
    rows: files.filter(row => match(row, where)).slice(0, limit) })) };
const FeatureUpload = { findAll: jest.fn(async ({ where, limit }) => photos.filter(row => match(row, where)).slice(0, limit)),
  findOne: jest.fn(async ({ where }) => photos.find(row => match(row, where)) || null) };
const Project = { findByPk: jest.fn(async id => !projectDeleted && id === pid ? { projectId: pid, name: 'Parent' } : null),
  findAll: jest.fn(async () => [{ projectId: childId, name: 'Child' }]) };
const ProjectShare = { findOne: jest.fn(async ({ where }) => match(share, where) ? share : null) };
const User = { findByPk: jest.fn(async id => id === ownerId ? { user_id: ownerId, is_active: true, password_hash: 'fixture-password-hash' } : null) };
const geojson = () => ({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {
  Id: 0, ProfileId: '0', __geoport_uid: 'editor-key', __geoport_label: 'Survey label', token: 'private-token',
  storagePath: 'uploads/private', nested: { password: 'secret', note: 'Kept' }, absolute: '/Users/private/source.kml'
}, geometry: { type: 'Point', coordinates: [121, 24] } }] });
const loadLayer = async (_pid, fileId) => ({ id: fileId, kind: 'vector', name: 'Stored vector',
  storagePath: '/private/storage/source.geojson', geojson: geojson() });
const getLayer = jest.fn(loadLayer);
const empty = { findAndCountAll: jest.fn(async () => ({ count: 0, rows: [] })), findOne: jest.fn() };
jest.unstable_mockModule('dotenv', () => ({ default: { config() {} } }));
jest.unstable_mockModule('../src/config/database.js', () => ({ sequelize: {} }));
jest.unstable_mockModule('../src/models/Project.js', () => ({ Project }));
jest.unstable_mockModule('../src/models/DataFile.js', () => ({ DataFile }));
jest.unstable_mockModule('../src/models/FeatureUpload.js', () => ({ FeatureUpload }));
jest.unstable_mockModule('../src/models/ProjectShare.js', () => ({ ProjectShare }));
jest.unstable_mockModule('../src/models/User.js', () => ({ User }));
jest.unstable_mockModule('../src/models/WarningRegionLayer.js', () => ({ WarningRegion: empty, WarningRegionLayer: empty }));
jest.unstable_mockModule('../src/models/PublicationRecords.js', () => ({ PublicationDisasterPoint: empty, PublicationMedia: empty,
  PublicationInspection: empty, PublicationAlert: empty }));
jest.unstable_mockModule('../src/services/gisWorkspaceService.js', () => ({ getLayer }));
jest.unstable_mockModule('../src/services/projectReportService.js', () => ({ loadReportPhotos: jest.fn(), renderProjectReport: jest.fn() }));
jest.unstable_mockModule('../src/middleware/privateDataAccess.js', () => ({ requireDataAccount: (req, res, next) => {
  if (!req.headers.authorization) return res.status(401).json({ success: false });
  req.user = { userId: ownerId, role: 'editor' }; next();
} }));
const { newShareSecret, readAssetGrant } = await import('../src/services/publicationPolicy.js');
const secret = newShareSecret();
const service = await import('../src/services/scopedGISPublicationService.js').catch(() => ({}));
const snapshots = await import('../src/services/projectSnapshotService.js');
const { sharedProject, projectPublications } = await import('../src/routes/projectPublications.js');
const app = express();
app.use('/public', sharedProject); app.use('/private', projectPublications);
app.use((error, _req, res, _next) => res.status(error.status || 500).json({ success: false, message: error.message }));
const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const fetchHttp = globalThis.fetch;
const guest = (suffix, options = {}) => fetchHttp(origin + '/public' + suffix, {
  ...options, headers: { 'X-Share-Token': secret.token, ...options.headers }
});
const png = Buffer.from('89504e470d0a1a0a', 'hex');
let upstream;
beforeEach(async () => {
  jest.restoreAllMocks(); jest.clearAllMocks(); projectDeleted = false;
  getLayer.mockReset().mockImplementation(loadLayer);
  files = [
    { fileId: vectorId, projectId: childId, fileName: 'Child vector', originalName: 'old.kml', fileType: 'other', fileExtension: '.kml',
      storagePath: 'uploads/old.kml', metadata: { layer_color: '#aabbcc' }, deletedAt: null },
    { fileId: rasterId, projectId: pid, fileName: 'Raster', originalName: 'map.tif', fileType: 'raster', fileExtension: '.tif',
      storagePath: 'uploads/map_cog.tif', metadata: {}, deletedAt: null },
    { fileId: otherId, projectId: otherId, fileName: 'Other', fileType: 'vector', storagePath: 'uploads/other.geojson', deletedAt: null }
  ];
  photos = [{ upload_id: photoId, data_files_id: vectorId, feature_id: '0', upload_name: 'Photo', original_name: 'photo.png',
    upload_type: 'image', mime_type: 'image/png', storage_path: 'uploads/photo.png', upload_description: 'Edited description',
    file_size: png.length, created_at: '2026-12-03T00:00:00Z', deleted_at: null },
  { upload_id: otherPhotoId, data_files_id: otherId, feature_id: '0', upload_type: 'image', mime_type: 'image/png', storage_path: 'uploads/other.png', deleted_at: null }];
  share = { token_hash: secret.hash, kind: 'disaster', project_id: pid, created_by: ownerId,
    expires_at: new Date(Date.now() + 3600000), revoked_at: null };
  await fs.mkdir(process.env.UPLOADS_ROOT, { recursive: true });
  await fs.mkdir(process.env.DATA_ROOT, { recursive: true });
  await fs.writeFile(path.join(process.env.UPLOADS_ROOT, 'photo.png'), png);
  await fs.writeFile(path.join(process.env.UPLOADS_ROOT, 'map_cog.tif'), 'fixture-tiff');
  upstream = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    if (String(input).startsWith(origin)) return fetchHttp(input, options);
    if (String(input).includes('/cog/bounds')) return new Response(JSON.stringify({ bounds: [121, 24, 122, 25], url: 'private-upstream' }), { headers: { 'content-type': 'application/json' } });
    return new Response(png, { headers: { 'content-type': 'image/png' } });
  });
});
afterAll(async () => {
  jest.restoreAllMocks();
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  process.env = originalEnv; await fs.rm(root, { recursive: true, force: true });
});

test('scoped GIS service exists', () => { expect(typeof service.getScopedGISLayer).toBe('function'); });
test('native default raster origin matches TiTiler and tiles have a separate request quota', async () => {
  const configured = process.env.TITILER_ASSET_ORIGIN;
  delete process.env.TITILER_ASSET_ORIGIN;
  try {
    const response = await guest(`/gis/layers/${rasterId}/tiles/0/0/0.png`);
    expect(response.status).toBe(200);
    expect(response.headers.get('ratelimit-limit')).toBe('600');
    const source = new URL(new URL(upstream.mock.calls[0][0]).searchParams.get('url'));
    expect(source.origin).toBe('http://localhost:3001');
    const snapshot = await guest('');
    expect(snapshot.headers.get('ratelimit-limit')).toBe('120');
  } finally { process.env.TITILER_ASSET_ORIGIN = configured; }
});
test('snapshot includes child GIS colors, normalized features, scoped image photos and no private paths', async () => {
  const snapshot = await snapshots.getProjectSnapshot('disaster', pid);
  expect(snapshot.gisLayers).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: vectorId, name: 'Child vector', kind: 'vector', color: '#aabbcc', featureCount: 1 }),
    expect.objectContaining({ id: rasterId, kind: 'raster', color: '#0d9488', featureCount: 0 })
  ]));
  expect(snapshot.gisLayers.find(layer => layer.id === vectorId).features[0]).toMatchObject({ type: 'Feature', id: 'editor-key', featureId: '0', label: 'Survey label' });
  expect(snapshot.media).toContainEqual(expect.objectContaining({ id: photoId, collection: 'featurePhotos', fileId: vectorId,
    featureId: '0', layerName: 'Child vector', featureLabel: 'Survey label', description: 'Edited description' }));
  expect(JSON.stringify(snapshot)).not.toMatch(/private-token|private\/storage|storagePath|storage_path|\/Users\/private|other\.png/);
});
test('public vector endpoint uses stored share scope, normalizes legacy with getLayer, and strips secrets', async () => {
  const response = await guest(`/gis/layers/${vectorId}?kind=warning&id=${otherId}`);
  expect(response.status).toBe(200);
  const data = (await response.json()).data;
  expect(data.geojson.type).toBe('FeatureCollection');
  expect(data.geojson.features[0].properties.ProfileId).toBe('0');
  expect(JSON.stringify(data)).not.toMatch(/private-token|storagePath|\/Users\/private/);
  expect(getLayer).toHaveBeenCalledWith(childId, vectorId);
});
test('authenticated endpoint denies anonymous access and follows the same layer contract', async () => {
  const url = `${origin}/private/disaster/${pid}/gis/layers/${vectorId}`;
  expect((await fetchHttp(url)).status).toBe(401);
  const response = await fetchHttp(url, { headers: { authorization: 'fixture-account' } });
  expect(response.status).toBe(200); expect((await response.json()).data.geojson.type).toBe('FeatureCollection');
});
test('cross-project, deleted and invalid layer IDs cannot reach native normalization', async () => {
  expect((await guest(`/gis/layers/${otherId}`)).status).toBe(404);
  files[0].deletedAt = new Date();
  expect((await guest(`/gis/layers/${vectorId}`)).status).toBe(404);
  expect((await guest('/gis/layers/not-a-uuid')).status).toBe(400);
  expect(getLayer).not.toHaveBeenCalled();
});
test('featurePhotos assets are image-only and restricted to the scoped files', async () => {
  let response = await guest(`/assets/featurePhotos/${photoId}`);
  expect(response.status).toBe(200); expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
  expect((await guest(`/assets/featurePhotos/${otherPhotoId}`)).status).toBe(404);
  photos[0].mime_type = 'image/svg+xml';
  expect((await guest(`/assets/featurePhotos/${photoId}`)).status).toBe(404);
  photos[0].mime_type = 'image/png'; photos[0].deleted_at = new Date();
  expect((await guest(`/assets/featurePhotos/${photoId}`)).status).toBe(404);
});
test.each(['revoked', 'expired', 'deleted-project'])('every public GIS, photo and tile request rechecks %s share state', async state => {
  if (state === 'revoked') share.revoked_at = new Date();
  if (state === 'expired') share.expires_at = new Date(Date.now() - 1);
  if (state === 'deleted-project') projectDeleted = true;
  for (const suffix of [`/gis/layers/${vectorId}`, `/assets/featurePhotos/${photoId}`, `/gis/layers/${rasterId}/tiles/0/0/0.png`]) {
    expect((await guest(suffix)).status).toBe(404);
  }
  expect(upstream).not.toHaveBeenCalled();
});
test('raster bounds and tile proxy use internal file-bound grants without exposing credentials or source URLs', async () => {
  const response = await guest(`/gis/layers/${rasterId}`);
  expect(response.status).toBe(200);
  const data = (await response.json()).data;
  expect(data.bounds).toEqual([121, 24, 122, 25]);
  expect(JSON.stringify(data)).not.toMatch(/assetToken|uploads|8082|3003|private-upstream/);
  const source = new URL(upstream.mock.calls[0][0]);
  expect(source.origin).toBe('http://127.0.0.1:8082');
  const asset = new URL(source.searchParams.get('url'));
  expect(asset.origin).toBe('http://127.0.0.1:3003');
  expect(readAssetGrant(asset.searchParams.get('assetToken'), process.env.JWT_SECRET).path).toBe('uploads/map_cog.tif');
  const tile = await guest(`/gis/layers/${rasterId}/tiles/0/0/0.png`);
  expect(tile.status).toBe(200); expect(tile.headers.get('content-type')).toContain('image/png');
  expect(tile.headers.get('cache-control')).toContain('no-store');
  expect(Buffer.from(await tile.arrayBuffer())).toEqual(png);
});
test('tile proxy rejects arbitrary sources, invalid indices, nonrasters and redirects', async () => {
  expect((await guest(`/gis/layers/${rasterId}/tiles/0/1/0.png`)).status).toBe(400);
  expect((await guest(`/gis/layers/${rasterId}/tiles/0/0/0.png?url=http://outside.test/`)).status).toBe(400);
  expect((await guest(`/gis/layers/${vectorId}/tiles/0/0/0.png`)).status).toBe(404);
  expect(upstream).not.toHaveBeenCalled();
  upstream.mockResolvedValueOnce(new Response('', { status: 302, headers: { location: 'http://outside.test/?secret=private' } }));
  const response = await guest(`/gis/layers/${rasterId}/tiles/0/0/0.png`);
  expect(response.status).toBe(503); expect(await response.text()).not.toContain('private');
});
test('one unavailable native layer produces a snapshot warning rather than failing the entire publication', async () => {
  getLayer.mockRejectedValueOnce(Object.assign(new Error('/private/source failed'), { status: 422 }));
  const result = await snapshots.getProjectSnapshot('disaster', pid);
  expect(result.gisLayers.some(layer => layer.id === rasterId)).toBe(true);
  expect(result.warnings.join(' ')).toContain('Child vector');
  expect(result.warnings.join(' ')).not.toContain('/private/');
});
test('snapshot samples disclose truncation while public layer data stays bounded', async () => {
  getLayer.mockResolvedValue({ geojson: { type: 'FeatureCollection', features: Array.from({ length: 201 }, (_, index) => ({
    type: 'Feature', properties: { ProfileId: String(index) }, geometry: { type: 'Point', coordinates: [121, 24] }
  })) } });
  const result = await snapshots.getProjectSnapshot('disaster', pid);
  const layer = result.gisLayers.find(layer => layer.id === vectorId);
  expect(layer.featureCount).toBe(201); expect(layer.features.length).toBeLessThan(201);
  expect(result.warnings.some(warning => /200|100|節錄|上限/.test(warning))).toBe(true);
});

test('photos for deleted scoped files and outside-root symlinks are unavailable', async () => {
  files[0].deletedAt = new Date();
  expect((await guest(`/assets/featurePhotos/${photoId}`)).status).toBe(404);
  files[0].deletedAt = null;
  const outside = path.join(root, 'outside-image.png');
  const link = path.join(process.env.UPLOADS_ROOT, 'escape.png');
  await fs.writeFile(outside, png); await fs.symlink(outside, link);
  photos[0].storage_path = 'uploads/escape.png';
  expect((await guest(`/assets/featurePhotos/${photoId}`)).status).toBe(404);
  await fs.unlink(link);
});

test('anonymous raw TIFF asset access cannot bypass scoped tiles', async () => {
  expect((await guest(`/assets/files/${rasterId}`)).status).toBe(404);
  files[1].storagePath = 'uploads/raster.bin'; files[1].fileExtension = ''; files[1].mimeType = 'application/octet-stream';
  await fs.writeFile(path.join(process.env.UPLOADS_ROOT, 'raster.bin'), 'fixture-raster');
  expect((await guest(`/assets/files/${rasterId}`)).status).toBe(404);
});

test.each(['wrong-mime', 'invalid-png', 'oversized', 'upstream-error'])('tile proxy fails closed for %s without exposing upstream content', async problem => {
  upstream.mockResolvedValueOnce(problem === 'wrong-mime' ? new Response('private data', { headers: { 'content-type': 'text/html' } })
    : problem === 'invalid-png' ? new Response('not-png', { headers: { 'content-type': 'image/png' } })
      : problem === 'oversized' ? new Response(png, { headers: { 'content-type': 'image/png', 'content-length': String(3 * 1024 * 1024) } })
        : new Response('private error URL token', { status: 500 }));
  const response = await guest(`/gis/layers/${rasterId}/tiles/0/0/0.png`);
  expect(response.status).toBe(503);
  expect(await response.text()).not.toMatch(/private|assetToken/);
});

test('raster bounds must be finite, ordered WGS84 values; signed source URLs never enter DTOs', async () => {
  upstream.mockResolvedValueOnce(new Response(JSON.stringify({ bounds: [250000, 2700000, 251000, 2701000], url: 'private-source' })));
  const response = await guest(`/gis/layers/${rasterId}`);
  expect(response.status).toBe(503); expect(await response.text()).not.toContain('private-source');
});

test('sanitizer limits cannot remove feature/photo identity fields used by the public map', async () => {
  const properties = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`field-${index}`, 'safe']));
  Object.assign(properties, { ProfileId: '0', __geoport_uid: 'stable-editor', __geoport_label: 'Stable label' });
  getLayer.mockResolvedValueOnce({ geojson: { type: 'FeatureCollection', features: [{ type: 'Feature', properties,
    geometry: { type: 'Point', coordinates: [121, 24] } }] } });
  const response = await guest(`/gis/layers/${vectorId}`);
  expect(response.status).toBe(200);
  expect((await response.json()).data.geojson.features[0].properties).toMatchObject({ ProfileId: '0', __geoport_uid: 'stable-editor', __geoport_label: 'Stable label' });
});

test('GIS list or photo query failures add warnings instead of failing an existing report snapshot', async () => {
  DataFile.findAll.mockRejectedValueOnce(new Error('private database error'));
  const first = await snapshots.getProjectSnapshot('disaster', pid);
  expect(first.gisLayers).toEqual([]); expect(first.warnings.join(' ')).toContain('GIS');
  FeatureUpload.findAll.mockRejectedValueOnce(new Error('private photo error'));
  const second = await snapshots.getProjectSnapshot('disaster', pid);
  expect(second.gisLayers.length).toBe(2); expect(second.warnings.join(' ')).toContain('照片');
  expect(JSON.stringify(second)).not.toContain('private photo error');
});

test('public vector count bounds reject overlarge layers without returning partial data', async () => {
  getLayer.mockResolvedValueOnce({ geojson: { type: 'FeatureCollection', features: Array(10001).fill({
    type: 'Feature', properties: {}, geometry: null
  }) } });
  const response = await guest(`/gis/layers/${vectorId}`);
  expect(response.status).toBe(413);
});

test('disabled share creator cannot mint internal raster grants', async () => {
  User.findByPk.mockResolvedValueOnce({ user_id: ownerId, is_active: false, password_hash: 'fixture' });
  expect((await guest(`/gis/layers/${rasterId}/tiles/0/0/0.png`)).status).toBe(503);
  expect(upstream).not.toHaveBeenCalled();
});

test('attribute-rich GIS preserves photo keys, label, annotation and UID after sanitization without leaking credentials', async () => {
  const properties = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`field-${index}`, `Value ${index}`]));
  properties['field-0'] = { apiKey: 'private-rich-api-key', note: 'Kept' };
  properties['field-1'] = { token: 'private-nested-token', notes: 'Allowed' };
  Object.assign(properties, { ProfileId: '0', __geoport_uid: 'rich-editor', __geoport_label: 'Rich label', __geoport_annotation: true,
    password: 'private-rich-password', apiKey: 'private-rich-api-key' });
  getLayer.mockResolvedValue({ geojson: { type: 'FeatureCollection', features: [{ type: 'Feature', properties,
    geometry: { type: 'Point', coordinates: [121, 24] } }] } });
  const snapshot = await snapshots.getProjectSnapshot('disaster', pid);
  expect(snapshot.gisLayers[0].features[0].properties).toMatchObject({ ProfileId: '0', __geoport_uid: 'rich-editor',
    __geoport_label: 'Rich label', __geoport_annotation: true });
  expect(snapshot.media.find(item => item.id === photoId).featureLabel).toBe('Rich label');
  const response = await guest(`/gis/layers/${vectorId}`);
  const body = await response.json();
  expect(body.data.geojson.features[0].properties).toMatchObject({ ProfileId: '0', __geoport_uid: 'rich-editor',
    __geoport_label: 'Rich label', __geoport_annotation: true });
  expect(JSON.stringify(body)).not.toMatch(/private-nested-token|private-rich-password|private-rich-api-key/);
});

test('photo descriptions retain the supported 4000-character text limit rather than inspection property limits', async () => {
  const description = '現場'.repeat(2000);
  photos[0].upload_description = description;
  const snapshot = await snapshots.getProjectSnapshot('disaster', pid);
  expect(snapshot.media.find(item => item.id === photoId).description).toBe(description);
  photos[0].upload_description = '/Users/private/photo-notes.txt';
  const masked = await snapshots.getProjectSnapshot('disaster', pid);
  expect(masked.media.find(item => item.id === photoId).description).toBe('[附件]');
});

test('GIS endpoints never forward raw database errors or source URLs to anonymous clients', async () => {
  DataFile.findOne.mockRejectedValueOnce(new Error('/private/database?assetToken=private-grant'));
  const response = await guest(`/gis/layers/${vectorId}`);
  expect(response.status).toBe(503);
  expect(await response.text()).not.toMatch(/private|assetToken|stack/);
});
