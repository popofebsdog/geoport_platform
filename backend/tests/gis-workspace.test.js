import { jest, beforeEach, afterAll, test, expect } from '@jest/globals';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import * as childProcess from 'node:child_process';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-gis-test-'));
const pid = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const id = '33333333-3333-4333-8333-333333333333';
const rows = new Map();
let projectDeleted = false, failCommit = false, lockedRevision;
const match = (row, where) => Object.entries(where).every(([key, value]) => (row[key] ?? null) === value);
const makeRow = values => Object.assign({ deletedAt: null }, values, {
  update: jest.fn(async function(values) { Object.assign(this, values); return this; }),
  destroy: jest.fn(async function() { this.deletedAt = new Date(); })
});
const Project = { findOne: jest.fn(async ({ where }) => projectDeleted || where.projectId !== pid ? null : { projectId: pid }) };
const DataFile = {
  findAll: jest.fn(async ({ where }) => [...rows.values()].filter(row => match(row, where))),
  findOne: jest.fn(async options => {
    const row = [...rows.values()].find(row => match(row, options.where));
    if (row && options.lock && lockedRevision) row.metadata.gisRevision = lockedRevision;
    return row;
  }),
  create: jest.fn(async values => { const row = makeRow(values); rows.set(row.fileId, row); return row; })
};
const SpatialLayer = { create: jest.fn(), update: jest.fn(async () => [0]), destroy: jest.fn() };
const sequelize = { transaction: jest.fn(async callback => {
  const snapshot = new Map([...rows].map(([key, row]) => [key, { ...row, metadata: { ...row.metadata } }]));
  try {
    const result = await callback({ LOCK: { UPDATE: 'UPDATE' } });
    if (failCommit) throw new Error('/private/database/password');
    return result;
  } catch (error) { rows.clear(); for (const [key, value] of snapshot) rows.set(key, value); throw error; }
}) };
const collection = (properties = {}) => ({ type: 'FeatureCollection', features: [
  { type: 'Feature', properties, geometry: { type: 'Point', coordinates: [121, 24] } }
] });
const legacyKml = '<kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><Point><coordinates>121,24</coordinates></Point></Placemark></kml>';
const saveVector = jest.fn(async (geojson, outputDir) => {
  if (geojson?.type !== 'FeatureCollection') throw Object.assign(new Error('/private/parser failed'), { status: 422 });
  await fs.mkdir(outputDir, { recursive: true });
  const geojsonPath = path.join(outputDir, 'canonical.geojson');
  const nativePath = path.join(outputDir, 'native.rgis');
  await fs.writeFile(geojsonPath, JSON.stringify(geojson));
  await fs.writeFile(nativePath, 'native');
  return { geojson: structuredClone(geojson), geojsonPath, nativePath, warnings: [] };
});
const importVectors = jest.fn(async (_paths, outputDir) => [await saveVector(collection(), outputDir)]);
const exportVector = jest.fn(async (_source, format, outputDir) => {
  const extension = format === 'shp' ? 'zip' : format;
  const output = path.join(outputDir, `layer.${extension}`);
  await fs.writeFile(output, 'export');
  return { path: output, filename: `layer.${extension}`, mime: 'application/octet-stream' };
});
const inspectRaster = jest.fn(async () => ({ width: 1, height: 1 }));
const run = jest.fn((command, args, _options, callback) => {
  (async () => {
    if (command === 'gdal_translate') await fs.copyFile(args.at(-2), args.at(-1));
    callback(null, command === 'gdalinfo' ? JSON.stringify({ coordinateSystem: { wkt: 'EPSG:3826' }, geoTransform: [0, 1, 0, 0, 0, -1] }) : '', '');
  })().catch(callback);
});
run[Symbol.for('nodejs.util.promisify.custom')] = (...args) => new Promise((resolve, reject) =>
  run(...args, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr })));
jest.unstable_mockModule('node:child_process', () => ({ ...childProcess, execFile: run }));
jest.unstable_mockModule('dotenv', () => ({ default: { config: jest.fn() } }));
jest.unstable_mockModule('../src/config/database.js', () => ({ sequelize }));
jest.unstable_mockModule('../src/models/Project.js', () => ({ Project }));
jest.unstable_mockModule('../src/models/DataFile.js', () => ({ DataFile }));
jest.unstable_mockModule('../src/models/SpatialLayer.js', () => ({ SpatialLayer }));
// Jest 29's ESM resolver also consults its CJS virtual-module registry.
jest.doMock('../src/services/rustgisEngine.js', () => ({}), { virtual: true });
jest.unstable_mockModule('../src/services/rustgisEngine.js', () => ({
  MAX_VECTOR_BYTES: 64 * 1024 * 1024, engineInfo: async () => ({ available: true, path: '/private/bin/rustgis' }),
  saveVector, importVectors, exportVector, inspectRaster,
  geometryFromCoordinates: async () => ({ type: 'Point', coordinates: [121, 24] }),
  measureGeometry: async () => ({ kind: 'length', metres: 10 })
}), { virtual: true });
jest.unstable_mockModule('../src/middleware/privateDataAccess.js', () => ({ requireDataAccount: (req, res, next) => {
  if (!req.headers.authorization) return res.status(401).json({ success: false });
  req.user = { userId: other, role: req.headers.authorization }; next();
} }));
const storage = await import('../src/services/storageService.js');
storage.storageConfig.uploadsRoot = path.join(root, 'uploads');
storage.storageConfig.dataRoot = path.join(root, 'data');
const service = await import('../src/services/gisWorkspaceService.js');
const { default: router, countUploadBytes } = await import('../src/routes/gis.js');
const app = express();
app.use('/api/gis', router);
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const url = `http://127.0.0.1:${server.address().port}/api/gis/${pid}`;
const request = (suffix = '', options = {}) => fetch(url + suffix, {
  ...options, headers: { authorization: 'editor', ...options.headers }
});
const json = (body, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function source(name, content) {
  content ??= /\.(geojson|json)$/i.test(name) ? JSON.stringify(collection()) : '{}';
  const dir = await fs.mkdtemp(path.join(root, 'source-'));
  const filename = path.join(dir, name);
  await fs.writeFile(filename, content);
  return { path: filename, originalname: name, size: Buffer.byteLength(content) };
}
async function gisDirs() { return fs.readdir(path.join(root, 'uploads/data/gis')).catch(() => []); }
beforeEach(async () => {
  rows.clear(); projectDeleted = false; failCommit = false; lockedRevision = undefined;
  jest.clearAllMocks();
  await fs.rm(path.join(root, 'uploads'), { recursive: true, force: true });
});
afterAll(async () => {
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await fs.rm(root, { recursive: true, force: true });
});

test('list scopes nondeleted project/files, includes legacy layers, and never returns absolute paths', async () => {
  const legacy = await source('old.kml');
  // Legacy storage is still inside the configured storage roots.
  await fs.mkdir(storage.storageConfig.uploadsRoot, { recursive: true });
  await fs.copyFile(legacy.path, path.join(storage.storageConfig.uploadsRoot, 'old.kml'));
  rows.set(id, makeRow({ fileId: id, projectId: pid, fileName: 'Old', fileType: 'other', fileExtension: '.kml',
    storagePath: path.join(storage.storageConfig.uploadsRoot, 'old.kml'), originalName: 'old.kml' }));
  rows.set(other, makeRow({ fileId: other, projectId: other, fileType: 'vector' }));
  const response = await request();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ success: true, data: { engine: { name: 'RustGIS', version: '0.9.0', available: true }, layers: [
    { id, name: 'Old', kind: 'vector', revision: 1, color: '#0d9488', storagePath: 'uploads/old.kml', originalName: 'old.kml', editable: true }
  ] } });
  expect(Project.findOne.mock.calls[0][0].where).toEqual({ projectId: pid, deletedAt: null });
  expect(DataFile.findAll.mock.calls[0][0].where).toEqual({ projectId: pid, deletedAt: null });
});

test('tools permit viewer POST measure only, while coordinates and attachment mutations require editor', async () => {
  const options = { ...json({ geometry: collection().features[0].geometry }), headers: { authorization: 'viewer', 'content-type': 'application/json' } };
  const response = await request('/tools/measure', options);
  expect(response.status).toBe(200); expect((await response.json()).data).toEqual({ kind: 'length', metres: 10 });
  expect((await request('/tools/coordinates', options)).status).toBe(403);
  expect((await request(`/layers/${id}/attachments`, options)).status).toBe(403);
  expect((await request('/tools/measure', { ...options, headers: { authorization: '' } })).status).toBe(401);
});

test('attachments are mounted below project and layer scope, and never listed as layers', async () => {
  const layer = await service.createLayer(pid, { name: 'Parent', geojson: collection() }, other);
  const form = new FormData(); form.append('file', new Blob(['x,y\n1,2\n']), 'chart.csv'); form.append('kind', 'chart');
  const response = await request(`/layers/${layer.id}/attachments`, { method: 'POST', body: form });
  expect(response.status).toBe(201);
  const attachment = (await response.json()).data;
  expect(attachment.kind).toBe('chart');
  const listed = await request(`/layers/${layer.id}/attachments`);
  expect((await listed.json()).data.attachments.map(item => item.id)).toEqual([attachment.id]);
  const workspace = await request(); expect((await workspace.json()).data.layers.map(item => item.id)).toEqual([layer.id]);
});

test('create assigns string ProfileIds before native save and maintains SpatialLayer', async () => {
  const result = await service.createLayer(pid, { name: 'Drawn', geojson: collection() }, other);
  expect(result.geojson.features[0].properties.ProfileId).toMatch(/^[\da-f-]{36}$/);
  expect(saveVector.mock.calls[0][0].features[0].properties.ProfileId).toBe(result.geojson.features[0].properties.ProfileId);
  const row = rows.get(result.id);
  expect(row.metadata).toMatchObject({ gisEngine: 'RustGIS', gisRevision: 1, gisNativePath: expect.stringMatching(/^uploads\/data\/gis\//) });
  expect(await fs.readFile(storage.resolveStoragePath(row.metadata.gisNativePath), 'utf8')).toBe('native');
  expect(SpatialLayer.create).toHaveBeenCalledWith(expect.objectContaining({ project_id: pid, source_file_id: result.id, feature_count: 1 }), expect.anything());
});

test('update preserves file identity, ProfileIds and original; commits under project and row locks', async () => {
  const original = await source('original.kml', '<kml/>');
  const [created] = await service.importFiles(pid, [original], other);
  const before = rows.get(created.id);
  const originalPath = before.metadata.original_storage_path;
  const changed = structuredClone(created.geojson);
  changed.features[0].properties.label = 'edited';
  const updated = await service.updateLayer(pid, created.id, { revision: 1, name: 'Updated', geojson: changed });
  expect(updated.id).toBe(created.id);
  expect(updated.revision).toBe(2);
  expect(updated.geojson.features[0].properties.ProfileId).toBe(created.geojson.features[0].properties.ProfileId);
  expect(rows.get(created.id).metadata.original_storage_path).toBe(originalPath);
  expect(await fs.readFile(storage.resolveStoragePath(originalPath), 'utf8')).toBe('<kml/>');
  expect(DataFile.findOne.mock.calls.some(([options]) => options.lock === 'UPDATE' && options.where.projectId === pid)).toBe(true);
  expect(Project.findOne.mock.calls.some(([options]) => options.lock === 'UPDATE')).toBe(true);
});

test('layer color persists with revision and rejects untrusted CSS values', async () => {
  const created = await service.createLayer(pid, { name: 'Color', geojson: collection() }, other);
  const updated = await service.updateLayer(pid, created.id, { revision: 1, name: 'Color', geojson: created.geojson, color: '#B95142' });
  expect(updated.color).toBe('#b95142');
  expect(rows.get(created.id).metadata.layer_color).toBe('#b95142');
  expect((await service.listWorkspace(pid)).layers[0].color).toBe('#b95142');
  const retained = await service.updateLayer(pid, created.id, { revision: 2, name: 'Renamed', geojson: created.geojson });
  expect(retained.color).toBe('#b95142');
  for (const color of ['red', '#fff', 'url(https://bad)', null, {}, '#123456;']) {
    await expect(service.updateLayer(pid, created.id, { revision: 3, name: 'Color', geojson: created.geojson, color })).rejects.toMatchObject({ status: 400 });
  }
});

test('a revision changing during preparation rejects 409 and cleans prepared files without replacing originals', async () => {
  const created = await service.createLayer(pid, { name: 'First', geojson: collection() }, other);
  const beforeDirs = await gisDirs();
  const oldPath = rows.get(created.id).storagePath;
  lockedRevision = 2;
  await expect(service.updateLayer(pid, created.id, { revision: 1, name: 'Stale', geojson: created.geojson })).rejects.toMatchObject({ status: 409 });
  expect(rows.get(created.id).storagePath).toBe(oldPath);
  expect(await gisDirs()).toEqual(beforeDirs);
  expect(await fs.readFile(storage.resolveStoragePath(oldPath), 'utf8')).toContain('FeatureCollection');
  for (const [, dir] of saveVector.mock.calls) expect(await fs.stat(dir).catch(() => null)).toBeNull();
});

test('failed commit removes newly published outputs and leaves no rows', async () => {
  failCommit = true;
  await expect(service.createLayer(pid, { name: 'Rollback', geojson: collection() }, other)).rejects.toThrow();
  expect(rows.size).toBe(0);
  expect(await gisDirs()).toEqual([]);
  for (const [, dir] of saveVector.mock.calls) expect(await fs.stat(dir).catch(() => null)).toBeNull();
});

test('legacy vector GET normalizes in private temp without any database writes or persistent files', async () => {
  await fs.mkdir(storage.storageConfig.uploadsRoot, { recursive: true });
  const oldPath = path.join(storage.storageConfig.uploadsRoot, 'old.kml');
  await fs.writeFile(oldPath, legacyKml);
  const row = makeRow({ fileId: id, projectId: pid, fileType: 'other', fileExtension: '.kml', storagePath: oldPath, fileName: 'Old', originalName: 'old.kml' });
  rows.set(id, row);
  // Read-only accounts must work even if transactions/writes would fail.
  failCommit = true;
  const first = await service.getLayer(pid, id);
  const second = await service.getLayer(pid, id);
  expect(first.id).toBe(id);
  expect(first.geojson).toEqual(second.geojson);
  expect(importVectors).not.toHaveBeenCalled();
  expect(row.storagePath).toBe(oldPath);
  expect(row.metadata).toBeUndefined();
  expect(row.update).not.toHaveBeenCalled();
  expect(DataFile.create).not.toHaveBeenCalled();
  expect(SpatialLayer.create).not.toHaveBeenCalled();
  expect(SpatialLayer.update).not.toHaveBeenCalled();
  expect(sequelize.transaction).not.toHaveBeenCalled();
  expect(await gisDirs()).toEqual([]);
  for (const [, directory] of saveVector.mock.calls) expect(await fs.stat(directory).catch(() => null)).toBeNull();
  expect(await fs.readFile(oldPath, 'utf8')).toBe(legacyKml);
  expect(first.revision).toBe(1);
});

test('loose shapefile grouping keeps companions together, normalizes case and preserves originals', async () => {
  const files = await Promise.all(['roads.SHP', 'ROADS.dbf', 'roads.shx', 'roads.prj', 'roads.cpg'].map(name => source(name)));
  const [created] = await service.importFiles(pid, files, other);
  const primary = importVectors.mock.calls[0][0][0];
  expect(primary).toMatch(/roads\.shp$/);
  // Import inspects the same-folder companions while the staging folder exists.
  const row = rows.get(created.id);
  const originals = path.dirname(storage.resolveStoragePath(row.metadata.original_storage_path));
  expect((await fs.readdir(originals)).sort()).toEqual(['roads.cpg', 'roads.dbf', 'roads.prj', 'roads.shp', 'roads.shx']);
});

test('import rejects duplicate/traversal names, orphan companions and oversized vectors before native parsing', async () => {
  const file = await source('roads.shp');
  for (const files of [
    [file, { ...file, originalname: 'ROADS.SHP' }], [{ ...file, originalname: '../roads.shp' }],
    [{ ...file, originalname: 'roads.dbf' }]
  ]) await expect(service.importFiles(pid, files, other)).rejects.toMatchObject({ status: 400 });
  await fs.truncate(file.path, 64 * 1024 * 1024 + 1);
  await expect(service.importFiles(pid, [file], other)).rejects.toMatchObject({ status: 413 });
  expect(importVectors).not.toHaveBeenCalled();
  expect(await gisDirs()).toEqual([]);
});

test('raster import uses native inspection and GDAL COG, retains original with checksum', async () => {
  const file = await source('map.tif', 'II\x2a\0test');
  const [created] = await service.importFiles(pid, [file], other);
  expect(created).toMatchObject({ kind: 'raster', editable: false });
  expect(inspectRaster).toHaveBeenCalledTimes(1);
  expect(run.mock.calls.map(call => call[0])).toEqual(expect.arrayContaining(['gdalinfo', 'gdal_translate']));
  const row = rows.get(created.id);
  expect(row.metadata.original_file_hash).toMatch(/^[\da-f]{64}$/);
  expect(await fs.readFile(storage.resolveStoragePath(row.metadata.original_storage_path))).toEqual(await fs.readFile(file.path));
});

test('export cleans temporary native output, original raster export does not remove original', async () => {
  const created = await service.createLayer(pid, { name: 'Export', geojson: collection() }, other);
  const output = await service.exportLayer(pid, created.id, 'shp');
  expect(await fs.readFile(output.path, 'utf8')).toBe('export');
  await output.cleanup();
  expect(await fs.stat(output.path).catch(() => null)).toBeNull();
});

test('delete soft-deletes file and scoped SpatialLayer without deleting bytes', async () => {
  const created = await service.createLayer(pid, { name: 'Delete', geojson: collection() }, other);
  const oldPath = rows.get(created.id).storagePath;
  await service.deleteLayer(pid, created.id);
  expect(rows.get(created.id).deletedAt).toBeInstanceOf(Date);
  expect(SpatialLayer.destroy).toHaveBeenCalledWith(expect.objectContaining({ where: { project_id: pid, source_file_id: created.id }, transaction: expect.anything() }));
  expect(await fs.stat(storage.resolveStoragePath(oldPath))).toBeTruthy();
});

test('routes enforce auth, write roles, UUIDs, project isolation and deleted project visibility', async () => {
  expect((await request('', { headers: { authorization: '' } })).status).toBe(401);
  expect((await request('/layers', { ...json({}), headers: { authorization: 'viewer' } })).status).toBe(403);
  expect((await request('/layers/not-a-uuid')).status).toBe(400);
  rows.set(id, makeRow({ fileId: id, projectId: other, fileType: 'vector' }));
  expect((await request(`/layers/${id}`)).status).toBe(404);
  projectDeleted = true;
  expect((await request()).status).toBe(404);
});

test('route import uses files field, rejects traversal/duplicates, and hides engine/database error paths', async () => {
  const form = new FormData();
  form.append('files', new Blob(['{}']), '../secret.geojson');
  const bad = await request('/import', { method: 'POST', body: form });
  expect(bad.status).toBe(400);
  const invalid = await request('/layers', json({ name: 'Bad', geojson: { type: 'bad' } }));
  expect(invalid.status).toBe(422);
  expect(await invalid.text()).not.toContain('/private/');
  failCommit = true;
  const failed = await request('/layers', json({ name: 'Fail', geojson: collection() }));
  expect(failed.status).toBe(500);
  expect(await failed.text()).not.toContain('/private/');
  expect(failed.headers.get('cache-control')).toContain('no-store');
});

test('multipart accepts exactly twenty files and cleans its private upload stage', async () => {
  const form = new FormData();
  for (let index = 0; index < 20; index++) form.append('files', new Blob([JSON.stringify(collection())]), `layer-${index}.geojson`);
  const response = await request('/import', { method: 'POST', body: form });
  expect(response.status).toBe(201);
  expect((await response.json()).data.layers).toHaveLength(20);
  const groups = importVectors.mock.calls.map(([paths]) => paths[0]);
  for (const filename of groups) expect(await fs.stat(filename).catch(() => null)).toBeNull();
  expect(groups.every(filename => !filename.startsWith(storage.storageConfig.uploadsRoot))).toBe(true);
});

test.each(['../roads.geojson', 'C:\\roads.geojson', 'roads%2f.geojson'])('multipart rejects unsafe path %s', async name => {
  const form = new FormData(); form.append('files', new Blob(['{}']), name);
  expect((await request('/import', { method: 'POST', body: form })).status).toBe(400);
  expect(importVectors).not.toHaveBeenCalled();
});

test('multipart rejects duplicate names, wrong field, extra fields and twenty-one files', async () => {
  for (const type of ['duplicate', 'wrong-field', 'extra-field', 'too-many']) {
    const form = new FormData();
    const count = type === 'too-many' ? 21 : type === 'duplicate' ? 2 : 1;
    for (let index = 0; index < count; index++) {
      form.append(type === 'wrong-field' ? 'file' : 'files', new Blob(['{}']), type === 'duplicate' ? 'same.geojson' : `${index}.geojson`);
    }
    if (type === 'extra-field') form.append('projectId', other);
    const response = await request('/import', { method: 'POST', body: form });
    expect(response.status).toBe(400);
  }
  expect(importVectors).not.toHaveBeenCalled();
});

test('upload and parsing failures leave no private upload/work directories', async () => {
  const before = (await fs.readdir(os.tmpdir())).filter(name => /^geoport-gis-(upload|work)-/.test(name)).sort();
  importVectors.mockRejectedValueOnce(Object.assign(new Error('/private/native-error'), { status: 422 }));
  const form = new FormData(); form.append('files', new Blob([JSON.stringify(collection())]), 'bad.geojson');
  const response = await request('/import', { method: 'POST', body: form });
  expect(response.status).toBe(422);
  expect(await response.text()).not.toContain('/private');
  const duplicate = new FormData();
  duplicate.append('files', new Blob(['{}']), 'same.geojson'); duplicate.append('files', new Blob(['{}']), 'same.geojson');
  expect((await request('/import', { method: 'POST', body: duplicate })).status).toBe(400);
  const after = (await fs.readdir(os.tmpdir())).filter(name => /^geoport-gis-(upload|work)-/.test(name)).sort();
  expect(after).toEqual(before);
  expect(await gisDirs()).toEqual([]);
});

test('batch transaction failure removes all outputs and retains caller-owned source files', async () => {
  const files = await Promise.all(['first.kml', 'second.geojson'].map(name => source(name)));
  failCommit = true;
  await expect(service.importFiles(pid, files, other)).rejects.toThrow();
  expect(rows.size).toBe(0);
  expect(await gisDirs()).toEqual([]);
  for (const file of files) expect(await fs.readFile(file.path, 'utf8')).toBe(file.originalname.endsWith('.geojson') ? JSON.stringify(collection()) : '{}');
});

test('failed update commit preserves the prior canonical file, revision and original bytes', async () => {
  const [created] = await service.importFiles(pid, [await source('original.kml', '<kml/>')], other);
  const originalRow = { ...rows.get(created.id) };
  const beforeDirs = await gisDirs();
  failCommit = true;
  await expect(service.updateLayer(pid, created.id, { revision: 1, name: 'Fail', geojson: created.geojson })).rejects.toThrow();
  expect(rows.get(created.id).storagePath).toBe(originalRow.storagePath);
  expect(rows.get(created.id).metadata.gisRevision).toBe(1);
  expect(await gisDirs()).toEqual(beforeDirs);
  expect(await fs.readFile(storage.resolveStoragePath(originalRow.metadata.original_storage_path), 'utf8')).toBe('<kml/>');
});

test('ProfileIds are strings, existing IDs survive updates, duplicates and empty IDs are rejected', async () => {
  const created = await service.createLayer(pid, { name: 'IDs', geojson: collection({ ProfileId: 42 }) }, other);
  expect(created.geojson.features[0].properties.ProfileId).toBe('42');
  const duplicate = collection({ ProfileId: 'same' }); duplicate.features.push(structuredClone(duplicate.features[0]));
  for (const geojson of [duplicate, collection({ ProfileId: '' }), collection({ ProfileId: {} })]) {
    await expect(service.createLayer(pid, { name: 'Invalid', geojson }, other)).rejects.toMatchObject({ status: 422 });
  }
});

test('malformed JSON and invalid names/revisions are rejected without publishing files', async () => {
  const malformed = await request('/layers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
  expect(malformed.status).toBe(400);
  expect(await malformed.text()).not.toContain('SyntaxError');
  await expect(service.createLayer(pid, { name: ' ', geojson: collection() }, other)).rejects.toMatchObject({ status: 400 });
  const created = await service.createLayer(pid, { name: 'Valid', geojson: collection() }, other);
  for (const revision of [0, '1', -1, 1.5, null]) await expect(service.updateLayer(pid, created.id, {
    revision, name: 'Bad', geojson: collection()
  })).rejects.toMatchObject({ status: 400 });
});

test('deleted project during preparation prevents publish and cleans all prepared files', async () => {
  saveVector.mockImplementationOnce(async (geojson, outputDir) => {
    projectDeleted = true;
    return saveVector.getMockImplementation()(geojson, outputDir);
  });
  await expect(service.createLayer(pid, { name: 'Deleted', geojson: collection() }, other)).rejects.toMatchObject({ status: 404 });
  expect(await gisDirs()).toEqual([]);
  expect(rows.size).toBe(0);
});

test('raster original export is exact and cleanup never removes its source', async () => {
  const file = await source('exact.tif', 'II\x2a\0test');
  const [created] = await service.importFiles(pid, [file], other);
  const exported = await service.exportLayer(pid, created.id, 'original');
  expect(exported.filename).toBe('exact.tif');
  await exported.cleanup();
  expect(await fs.readFile(exported.path)).toEqual(await fs.readFile(file.path));
  await expect(service.exportLayer(pid, created.id, 'kml')).rejects.toMatchObject({ status: 422 });
  await expect(service.updateLayer(pid, created.id, { name: 'No', revision: 1, geojson: collection() })).rejects.toMatchObject({ status: 422 });
});

test('missing GDAL rejects raster with 503 and leaves no persistent outputs', async () => {
  run.mockImplementationOnce((_command, _args, _options, callback) => callback(Object.assign(new Error('/private/gdal missing'), { code: 'ENOENT' })));
  await expect(service.importFiles(pid, [await source('missing.tif', 'II\x2a\0test')], other)).rejects.toMatchObject({ status: 503 });
  expect(await gisDirs()).toEqual([]);
});

test('attachment route streams native export and removes temporary file on completion', async () => {
  const created = await service.createLayer(pid, { name: 'Download', geojson: collection() }, other);
  const response = await request(`/layers/${created.id}/export?format=kml`);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-disposition')).toContain('attachment;');
  expect(await response.text()).toBe('export');
  const directory = exportVector.mock.calls[0][2];
  // The response completion hook removes the temporary directory asynchronously.
  for (let attempt = 0; attempt < 20 && await fs.stat(directory).catch(() => null); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  expect(await fs.stat(directory).catch(() => null)).toBeNull();
});

test('native feature reordering preserves identities and is accepted', async () => {
  const data = collection({ ProfileId: 'one' });
  data.features.push(collection({ ProfileId: 'two' }).features[0]);
  saveVector.mockImplementationOnce(async (geojson, outputDir) => {
    const output = await saveVector.getMockImplementation()(geojson, outputDir);
    output.geojson.features.reverse();
    await fs.writeFile(output.geojsonPath, JSON.stringify(output.geojson));
    return output;
  });
  const created = await service.createLayer(pid, { name: 'Reordered', geojson: data }, other);
  expect(created.geojson.features.map(feature => feature.properties.ProfileId)).toEqual(['two', 'one']);
});

test('native output dropping identities is rejected and staged files are cleaned', async () => {
  saveVector.mockImplementationOnce(async (geojson, outputDir) => {
    const output = await saveVector.getMockImplementation()(geojson, outputDir);
    delete output.geojson.features[0].properties.ProfileId;
    return output;
  });
  await expect(service.createLayer(pid, { name: 'Lossy', geojson: collection() }, other)).rejects.toMatchObject({ status: 422 });
  const directory = saveVector.mock.calls[0][1];
  expect(await fs.stat(directory).catch(() => null)).toBeNull();
  expect(await gisDirs()).toEqual([]);
});

test('vector size limit is enforced during multipart streaming, before native parsing', async () => {
  const form = new FormData();
  form.append('files', new Blob([new Uint8Array(64 * 1024 * 1024 + 1)]), 'oversized.geojson');
  expect((await request('/import', { method: 'POST', body: form })).status).toBe(413);
  expect(importVectors).not.toHaveBeenCalled();
});

test('failed native export removes its staging directory and rejects unsupported formats before processing', async () => {
  const created = await service.createLayer(pid, { name: 'Bad export', geojson: collection() }, other);
  exportVector.mockImplementationOnce(async (_source, _format, directory) => {
    await fs.writeFile(path.join(directory, 'partial'), 'partial');
    throw Object.assign(new Error('/private/export error'), { status: 422 });
  });
  await expect(service.exportLayer(pid, created.id, 'kml')).rejects.toMatchObject({ status: 422 });
  const directory = exportVector.mock.calls[0][2];
  expect(await fs.stat(directory).catch(() => null)).toBeNull();
  await expect(service.exportLayer(pid, created.id, '../original')).rejects.toMatchObject({ status: 400 });
});

test('long display names still produce a database-safe original filename', async () => {
  const created = await service.createLayer(pid, { name: 'a'.repeat(255), geojson: collection() }, other);
  expect(rows.get(created.id).originalName.length).toBeLessThanOrEqual(255);
});

test('HTTP create/get/update/conflict/delete retains IDs and uses the documented response envelopes', async () => {
  const create = await request('/layers', json({ name: 'HTTP', geojson: collection({ ProfileId: 'photo-link' }) }));
  expect(create.status).toBe(201);
  const { data: created } = await create.json();
  const get = await request(`/layers/${created.id}`);
  expect((await get.json()).data.geojson).toEqual(created.geojson);
  const payload = { revision: 1, name: 'Renamed', geojson: created.geojson };
  const put = await request(`/layers/${created.id}`, json(payload, 'PUT'));
  expect(put.status).toBe(200);
  expect((await put.json()).data).toMatchObject({ id: created.id, revision: 2, name: 'Renamed' });
  expect((await request(`/layers/${created.id}`, json(payload, 'PUT'))).status).toBe(409);
  expect((await request(`/layers/${created.id}`, { method: 'DELETE', headers: { authorization: 'viewer' } })).status).toBe(403);
  expect((await request(`/layers/${created.id}`, { method: 'DELETE' })).status).toBe(200);
  expect((await request(`/layers/${created.id}`)).status).toBe(404);
});

async function legacyRow(extension = '.kml', content = legacyKml) {
  await fs.mkdir(storage.storageConfig.uploadsRoot, { recursive: true });
  const storagePath = path.join(storage.storageConfig.uploadsRoot, `legacy${extension}`);
  await fs.writeFile(storagePath, content);
  const row = makeRow({ fileId: id, projectId: pid, fileType: 'vector', fileExtension: extension,
    storagePath, fileName: 'Legacy', originalName: `legacy${extension}` });
  rows.set(id, row);
  return row;
}

test('legacy identity preserves ProfileId, getFeatureId aliases and deterministic missing IDs across reads/exports', async () => {
  const data = { type: 'FeatureCollection', features: [
    collection({ ProfileId: 'existing-photo', Id: 'other-id' }).features[0],
    collection({ ProfileId: 42 }).features[0], collection({ Id: 'Id-photo' }).features[0],
    collection({ ID: 'ID-photo' }).features[0], collection({ fid: 0 }).features[0],
    collection({ id: 'id-photo' }).features[0], { ...collection().features[0], id: 'top-level-photo' },
    collection().features[0]
  ] };
  const row = await legacyRow('.geojson', JSON.stringify(data));
  const first = await service.getLayer(pid, id);
  const second = await service.getLayer(pid, id);
  const ids = first.geojson.features.map(feature => feature.properties.ProfileId);
  expect(ids.slice(0, 7)).toEqual(['other-id', '42', 'Id-photo', 'ID-photo', '0', 'id-photo', 'top-level-photo']);
  expect(ids[7]).toBe('7');
  expect(second.geojson.features.map(feature => feature.properties.ProfileId)).toEqual(ids);
  let exportedData;
  exportVector.mockImplementationOnce(async (source, format, directory) => {
    exportedData = JSON.parse(await fs.readFile(source, 'utf8'));
    return exportVector.getMockImplementation()(source, format, directory);
  });
  const exported = await service.exportLayer(pid, id, 'geojson');
  expect(exportedData.features.map(feature => feature.properties.ProfileId)).toEqual(ids);
  await exported.cleanup();
  expect(row.update).not.toHaveBeenCalled();
  expect(sequelize.transaction).not.toHaveBeenCalled();
  for (const [, directory] of saveVector.mock.calls) expect(await fs.stat(directory).catch(() => null)).toBeNull();
});

test('viewer list/get/native export never mutate legacy database state and clean private output', async () => {
  const row = await legacyRow();
  failCommit = true;
  const viewer = { headers: { authorization: 'viewer' } };
  expect((await request('', viewer)).status).toBe(200);
  const get = await request(`/layers/${id}`, viewer);
  expect(get.status).toBe(200);
  expect((await get.json()).data.storagePath).toBe('uploads/legacy.kml');
  const response = await request(`/layers/${id}/export?format=shp`, viewer);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('application/zip');
  await response.arrayBuffer();
  const directory = exportVector.mock.calls[0][2];
  for (let attempt = 0; attempt < 20 && await fs.stat(directory).catch(() => null); attempt++) await new Promise(resolve => setTimeout(resolve, 5));
  expect(await fs.stat(directory).catch(() => null)).toBeNull();
  expect(row.update).not.toHaveBeenCalled();
  expect(row.destroy).not.toHaveBeenCalled();
  expect(DataFile.create).not.toHaveBeenCalled();
  expect(SpatialLayer.create).not.toHaveBeenCalled();
  expect(SpatialLayer.update).not.toHaveBeenCalled();
  expect(SpatialLayer.destroy).not.toHaveBeenCalled();
  expect(sequelize.transaction).not.toHaveBeenCalled();
  expect(await gisDirs()).toEqual([]);
});

test('legacy read/native-export failures clean conversion and export temporary files without writes', async () => {
  const row = await legacyRow();
  saveVector.mockImplementationOnce(async (_data, directory) => {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'partial'), 'partial');
    throw Object.assign(new Error('native failure'), { status: 422 });
  });
  await expect(service.getLayer(pid, id)).rejects.toMatchObject({ status: 422 });
  exportVector.mockRejectedValueOnce(Object.assign(new Error('native export failure'), { status: 422 }));
  await expect(service.exportLayer(pid, id, 'shp')).rejects.toMatchObject({ status: 422 });
  for (const [, directory] of saveVector.mock.calls) expect(await fs.stat(directory).catch(() => null)).toBeNull();
  expect(row.update).not.toHaveBeenCalled();
  expect(sequelize.transaction).not.toHaveBeenCalled();
});

test('loose SHP original export fails descriptively instead of returning a nonportable primary file', async () => {
  const files = await Promise.all(['roads.shp', 'roads.dbf', 'roads.shx', 'roads.prj'].map(name => source(name)));
  const [created] = await service.importFiles(pid, files, other);
  await expect(service.exportLayer(pid, created.id, 'original')).rejects.toMatchObject({ status: 422, code: 'GIS_ORIGINAL_SHP_REQUIRES_ZIP' });
  const response = await request(`/layers/${created.id}/export?format=original`, { headers: { authorization: 'viewer' } });
  expect(response.status).toBe(422);
  expect((await response.json()).message).toMatch(/配套.*SHP.*ZIP/i);
  const output = await service.exportLayer(pid, created.id, 'shp');
  expect(output.mime).toBe('application/zip');
  expect(output.filename).toBe('layer.zip');
  await output.cleanup();
});

test('legacy loose SHP original export is rejected too', async () => {
  const row = await legacyRow('.SHP');
  await expect(service.exportLayer(pid, id, 'original')).rejects.toMatchObject({ status: 422, code: 'GIS_ORIGINAL_SHP_REQUIRES_ZIP' });
  expect(row.update).not.toHaveBeenCalled();
});

test.each(['collection', 'mixed', 'empty', 'null'])('SpatialLayer %s geometry uses schema enum Collection', async kind => {
  const data = collection();
  if (kind === 'collection') data.features[0].geometry = { type: 'GeometryCollection', geometries: [data.features[0].geometry] };
  if (kind === 'mixed') data.features.push({ ...collection().features[0], geometry: { type: 'LineString', coordinates: [[121, 24], [122, 25]] } });
  if (kind === 'empty') data.features = [];
  if (kind === 'null') data.features[0].geometry = null;
  await service.createLayer(pid, { name: kind, geojson: data }, other);
  expect(SpatialLayer.create).toHaveBeenCalledWith(expect.objectContaining({ geometry_type: 'Collection' }), expect.anything());
});

test('only explicit PUT persists a legacy conversion and preserves the read-time feature/photo identity', async () => {
  const row = await legacyRow();
  const first = await service.getLayer(pid, id);
  expect(row.update).not.toHaveBeenCalled();
  expect(row.metadata).toBeUndefined();
  const updated = await service.updateLayer(pid, id, { revision: 1, name: 'Saved', geojson: first.geojson });
  expect(updated.id).toBe(id);
  expect(updated.revision).toBe(2);
  expect(updated.geojson.features[0].properties.ProfileId).toBe(first.geojson.features[0].properties.ProfileId);
  expect(row.metadata).toMatchObject({ gisEngine: 'RustGIS', original_storage_path: 'uploads/legacy.kml', gisRevision: 2 });
  const savedPath = row.storagePath;
  const later = await service.getLayer(pid, id);
  expect(later.geojson).toEqual(updated.geojson);
  expect(row.storagePath).toBe(savedPath);
  expect(row.update).toHaveBeenCalledTimes(1);
  expect(importVectors).not.toHaveBeenCalled();
  expect(await fs.readFile(storage.resolveStoragePath(row.metadata.original_storage_path), 'utf8')).toBe(legacyKml);
});

test('legacy missing IDs use the old zero-based feature index within each DataFile photo namespace', async () => {
  const row = await legacyRow();
  rows.set(other, makeRow({ ...row, fileId: other }));
  const first = await service.getLayer(pid, id);
  const second = await service.getLayer(pid, other);
  expect(first.geojson.features[0].properties.ProfileId).toBe('0');
  expect(second.geojson.features[0].properties.ProfileId).toBe('0');
  expect(sequelize.transaction).not.toHaveBeenCalled();
});

test('multipart aggregate byte counter allows exactly 512 MB and rejects the next byte across files', () => {
  const req = {};
  expect(typeof countUploadBytes).toBe('function');
  countUploadBytes(req, 256 * 1024 * 1024);
  countUploadBytes(req, 256 * 1024 * 1024);
  expect(req.gisUploadBytes).toBe(512 * 1024 * 1024);
  expect(() => countUploadBytes(req, 1)).toThrow(expect.objectContaining({ status: 413 }));
});

test('native export warnings reach safe, cross-origin readable attachment headers', async () => {
  const created = await service.createLayer(pid, { name: 'Warnings', geojson: collection() }, other);
  const warnings = ['SHP 欄位名稱已依格式限制縮短為 10 bytes；完整欄位請另匯出 GeoJSON。'];
  for (let call = 0; call < 2; call++) exportVector.mockImplementationOnce(async (source, format, directory) => ({
    ...await exportVector.getMockImplementation()(source, format, directory), warnings,
    filename: 'unsafe\r\nX-Bad: value.zip'
  }));
  const exported = await service.exportLayer(pid, created.id, 'shp');
  expect(exported.warnings).toEqual(warnings);
  await exported.cleanup();
  const response = await request(`/layers/${created.id}/export?format=shp`, { headers: { origin: 'http://localhost:5176' } });
  expect(response.status).toBe(200);
  expect(decodeURIComponent(response.headers.get('x-geoport-warning'))).toBe(warnings.join('; '));
  expect(response.headers.get('access-control-expose-headers')).toMatch(/X-GeoPort-Warning/i);
  expect(response.headers.get('access-control-expose-headers')).toMatch(/Content-Disposition/i);
  expect(response.headers.get('content-disposition')).toContain('attachment');
  expect(response.headers.get('x-bad')).toBeNull();
  await response.arrayBuffer();
});

test('GIS validation errors provide readable Chinese without exposing internal details', async () => {
  const response = await request('/layers', json({ name: 'Bad', geojson: { type: 'invalid' } }));
  expect(response.status).toBe(422);
  const body = await response.json();
  expect(body.message).toMatch(/[\u4e00-\u9fff]/);
  expect(body.message).not.toContain('/private');
});

test('legacy crs-less GeoJSON carries known row SRID and old top-level IDs into the native save', async () => {
  const data = collection(); data.features[0].id = 'old-photo-id'; data.features[0].geometry.coordinates = [250000, 2700000];
  const row = await legacyRow('.geojson', JSON.stringify(data)); row.srid = 3826;
  const result = await service.getLayer(pid, id);
  expect(saveVector.mock.calls[0][0]).toMatchObject({ crs: { properties: { name: 'EPSG:3826' } } });
  expect(saveVector.mock.calls[0][0].features[0].properties.ProfileId).toBe('old-photo-id');
  expect(result.geojson.features[0].properties.ProfileId).toBe('old-photo-id');
  expect(await fs.readFile(row.storagePath, 'utf8')).toBe(JSON.stringify(data));
});

test('new GeoJSON import stamps source feature IDs before the first native invocation', async () => {
  const data = collection(); data.features[0].id = 'source-feature-id';
  const file = await source('identity.geojson', JSON.stringify(data));
  let supplied;
  importVectors.mockImplementationOnce(async ([inputPath], directory) => {
    supplied = JSON.parse(await fs.readFile(inputPath, 'utf8'));
    const normalized = structuredClone(supplied); normalized.features[0].id = 1;
    return [await saveVector(normalized, directory)];
  });
  const [created] = await service.importFiles(pid, [file], other);
  expect(supplied.features[0].properties.ProfileId).toBe('source-feature-id');
  expect(created.geojson.features[0].properties.ProfileId).toBe('source-feature-id');
  expect(await fs.readFile(file.path, 'utf8')).toBe(JSON.stringify(data));
});

test('raster published filename meets existing TiTiler COG detection contract', async () => {
  const [created] = await service.importFiles(pid, [await source('map.tif', 'II\x2a\0test')], other);
  expect(created.storagePath).toMatch(/_cog\.tif$/);
});

test('whole raster pipeline admits two active and eight waiting operations, then rejects excess work', async () => {
  expect(typeof service.withRasterSlot).toBe('function');
  let active = 0, peak = 0;
  const unblock = [];
  const work = () => new Promise(resolve => {
    active++; peak = Math.max(peak, active);
    unblock.push(() => { active--; resolve(); });
  });
  const tasks = Array.from({ length: 10 }, () => service.withRasterSlot(work));
  await expect(service.withRasterSlot(work)).rejects.toMatchObject({ status: 503 });
  expect(active).toBe(2);
  for (let index = 0; index < 10; index++) { unblock[index](); await Promise.resolve(); await Promise.resolve(); }
  await Promise.all(tasks);
  expect(peak).toBe(2);
  await expect(service.withRasterSlot(async () => { throw new Error('released'); })).rejects.toThrow('released');
  await expect(service.withRasterSlot(async () => 'ready')).resolves.toBe('ready');
});

test('new imported conflicting Id/ProfileId adopts map photo identity before native code and leaves other aliases intact', async () => {
  const data = collection({ Id: 'map-photo', ProfileId: 'other-profile', ID: 'upper-id', id: 'lower-id' });
  let supplied;
  importVectors.mockImplementationOnce(async ([source], directory) => {
    supplied = JSON.parse(await fs.readFile(source, 'utf8'));
    return [await saveVector(supplied, directory)];
  });
  const [layer] = await service.importFiles(pid, [await source('conflict.geojson', JSON.stringify(data))], other);
  expect(supplied.features[0].properties.ProfileId).toBe('map-photo');
  expect(layer.geojson.features[0].properties).toMatchObject({ Id: 'map-photo', ProfileId: 'map-photo', ID: 'upper-id', id: 'lower-id' });
});

test('canonical edits cannot fork the existing map/photo identity by introducing a conflicting Id', async () => {
  const layer = await service.createLayer(pid, { name: 'Stable', geojson: collection({ Id: 'saved', ProfileId: 'saved' }) }, other);
  const input = structuredClone(layer.geojson); input.features[0].properties.Id = 'changed';
  await expect(service.updateLayer(pid, layer.id, { revision: 1, name: 'Changed', geojson: input })).rejects.toMatchObject({ status: 422 });
  expect(rows.get(layer.id).metadata.gisRevision).toBe(1);
  const loaded = await service.getLayer(pid, layer.id);
  expect(loaded.geojson.features[0].properties.ProfileId).toBe('saved');
});

test('new KML import without source identity receives a UUID instead of a native-generated top-level id', async () => {
  importVectors.mockImplementationOnce(async (_source, directory) => {
    const input = collection(); input.features[0].id = 1;
    return [await saveVector(input, directory)];
  });
  const [layer] = await service.importFiles(pid, [await source('no-identity.kml', legacyKml)], other);
  expect(layer.geojson.features[0].properties.ProfileId).toMatch(/^[\da-f-]{36}$/);
});

const duplicatePhotos = () => ({ type: 'FeatureCollection', features: [
  collection({ Id: 0, ProfileId: 0, label: 'First' }).features[0],
  { ...collection({ Id: 0, ProfileId: 0, label: 'Second' }).features[0], geometry: { type: 'Point', coordinates: [121.01, 24.01] } }
] });
const editorIds = geojson => geojson.features.map(feature => feature.properties.__geoport_uid ?? feature.properties.ProfileId);
const withEditorIds = () => {
  const data = duplicatePhotos();
  data.features.forEach((feature, index) => { feature.properties.__geoport_uid = `editor-${index}`; });
  return data;
};

test('legacy Id=0 duplicates get deterministic editor UIDs without changing photo keys, source bytes or database', async () => {
  const data = duplicatePhotos();
  data.features.forEach((feature, index) => { feature.geometry.coordinates = [250000 + index * 10, 2700000]; });
  const content = JSON.stringify(data);
  const row = await legacyRow('.geojson', content); row.srid = 3826;
  const first = await service.getLayer(pid, id);
  const second = await service.getLayer(pid, id);
  const uids = editorIds(first.geojson);
  expect(new Set(uids).size).toBe(2);
  expect(uids.every(uid => /^[\da-f]{64}$/.test(uid))).toBe(true);
  expect(editorIds(second.geojson)).toEqual(uids);
  expect(first.geojson.features.map(feature => feature.properties.Id)).toEqual([0, 0]);
  expect(first.geojson.features.map(feature => feature.properties.ProfileId)).toEqual(['0', '0']);
  expect(first.geojson.features.map(feature => `${first.id}:${feature.properties.ProfileId}`)).toEqual([`${id}:0`, `${id}:0`]);
  expect(saveVector.mock.calls[0][0].crs.properties.name).toBe('EPSG:3826');
  expect(await fs.readFile(row.storagePath, 'utf8')).toBe(content);
  expect(row.metadata).toBeUndefined();
  expect(row.update).not.toHaveBeenCalled();
  expect(DataFile.create).not.toHaveBeenCalled();
  expect(SpatialLayer.create).not.toHaveBeenCalled();
  expect(sequelize.transaction).not.toHaveBeenCalled();
  rows.set(other, makeRow({ ...row, fileId: other }));
  expect(editorIds((await service.getLayer(pid, other)).geojson)).not.toEqual(uids);
  for (const [, directory] of saveVector.mock.calls) expect(await fs.stat(directory).catch(() => null)).toBeNull();
});

test('legacy UID allocation only adds keys to repeated photo identities', async () => {
  const data = duplicatePhotos();
  data.features.push(collection({ Id: 9, ProfileId: 9 }).features[0]);
  await legacyRow('.geojson', JSON.stringify(data));
  const result = await service.getLayer(pid, id);
  expect(result.geojson.features.slice(0, 2).every(feature => Boolean(feature.properties.__geoport_uid))).toBe(true);
  expect(result.geojson.features[2].properties.__geoport_uid).toBeUndefined();
  expect(result.geojson.features[2].properties.ProfileId).toBe('9');
});

test('canonical create/update preserve duplicate photo IDs and distinct editor UIDs through reorder and undo-like saves', async () => {
  const layer = await service.createLayer(pid, { name: 'Repeated photos', geojson: withEditorIds() }, other);
  const changed = structuredClone(layer.geojson);
  changed.features.reverse(); changed.features[0].properties.label = 'Edited';
  const updated = await service.updateLayer(pid, layer.id, { revision: 1, name: 'Edited', geojson: changed });
  expect(editorIds(updated.geojson)).toEqual(['editor-1', 'editor-0']);
  expect(updated.geojson.features.map(feature => feature.properties.ProfileId)).toEqual(['0', '0']);
  const restored = await service.updateLayer(pid, layer.id, { revision: 2, name: 'Restored', geojson: layer.geojson });
  expect(editorIds(restored.geojson)).toEqual(['editor-0', 'editor-1']);
  expect((await service.getLayer(pid, layer.id)).geojson).toEqual(restored.geojson);
});

test('legacy duplicate editor UIDs survive explicit PUT and keep the same shared photo binding', async () => {
  await legacyRow('.geojson', JSON.stringify(duplicatePhotos()));
  const first = await service.getLayer(pid, id);
  const updated = await service.updateLayer(pid, id, { revision: 1, name: 'Saved legacy', geojson: first.geojson });
  expect(editorIds(updated.geojson)).toEqual(editorIds(first.geojson));
  expect(updated.geojson.features.map(feature => `${updated.id}:${feature.properties.ProfileId}`)).toEqual([`${id}:0`, `${id}:0`]);
  const single = structuredClone(updated.geojson); single.features.pop();
  const reduced = await service.updateLayer(pid, id, { revision: 2, name: 'One remaining', geojson: single });
  expect(editorIds(reduced.geojson)).toEqual([editorIds(first.geojson)[0]]);
});

test.each(['both-missing', 'one-missing', 'duplicate', 'empty', 'number', 'object', 'unsafe'])('canonical duplicate photos reject %s editor UIDs', async kind => {
  const data = withEditorIds();
  if (kind === 'both-missing') data.features.forEach(feature => { delete feature.properties.__geoport_uid; });
  if (kind === 'one-missing') delete data.features[1].properties.__geoport_uid;
  if (kind === 'duplicate') data.features[1].properties.__geoport_uid = 'editor-0';
  if (kind === 'empty') data.features[1].properties.__geoport_uid = '';
  if (kind === 'number') data.features[1].properties.__geoport_uid = 12;
  if (kind === 'object') data.features[1].properties.__geoport_uid = {};
  if (kind === 'unsafe') data.features[1].properties.__geoport_uid = '../escape';
  await expect(service.createLayer(pid, { name: 'Invalid', geojson: data }, other)).rejects.toMatchObject({ status: 422 });
  expect(await gisDirs()).toEqual([]);
});

test('canonical update still rejects duplicate photo IDs with removed editor UIDs', async () => {
  const layer = await service.createLayer(pid, { name: 'Valid IDs', geojson: withEditorIds() }, other);
  const invalid = structuredClone(layer.geojson);
  invalid.features.forEach(feature => { delete feature.properties.__geoport_uid; });
  await expect(service.updateLayer(pid, layer.id, { name: 'Invalid', revision: 1, geojson: invalid })).rejects.toMatchObject({ status: 422 });
  expect(rows.get(layer.id).metadata.gisRevision).toBe(1);
});

test('new GeoJSON imports add duplicate editor UIDs before native parsing while preserving all source photo keys', async () => {
  const data = duplicatePhotos(); data.features.push(collection({ Id: 8 }).features[0]);
  const content = JSON.stringify(data);
  const file = await source('duplicates.geojson', content);
  let supplied;
  importVectors.mockImplementationOnce(async ([inputPath], directory) => {
    supplied = JSON.parse(await fs.readFile(inputPath, 'utf8'));
    return [await saveVector(supplied, directory)];
  });
  const [layer] = await service.importFiles(pid, [file], other);
  expect(new Set(editorIds(layer.geojson)).size).toBe(3);
  expect(editorIds(layer.geojson)).toEqual(editorIds(supplied));
  expect(layer.geojson.features.map(feature => feature.properties.ProfileId)).toEqual(['0', '0', '8']);
  expect(layer.geojson.features.map(feature => feature.properties.Id)).toEqual([0, 0, 8]);
  expect(layer.geojson.features[2].properties.__geoport_uid).toBeUndefined();
  expect(await fs.readFile(file.path, 'utf8')).toBe(content);
});

test.each(['shp', 'kml', 'zip'])('native %s import with duplicate attributes receives distinct editor UIDs without replacing photo IDs', async extension => {
  importVectors.mockImplementationOnce(async (_paths, directory) => {
    const data = duplicatePhotos();
    data.features.forEach((feature, index) => { feature.id = index + 1; });
    return [await saveVector(data, directory)];
  });
  const names = extension === 'shp' ? ['duplicate.shp', 'duplicate.dbf', 'duplicate.shx', 'duplicate.prj'] : [`duplicate.${extension}`];
  const files = await Promise.all(names.map(name => source(name)));
  const [layer] = await service.importFiles(pid, files, other);
  expect(new Set(editorIds(layer.geojson)).size).toBe(2);
  expect(layer.geojson.features.every(feature => Boolean(feature.properties.__geoport_uid))).toBe(true);
  expect(layer.geojson.features.map(feature => feature.properties.ProfileId)).toEqual(['0', '0']);
  expect(layer.geojson.features.map(feature => feature.properties.Id)).toEqual([0, 0]);
});

test.each(['drop-uid', 'duplicate-uid', 'replace-photo-id'])('native output cannot %s for features sharing a photo identity', async change => {
  saveVector.mockImplementationOnce(async (geojson, directory) => {
    const result = await saveVector.getMockImplementation()(geojson, directory);
    if (change === 'drop-uid') delete result.geojson.features[0].properties.__geoport_uid;
    if (change === 'duplicate-uid') result.geojson.features[0].properties.__geoport_uid = result.geojson.features[1].properties.__geoport_uid;
    if (change === 'replace-photo-id') result.geojson.features[0].properties.ProfileId = 'different-photo';
    return result;
  });
  await expect(service.createLayer(pid, { name: 'Native identity loss', geojson: withEditorIds() }, other)).rejects.toMatchObject({ status: 422 });
  expect(await gisDirs()).toEqual([]);
  for (const [, directory] of saveVector.mock.calls) expect(await fs.stat(directory).catch(() => null)).toBeNull();
});

test('UID and plain ProfileId cannot collide as editor keys', async () => {
  const data = withEditorIds();
  data.features.push(collection({ ProfileId: 'editor-0' }).features[0]);
  await expect(service.createLayer(pid, { name: 'Conflicting keys', geojson: data }, other)).rejects.toMatchObject({ status: 422 });
});
