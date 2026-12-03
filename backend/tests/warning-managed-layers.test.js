import { jest, beforeEach, afterEach, test, expect } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import yauzl from 'yauzl';

const regionId = '529e7dd0-b563-4fc8-a4b3-ac9aa7d132e7';
const otherRegion = '529e7dd0-b563-4fc8-a4b3-ac9aa7d132e8';
const legacyId = '31614b13-0e36-4a86-8f31-db947c1da7ee';
const admin = { userId: randomUUID(), role: 'admin' };
const editor = { userId: randomUUID(), role: 'editor' };
const viewer = { userId: randomUUID(), role: 'viewer' };
let directory, managed, versions, legacy;
const tx = { LOCK: { UPDATE: 'UPDATE' } };
const regionFind = jest.fn();
const legacyFind = jest.fn();
const legacyAll = jest.fn();
const managedFind = jest.fn();
const versionCreate = jest.fn();
const vector = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { name: 'Original' },
  geometry: { type: 'Point', coordinates: [121, 24] } }] };
const importVectors = jest.fn();
const storageConfig = { uploadsRoot: '', dataRoot: '' };
const resolveStoragePath = value => {
  if (typeof value !== 'string') return null;
  const resolved = path.isAbsolute(value) ? value : path.join(directory, value);
  return resolved.startsWith(`${directory}/`) && !value.split('/').includes('..') ? resolved : null;
};
const toStoragePath = value => path.relative(directory, value);
jest.unstable_mockModule('../src/config/database.js', () => ({ sequelize: {
  transaction: async work => work(tx)
} }));
jest.unstable_mockModule('../src/models/WarningManagedLayer.js', () => ({
  WarningManagedLayer: {
    findAll: async ({ where }) => managed.filter(row => row.region_id === where.region_id),
    findOne: managedFind,
    create: async data => {
      const row = { id: randomUUID(), ...data, update: async function (values) { Object.assign(this, values); return this; } };
      managed.push(row); return row;
    }
  },
  WarningManagedLayerVersion: {
    create: versionCreate,
    findAll: async ({ where }) => versions.filter(row => row.layer_id === where.layer_id).slice().reverse(),
    findOne: async ({ where }) => versions.find(row => row.layer_id === where.layer_id && row.version === where.version)
  }
}));
jest.unstable_mockModule('../src/models/WarningRegionLayer.js', () => ({
  WarningRegion: { findOne: regionFind }, WarningRegionLayer: { findAll: legacyAll, findOne: legacyFind }
}));
jest.unstable_mockModule('../src/services/storageService.js', () => ({ storageConfig, resolveStoragePath, toStoragePath }));
jest.unstable_mockModule('../src/services/rustgisEngine.js', () => ({
  MAX_VECTOR_BYTES: 64 * 1024 * 1024, importVectors, inspectRaster: jest.fn()
}));
jest.unstable_mockModule('../src/services/gisWorkspaceService.js', () => ({
  MAX_RASTER_BYTES: 512 * 1024 * 1024, vectorLimit: 64 * 1024 * 1024,
  withRasterSlot: work => work(), validateImportName: name => {
    if (/[\\/:%\x00-\x1f]/.test(name) || name.startsWith('.')) throw Object.assign(new Error('Unsafe filename'), { status: 400 });
    const ext = path.extname(name).toLowerCase();
    if (!['.geojson', '.kml', '.json', '.shp', '.shx', '.prj', '.dbf', '.cpg', '.zip', '.tif', '.tiff'].includes(ext)) {
      throw Object.assign(new Error('Unsupported file'), { status: 415 });
    }
    return ext;
  }
}));
jest.unstable_mockModule('../src/middleware/secureUpload.js', () => ({ validateUploadContent: jest.fn(async () => 'application/geo+json') }));
jest.unstable_mockModule('../src/models/User.js', () => ({ User: { findByPk: async () => ({ is_active: true, user_id: admin.userId, password_hash: 'hash' }) } }));
const service = await import('../src/services/warningLayerService.js');

beforeEach(async () => {
  jest.clearAllMocks();
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'warning-layers-test-'));
  storageConfig.uploadsRoot = path.join(directory, 'uploads');
  storageConfig.dataRoot = path.join(directory, 'data');
  managed = []; versions = []; legacy = [];
  regionFind.mockImplementation(async ({ where }) => where.region_id === regionId ? { region_id: regionId } : null);
  managedFind.mockImplementation(async ({ where }) => managed.find(row => row.id === where.id && row.region_id === where.region_id));
  legacyFind.mockImplementation(async ({ where }) => legacy.find(row => row.layer_id === where.layer_id && row.region_id === where.region_id));
  legacyAll.mockResolvedValue(legacy);
  versionCreate.mockImplementation(async data => { const row = { ...structuredClone(data), created_at: new Date() }; versions.push(row); return row; });
  importVectors.mockImplementation(async (_inputs, output) => {
    await fs.mkdir(output, { recursive: true });
    const filename = path.join(output, 'canonical.geojson');
    await fs.writeFile(filename, JSON.stringify(vector));
    return [{ geojson: vector, geojsonPath: filename }];
  });
});
afterEach(async () => { await fs.rm(directory, { recursive: true, force: true }); });
async function upload(name = 'road.geojson') {
  const filename = path.join(directory, `${randomUUID()}${path.extname(name)}`);
  await fs.writeFile(filename, JSON.stringify(vector));
  return { path: filename, originalname: name };
}
const create = async (payload = {}, files) => service.importLayer(regionId,
  files || [await upload()], { name: 'Road', purpose: 'road', ...payload }, editor);
const published = async () => {
  const layer = await create();
  return service.publishLayer(regionId, layer.id, { revision: layer.revision }, admin);
};

test('imports a private draft, without creating a published version or leaking paths', async () => {
  const layer = await create();
  expect(layer).toMatchObject({ name: 'Road', purpose: 'road', kind: 'vector', revision: 1, publishedVersion: 0, status: 'draft', active: false });
  expect(JSON.stringify(layer)).not.toMatch(/uploads|canonical|\.rgis|storage|originals/);
  expect(versions).toHaveLength(0);
  await expect(service.getLayerData(regionId, layer.id, {}, viewer)).rejects.toMatchObject({ status: 404 });
  expect(await service.getLayerData(regionId, layer.id, { draft: 'true' }, editor)).toMatchObject({ kind: 'vector', geojson: vector });
  await expect(service.getLayerData(regionId, layer.id, { draft: 'true' }, viewer)).rejects.toMatchObject({ status: 403 });
});

test('publish is admin-only; stale writes conflict without changing history', async () => {
  const layer = await create();
  await expect(service.publishLayer(regionId, layer.id, { revision: 1 }, editor)).rejects.toMatchObject({ status: 403 });
  const result = await service.publishLayer(regionId, layer.id, { revision: 1, reason: 'Approved' }, admin);
  expect(result).toMatchObject({ revision: 2, publishedVersion: 1, active: true });
  await expect(service.patchLayer(regionId, layer.id, { revision: 1, name: 'Lost update' }, editor)).rejects.toMatchObject({ status: 409 });
  expect(versions).toHaveLength(1);
  expect(versions[0]).toMatchObject({ version: 1, actor_id: admin.userId, action: 'publish', reason: 'Approved' });
  expect(managedFind).toHaveBeenCalledWith(expect.objectContaining({ transaction: tx, lock: 'UPDATE' }));
});

test('metadata changes stay draft-only; rollback appends a fresh immutable version', async () => {
  const layer = await published();
  const original = JSON.stringify(versions[0]);
  const draft = await service.patchLayer(regionId, layer.id, { revision: 2, name: 'New name', opacity: 0.4 }, editor);
  expect((await service.getLayerDetail(regionId, layer.id, editor)).draft).toMatchObject({ name: 'New name', opacity: 0.4 });
  expect((await service.getLayerDetail(regionId, layer.id, viewer)).published).toMatchObject({ name: 'Road', opacity: 1 });
  await service.publishLayer(regionId, layer.id, { revision: draft.revision }, admin);
  const result = await service.rollbackLayer(regionId, layer.id, { revision: 4, version: 1 }, admin);
  expect(result).toMatchObject({ revision: 5, publishedVersion: 3, name: 'Road' });
  expect(versions[2]).toMatchObject({ version: 3, action: 'rollback', source_version: 1 });
  expect(JSON.stringify(versions[0])).toBe(original);
  expect(JSON.stringify(await service.listLayerVersions(regionId, layer.id))).not.toMatch(/canonical|originals|storage_path/);
});

test('a second import replaces only draft; original bytes and old published data remain', async () => {
  const layer = await published();
  const before = structuredClone(managed[0].published);
  const next = await service.importLayerVersion(regionId, layer.id, [await upload('replacement.geojson')], { revision: 2 }, editor);
  expect(next.revision).toBe(3);
  expect(managed[0].published).toEqual(before);
  const oldDownload = await service.downloadLayer(regionId, layer.id, { version: '1' }, viewer);
  expect(await fs.readFile(oldDownload.path, 'utf8')).toBe(JSON.stringify(vector));
  expect(managed[0].draft.asset).not.toEqual(before.asset);
});

test('legacy is a read-only descriptor; explicit no-file import copies its original and only publication masks it', async () => {
  const file = await upload();
  legacy.push({ layer_id: legacyId, region_id: regionId, layer_name: 'Old', layer_type: 'road', storage_path: file.path,
    display_config: { color: '#ff0000', opacity: 0.5 }, is_active: true });
  const original = JSON.stringify(legacy);
  expect((await service.listLayers(regionId)).layers[0]).toMatchObject({ id: `legacy:${legacyId}`, legacyId, status: 'legacy', active: true });
  const imported = await service.importLayer(regionId, [], { name: 'Copy', purpose: 'road', legacyLayerId: legacyId }, editor);
  expect((await service.listLayers(regionId)).layers.find(row => row.status === 'legacy').active).toBe(true);
  await service.publishLayer(regionId, imported.id, { revision: 1 }, admin);
  expect((await service.listLayers(regionId)).layers.find(row => row.status === 'legacy').active).toBe(false);
  await service.disableLayer(regionId, imported.id, { revision: 2 }, editor);
  expect((await service.listLayers(regionId)).layers.find(row => row.status === 'legacy').active).toBe(true);
  await service.publishLayer(regionId, imported.id, { revision: 3 }, admin);
  expect(managed[0].disabled).toBe(false);
  expect(versions).toHaveLength(2);
  expect(JSON.stringify(legacy)).toBe(original);
  expect(await fs.readFile(file.path, 'utf8')).toBe(JSON.stringify(vector));
});

test('all access is scoped to parent, including history, downloads, and legacy imports', async () => {
  const layer = await published();
  regionFind.mockResolvedValue({ region_id: otherRegion });
  await expect(service.getLayerData(otherRegion, layer.id, {}, viewer)).rejects.toMatchObject({ status: 404 });
  await expect(service.listLayerVersions(otherRegion, layer.id)).rejects.toMatchObject({ status: 404 });
  await expect(service.downloadLayer(otherRegion, layer.id, {}, viewer)).rejects.toMatchObject({ status: 404 });
  await expect(create({ legacyLayerId: legacyId })).rejects.toMatchObject({ status: 404 });
});

test('a revision changed during native import rejects commit and cleans only the new asset directory', async () => {
  const layer = await published();
  const oldPath = (await service.downloadLayer(regionId, layer.id, {}, viewer)).path;
  const directories = await fs.readdir(path.join(storageConfig.uploadsRoot, 'data/warning-management'));
  const originalImport = importVectors.getMockImplementation();
  importVectors.mockImplementationOnce(async (...args) => {
    managed[0].revision = 3;
    return originalImport(...args);
  });
  await expect(service.importLayerVersion(regionId, layer.id, [await upload()], { revision: 2 }, editor)).rejects.toMatchObject({ status: 409 });
  expect(await fs.readdir(path.join(storageConfig.uploadsRoot, 'data/warning-management'))).toEqual(directories);
  expect(await fs.readFile(oldPath, 'utf8')).toBe(JSON.stringify(vector));
  expect(versions).toHaveLength(1);
});

test('failed version persistence leaves the published snapshot and revision intact', async () => {
  const layer = await published();
  const before = JSON.stringify(managed[0]);
  versionCreate.mockRejectedValueOnce(new Error('Offline fixture database failure'));
  await expect(service.publishLayer(regionId, layer.id, { revision: 2 }, admin)).rejects.toThrow('Offline fixture');
  expect(JSON.stringify(managed[0])).toBe(before);
});

test.each([{ color: 'red' }, { opacity: 1.1 }, { defaultVisible: 'false' }, { order: 1.5 },
  { name: '' }, { purpose: 'insar' }, { storage_path: '/etc/passwd' }])('rejects invalid/unknown metadata: %p', async invalid => {
  const layer = await create();
  await expect(service.patchLayer(regionId, layer.id, { revision: 1, ...invalid }, editor)).rejects.toMatchObject({ status: 400 });
  expect(managed[0].revision).toBe(1);
});

test('rejects unsafe filenames, missing SHP companions, and invalid selector combinations', async () => {
  await expect(create({}, [await upload('../road.geojson')])).rejects.toMatchObject({ status: 400 });
  await expect(create({}, [await upload('road.shp')])).rejects.toMatchObject({ status: 400 });
  const layer = await published();
  await expect(service.getLayerData(regionId, layer.id, { draft: 'true', version: '1' }, editor)).rejects.toMatchObject({ status: 400 });
  await expect(service.getLayerData(regionId, layer.id, { version: '1junk' }, viewer)).rejects.toMatchObject({ status: 400 });
  await expect(service.getLayerData(regionId, layer.id, { version: ['1'] }, viewer)).rejects.toMatchObject({ status: 400 });
  await expect(create({ legacyLayerId: [legacyId] })).rejects.toMatchObject({ status: 400 });
});

test('multiple SHP originals download as a ZIP, not regenerated geometry', async () => {
  const files = await Promise.all(['shp', 'shx', 'dbf', 'prj'].map(ext => upload(`Road.${ext}`)));
  const layer = await create({}, files);
  const downloaded = await service.downloadLayer(regionId, layer.id, { draft: 'true' }, editor);
  try {
    expect(downloaded.filename).toMatch(/\.zip$/);
    expect((await fs.readFile(downloaded.path)).subarray(0, 2).toString()).toBe('PK');
    const archive = await yauzl.openPromise(downloaded.path);
    const names = [];
    try { for await (const entry of archive.eachEntry()) names.push(entry.fileName); }
    finally { archive.close(); }
    expect(names.sort()).toEqual(['Road.dbf', 'Road.prj', 'Road.shp', 'Road.shx']);
  } finally { await downloaded.cleanup(); }
});

test('uppercase SHP extensions import as one complete dataset', async () => {
  const files = await Promise.all(['SHP', 'SHX', 'DBF', 'PRJ'].map(ext => upload(`Road.${ext}`)));
  expect(await create({}, files)).toMatchObject({ kind: 'vector', revision: 1 });
});

test('large valid native feature lists do not overflow the JavaScript argument stack', async () => {
  importVectors.mockResolvedValueOnce([{ geojson: { type: 'FeatureCollection', features: Array(150000).fill(vector.features[0]) } }]);
  const layer = await create();
  expect((await service.getLayerData(regionId, layer.id, { draft: 'true' }, editor)).geojson.features).toHaveLength(150000);
});

test('viewer cannot create, change, or disable a layer even when calling the service directly', async () => {
  const layer = await create();
  await expect(service.importLayer(regionId, [await upload()], { name: 'No', purpose: 'road' }, viewer)).rejects.toMatchObject({ status: 403 });
  await expect(service.patchLayer(regionId, layer.id, { revision: 1, name: 'No' }, viewer)).rejects.toMatchObject({ status: 403 });
  await expect(service.disableLayer(regionId, layer.id, { revision: 1 }, viewer)).rejects.toMatchObject({ status: 403 });
});

test('historical non-GIS files remain privately downloadable without accepting new imports of them', async () => {
  const file = await upload('historical.txt');
  legacy.push({ layer_id: legacyId, region_id: regionId, layer_name: 'Notes', layer_type: 'road', storage_path: file.path, is_active: true });
  const download = await service.downloadLayer(regionId, `legacy:${legacyId}`, {}, viewer);
  expect(await fs.readFile(download.path, 'utf8')).toBe(JSON.stringify(vector));
  await expect(create({}, [file])).rejects.toMatchObject({ status: 415 });
});

test('a pinned vector version and its original stay unchanged after a different vector is published', async () => {
  const layer = await published();
  const replacement = { type: 'FeatureCollection', features: [{ ...vector.features[0], properties: { name: 'Replacement' },
    geometry: { type: 'Point', coordinates: [122, 25] } }] };
  const file = await upload('replacement.geojson');
  await fs.writeFile(file.path, JSON.stringify(replacement));
  importVectors.mockResolvedValueOnce([{ geojson: replacement }]);
  await service.importLayerVersion(regionId, layer.id, [file], { revision: 2 }, editor);
  await service.publishLayer(regionId, layer.id, { revision: 3 }, admin);
  expect((await service.getLayerData(regionId, layer.id, { version: '1' }, viewer)).geojson).toEqual(vector);
  expect((await service.getLayerData(regionId, layer.id, { version: '2' }, viewer)).geojson).toEqual(replacement);
  expect((await service.getLayerData(regionId, layer.id, {}, viewer)).geojson).toEqual(replacement);
  expect(await fs.readFile((await service.downloadLayer(regionId, layer.id, { version: '1' }, viewer)).path, 'utf8')).toBe(JSON.stringify(vector));
  expect(await fs.readFile((await service.downloadLayer(regionId, layer.id, { version: '2' }, viewer)).path, 'utf8')).toBe(JSON.stringify(replacement));
  const other = await published();
  for (const read of [
    () => service.getLayerData(regionId, other.id, { version: '2' }, viewer),
    () => service.downloadLayer(regionId, other.id, { version: '2' }, viewer)
  ]) await expect(read()).rejects.toMatchObject({ status: 404 });
});
