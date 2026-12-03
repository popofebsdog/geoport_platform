import { jest, beforeEach, afterAll, test, expect } from '@jest/globals';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';

// Real CLI and tiny OGR fixtures; database access is entirely replaced by in-memory models.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-duplicate-native-'));
const previousEnv = process.env;
process.env = { ...previousEnv, UPLOADS_ROOT: path.join(root, 'uploads'), DATA_ROOT: path.join(root, 'data') };
const pid = '11111111-1111-4111-8111-111111111111';
const fileId = '22222222-2222-4222-8222-222222222222';
const rows = new Map();
const matches = (row, where) => Object.entries(where).every(([key, value]) => (row[key] ?? null) === value);
const makeRow = values => Object.assign({ deletedAt: null }, values, {
  update: jest.fn(async function(values) { Object.assign(this, values); return this; })
});
const Project = { findOne: jest.fn(async () => ({ projectId: pid })) };
const DataFile = {
  findOne: jest.fn(async ({ where }) => [...rows.values()].find(row => matches(row, where)) || null),
  create: jest.fn(async values => { const row = makeRow(values); rows.set(row.fileId, row); return row; })
};
const SpatialLayer = { create: jest.fn(), update: jest.fn(async () => [1]) };
const sequelize = { transaction: jest.fn(async callback => callback({ LOCK: { UPDATE: 'UPDATE' } })) };
jest.unstable_mockModule('dotenv', () => ({ default: { config() {} } }));
jest.unstable_mockModule('../src/config/database.js', () => ({ sequelize }));
jest.unstable_mockModule('../src/models/Project.js', () => ({ Project }));
jest.unstable_mockModule('../src/models/DataFile.js', () => ({ DataFile }));
jest.unstable_mockModule('../src/models/SpatialLayer.js', () => ({ SpatialLayer }));
const service = await import('../src/services/gisWorkspaceService.js');
const run = promisify(execFile);
const data = projected => ({ type: 'FeatureCollection', features: [0, 1].map(index => ({ type: 'Feature',
  properties: { Id: 0, ProfileId: 0 }, geometry: { type: 'Point',
    coordinates: projected ? [250000 + index * 10, 2700000] : [121 + index / 100, 24] }
})) });
const uids = geojson => geojson.features.map(feature => feature.properties.__geoport_uid);
const hash = value => createHash('sha256').update(value).digest('hex');

beforeEach(async () => {
  rows.clear(); jest.clearAllMocks();
  await fs.rm(process.env.UPLOADS_ROOT, { recursive: true, force: true });
  await fs.mkdir(process.env.UPLOADS_ROOT, { recursive: true });
});
afterAll(async () => { process.env = previousEnv; await fs.rm(root, { recursive: true, force: true }); });

test('real native legacy CRS3826 conversion retains duplicate photo key 0 and deterministic editor UIDs without writes', async () => {
  const original = JSON.stringify(data(true));
  const filename = path.join(process.env.UPLOADS_ROOT, 'synthetic-legacy.geojson');
  await fs.writeFile(filename, original);
  const row = makeRow({ fileId, projectId: pid, fileName: 'Synthetic legacy', originalName: 'synthetic-legacy.geojson',
    fileType: 'vector', fileExtension: '.geojson', storagePath: filename, srid: 3826 });
  rows.set(fileId, row);
  const first = await service.getLayer(pid, fileId);
  const second = await service.getLayer(pid, fileId);
  expect(new Set(uids(first.geojson)).size).toBe(2);
  expect(uids(second.geojson)).toEqual(uids(first.geojson));
  expect(first.geojson.features.map(feature => feature.properties.ProfileId)).toEqual(['0', '0']);
  expect(first.geojson.features.map(feature => feature.properties.Id)).toEqual([0, 0]);
  expect(first.geojson.features[0].geometry.coordinates[0]).toBeCloseTo(121, 4);
  expect(first.geojson.features[0].geometry.coordinates[1]).toBeCloseTo(24.4061114, 4);
  expect(row.update).not.toHaveBeenCalled();
  expect(DataFile.create).not.toHaveBeenCalled();
  expect(sequelize.transaction).not.toHaveBeenCalled();
  expect(await fs.readFile(filename, 'utf8')).toBe(original);
  const changed = structuredClone(first.geojson); changed.features.reverse();
  const saved = await service.updateLayer(pid, fileId, { revision: 1, name: 'Saved synthetic', geojson: changed });
  expect(uids(saved.geojson).sort()).toEqual(uids(first.geojson).sort());
  expect(saved.geojson.features.map(feature => feature.properties.ProfileId)).toEqual(['0', '0']);
  expect(await fs.readFile(filename, 'utf8')).toBe(original);
}, 30000);

test.each(['geojson', 'shp'])('real native %s imports duplicate attributes and stores distinct editor UIDs without changing source bytes', async format => {
  const directory = await fs.mkdtemp(path.join(root, 'source-'));
  const source = path.join(directory, 'duplicates.geojson');
  await fs.writeFile(source, JSON.stringify(data(false)));
  let paths = [source];
  if (format === 'shp') {
    const shapeDir = path.join(directory, 'shape');
    await run('ogr2ogr', ['-f', 'ESRI Shapefile', shapeDir, source, '-a_srs', 'EPSG:4326', '-lco', 'ENCODING=UTF-8'],
      { timeout: 15000, maxBuffer: 65536 });
    paths = (await fs.readdir(shapeDir)).filter(name => /\.(shp|dbf|shx|prj|cpg)$/i.test(name)).map(name => path.join(shapeDir, name));
  }
  const originals = await Promise.all(paths.map(async filename => hash(await fs.readFile(filename))));
  const files = await Promise.all(paths.map(async filename => ({ path: filename, originalname: path.basename(filename), size: (await fs.stat(filename)).size })));
  const [layer] = await service.importFiles(pid, files);
  expect(layer.geojson.features.map(feature => feature.properties.ProfileId)).toEqual(['0', '0']);
  expect(layer.geojson.features.map(feature => feature.properties.Id)).toEqual([0, 0]);
  expect(new Set(uids(layer.geojson)).size).toBe(2);
  expect(uids(layer.geojson).every(uid => typeof uid === 'string' && uid.length > 0)).toBe(true);
  expect(uids((await service.getLayer(pid, layer.id)).geojson)).toEqual(uids(layer.geojson));
  expect(await Promise.all(paths.map(async filename => hash(await fs.readFile(filename))))).toEqual(originals);
}, 30000);
