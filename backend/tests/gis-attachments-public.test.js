import { jest, test, expect, beforeEach, afterAll } from '@jest/globals';
import { Op } from 'sequelize';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
import { randomUUID } from 'node:crypto';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-attachments-public-'));
const env = { ...process.env };
process.env.UPLOADS_ROOT = path.join(root, 'uploads'); process.env.DATA_ROOT = path.join(root, 'data');
const pid = '11111111-1111-4111-8111-111111111111', child = '22222222-2222-4222-8222-222222222222';
const lid = '33333333-3333-4333-8333-333333333333', aid = '44444444-4444-4444-8444-444444444444';
const imageId = '55555555-5555-4555-8555-555555555555', outside = '66666666-6666-4666-8666-666666666666';
let rows, revoked, deleted;
const contains = (value, subset) => subset && typeof subset === 'object'
  ? value != null && Object.entries(subset).every(([key, child]) => contains(value[key], child)) : value === subset;
const match = (row, where) => (!where?.[Op.or] || where[Op.or].some(branch => match(row, branch))) && Object.entries(where || {}).every(([key, value]) => {
  if (value && typeof value === 'object' && Op.in in value) return value[Op.in].includes(row[key]);
  if (value && typeof value === 'object' && Op.contains in value) return contains(row[key], value[Op.contains]);
  return (row[key] ?? null) === value;
});
const DataFile = {
  findOne: jest.fn(async ({ where }) => rows.find(row => match(row, where))),
  findAll: jest.fn(async ({ where, limit }) => rows.filter(row => match(row, where)).slice(0, limit)),
  findAndCountAll: jest.fn(async ({ where }) => ({ count: rows.filter(row => match(row, where)).length, rows: rows.filter(row => match(row, where)) }))
};
const Project = { findByPk: jest.fn(async id => deleted ? null : { projectId: id, name: 'Project' }),
  findAll: jest.fn(async () => [{ projectId: child, name: 'Child' }]) };
const empty = { findAndCountAll: jest.fn(async () => ({ count: 0, rows: [] })), findOne: jest.fn() };
const config = { xColumn: 'x', yColumns: ['y'], xType: 'number', timeFormat: 'auto', unit: 'mm' };
jest.unstable_mockModule('dotenv', () => ({ default: { config() {} } }));
jest.unstable_mockModule('../src/config/database.js', () => ({ sequelize: {} }));
jest.unstable_mockModule('../src/models/DataFile.js', () => ({ DataFile }));
jest.unstable_mockModule('../src/models/Project.js', () => ({ Project }));
jest.unstable_mockModule('../src/models/WarningRegionLayer.js', () => ({ WarningRegion: empty, WarningRegionLayer: empty }));
jest.unstable_mockModule('../src/models/PublicationRecords.js', () => ({ PublicationDisasterPoint: empty, PublicationMedia: empty, PublicationInspection: empty, PublicationAlert: empty }));
jest.unstable_mockModule('../src/services/scopedGISPublicationService.js', () => ({
  collectScopedGIS: async () => ({ layers: [], media: [], warnings: [] }), getScopedFeaturePhoto: jest.fn(),
  publicationGISKind: row => row.fileType === 'vector' ? 'vector' : null, getScopedGISLayer: jest.fn(), getScopedRasterTile: jest.fn()
}));
jest.unstable_mockModule('../src/services/gisWorkspaceService.js', () => ({
  assertProject: async () => { if (deleted) throw Object.assign(new Error('Deleted'), { status: 404 }); },
  getLayer: async () => ({ geojson: { features: [{ properties: { ProfileId: 'shared', __geoport_uid: 'editor-a' } }] } })
}));
jest.unstable_mockModule('../src/services/projectReportService.js', () => ({ loadReportPhotos: jest.fn(), renderProjectReport: jest.fn() }));
jest.unstable_mockModule('../src/services/projectShareService.js', () => ({ createProjectShare: jest.fn(), listProjectShares: jest.fn(), revokeProjectShare: jest.fn(),
  resolveProjectShare: async token => {
    if (revoked || token !== 'valid-token') throw Object.assign(new Error('Invalid'), { status: 404 });
    return { kind: 'disaster', id: pid };
  }
}));
jest.unstable_mockModule('../src/middleware/privateDataAccess.js', () => ({ requireDataAccount: (req, res, next) => {
  if (!req.get('authorization')) return res.sendStatus(401);
  req.user = { role: 'viewer', userId: pid }; next();
} }));
const { sharedProject, projectPublications } = await import('../src/routes/projectPublications.js');
const snapshots = await import('../src/services/projectSnapshotService.js');
const app = express(); app.use('/public', sharedProject); app.use('/private', projectPublications);
app.use((error, _req, res, _next) => res.status(error.status || 500).json({ success: false, message: 'Failed' }));
const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const guest = (suffix, options = {}) => fetch(origin + '/public' + suffix, { ...options, headers: { 'X-Share-Token': 'valid-token', ...options.headers } });
const base = `/gis/layers/${lid}/attachments`;
let png;
beforeEach(async () => {
  jest.clearAllMocks(); revoked = false; deleted = false;
  await fs.mkdir(process.env.UPLOADS_ROOT, { recursive: true }); await fs.mkdir(process.env.DATA_ROOT, { recursive: true });
  png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ff0000' } }).png().toBuffer();
  await fs.writeFile(path.join(process.env.UPLOADS_ROOT, 'chart.csv'), 'x,y,secret-column\n1,2,DO-NOT-PUBLISH\n');
  await fs.writeFile(path.join(process.env.UPLOADS_ROOT, 'photo.png'), png);
  rows = [
    { fileId: lid, projectId: child, fileName: 'Layer', fileType: 'vector', storagePath: 'uploads/layer.geojson', deletedAt: null },
    { fileId: aid, projectId: child, parentFileId: lid, fileName: 'Chart', originalName: 'chart.csv', fileType: 'csv', mimeType: 'text/csv',
      storagePath: 'uploads/chart.csv', deletedAt: null, metadata: { gisAttachment: { kind: 'csv', featureId: null, revision: 1, config, headers: ['x', 'y', 'secret-column'], rowCount: 1 } } },
    { fileId: imageId, projectId: child, parentFileId: lid, fileName: 'Photo', originalName: 'photo.png', fileType: 'image', mimeType: 'image/png',
      storagePath: 'uploads/photo.png', deletedAt: null, metadata: { gisAttachment: { kind: 'image', featureId: 'editor-a', revision: 1 } } },
    { fileId: outside, projectId: outside, fileType: 'vector', storagePath: 'uploads/outside.geojson', deletedAt: null }
  ];
});
afterAll(async () => {
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  process.env = env; await fs.rm(root, { recursive: true, force: true });
});
test('public list and chart use child-project scope, expose selected columns only and no raw CSV', async () => {
  const listed = await guest(base); expect(listed.status).toBe(200);
  const items = (await listed.json()).data.attachments;
  expect(items).toHaveLength(1); expect(items[0]).toMatchObject({ id: aid, kind: 'chart', headers: ['x', 'y'] });
  const response = await guest(`${base}/${aid}/chart?projectId=${outside}`); expect(response.status).toBe(200);
  const body = await response.json(); expect(body.data.series).toEqual([{ name: 'y', data: [{ x: 1, y: 2 }] }]);
  expect(JSON.stringify(body)).not.toMatch(/DO-NOT-PUBLISH|secret-column|uploads|storagePath/);
  expect((await guest(`${base}/${aid}/file`)).status).toBe(404);
  expect((await guest(`/assets/files/${aid}`)).status).toBe(404);
});
test('public feature image is scoped, validated, and byte-identical', async () => {
  const listed = await guest(`${base}?featureId=editor-a`); expect(listed.status).toBe(200);
  const photos = (await listed.json()).data.attachments;
  expect(photos.map(item => item.id)).toEqual([imageId]); expect(photos[0].kind).toBe('photo');
  const response = await guest(`${base}/${imageId}/file`); expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('image/png');
  expect(response.headers.get('cache-control')).toContain('no-store'); expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
  rows[2].parentFileId = outside; expect((await guest(`${base}/${imageId}/file`)).status).toBe(404);
});
test('public and publication lists isolate null/feature targets before the cap on a busy layer', async () => {
  const template = rows[1];
  rows.push(...Array.from({ length: 500 }, (_, index) => ({ ...template, fileId: randomUUID(),
    metadata: { gisAttachment: { ...template.metadata.gisAttachment, featureId: `other-editor-${index}` } } })));
  for (const [suffix, expected] of [['', aid], ['?featureId=editor-a', imageId]]) {
    const response = await guest(base + suffix); expect(response.status).toBe(200);
    expect((await response.json()).data.attachments.map(item => item.id)).toEqual([expected]);
    const privateResponse = await fetch(`${origin}/private/disaster/${pid}${base}${suffix}`, { headers: { authorization: 'viewer' } });
    expect(privateResponse.status).toBe(200);
    expect((await privateResponse.json()).data.attachments.map(item => item.id)).toEqual([expected]);
  }
});
test('public list rejects only an overflowing target, not the other feature target', async () => {
  const template = rows[1]; rows.push(...Array.from({ length: 500 }, () => ({ ...template, fileId: randomUUID() })));
  expect((await guest(base)).status).toBe(413);
  const response = await guest(base + '?featureId=editor-a'); expect(response.status).toBe(200);
  expect((await response.json()).data.attachments.map(item => item.id)).toEqual([imageId]);
});
test('snapshot excludes attachment DataFiles and old asset resolver cannot return their originals', async () => {
  const snapshot = await snapshots.getProjectSnapshot('disaster', pid);
  expect(snapshot.files.map(file => file.id)).toEqual([lid]);
  await expect(snapshots.resolvePublicationAsset('disaster', pid, 'files', aid, { anonymous: true })).rejects.toMatchObject({ status: 404 });
  await expect(snapshots.resolvePublicationAsset('disaster', pid, 'files', imageId, { anonymous: true })).rejects.toMatchObject({ status: 404 });
});
test('every public list, chart and image request rechecks token and deleted parent', async () => {
  const paths = [base, `${base}/${aid}/chart`, `${base}/${imageId}/file`];
  revoked = true; for (const pathname of paths) expect((await guest(pathname)).status).toBe(404);
  revoked = false; rows[0].deletedAt = new Date(); for (const pathname of paths) expect((await guest(pathname)).status).toBe(404);
  rows[0].deletedAt = null; deleted = true; for (const pathname of paths) expect((await guest(pathname)).status).toBe(404);
});
test('public routes are read-only, private viewer reads share the same scope and raw CSV stays unavailable', async () => {
  expect((await guest(base, { method: 'POST' })).status).toBe(405);
  const url = `${origin}/private/disaster/${pid}${base}`;
  expect((await fetch(url)).status).toBe(401);
  expect((await fetch(url, { headers: { authorization: 'viewer' } })).status).toBe(200);
  expect((await guest(`/gis/layers/${outside}/attachments`)).status).toBe(404);
});
test('raw failures are sanitized and image path/content tampering fails closed', async () => {
  DataFile.findOne.mockRejectedValueOnce(new Error('/private/database?secret=x'));
  const response = await guest(base); expect(response.status).toBe(503); expect(await response.text()).not.toMatch(/private|secret|stack/);
  await fs.writeFile(path.join(process.env.UPLOADS_ROOT, 'photo.png'), '<svg/>');
  expect((await guest(`${base}/${imageId}/file`)).status).toBe(404);
});
