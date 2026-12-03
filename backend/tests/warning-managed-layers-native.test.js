import { jest, test, expect, afterAll } from '@jest/globals';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import yauzl from 'yauzl';

// Real RustGIS/GDAL and real private files; the ORM is offline and cannot reach any database.
const run = promisify(execFile);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-warning-native-'));
const previousEnv = process.env;
process.env = { ...process.env, UPLOADS_ROOT: path.join(root, 'uploads'), DATA_ROOT: path.join(root, 'data'), JWT_SECRET: 'isolated-layer-test-secret' };
const rows = [];
const legacyRows = [];
const versionRows = [];
const regionId = randomUUID();
const editor = { userId: randomUUID(), role: 'editor' };
const admin = { ...editor, role: 'admin' };
const tx = { LOCK: { UPDATE: 'UPDATE' } };
jest.unstable_mockModule('dotenv', () => ({ default: { config() {} } }));
jest.unstable_mockModule('../src/config/database.js', () => ({ sequelize: { define: () => class {}, transaction: work => work(tx) } }));
jest.unstable_mockModule('../src/models/WarningRegionLayer.js', () => ({ WarningRegion: { findOne: async () => ({ region_id: regionId }) },
  WarningRegionLayer: { findAll: async () => legacyRows, findOne: async ({ where }) => legacyRows.find(row => row.layer_id === where.layer_id && row.region_id === where.region_id) } }));
jest.unstable_mockModule('../src/models/WarningManagedLayer.js', () => ({ WarningManagedLayer: {
  create: async data => { const row = { id: randomUUID(), ...data, update: async function (values) { Object.assign(this, values); } }; rows.push(row); return row; },
  findOne: async ({ where }) => rows.find(row => row.id === where.id && row.region_id === where.region_id)
}, WarningManagedLayerVersion: {
  create: async data => { const version = structuredClone(data); versionRows.push(version); return version; },
  findOne: async ({ where }) => versionRows.find(row => row.layer_id === where.layer_id && row.version === where.version)
} }));
jest.unstable_mockModule('../src/models/User.js', () => ({ User: { findByPk: async id => ({ user_id: id, is_active: true, password_hash: 'fixture-hash' }) } }));
const service = await import('../src/services/warningLayerService.js');
const { resolveStoragePath } = await import('../src/services/storageService.js');
const { readAssetGrant } = await import('../src/services/publicationPolicy.js');
const geojson = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { name: 'Original point' },
  geometry: { type: 'Point', coordinates: [121, 24] } }] };
afterAll(async () => { process.env = previousEnv; await fs.rm(root, { recursive: true, force: true }); });
async function input(name, content) {
  const directory = await fs.mkdtemp(path.join(root, 'input-'));
  const filename = path.join(directory, name); await fs.writeFile(filename, content);
  return { path: filename, originalname: name };
}
test('real GeoJSON and KML normalization retain source bytes, with no paths in descriptors/data', async () => {
  const inputs = [await input('source.geojson', JSON.stringify(geojson)), await input('source.kml',
    '<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><name>Original point</name><Point><coordinates>121,24,0</coordinates></Point></Placemark></Document></kml>')];
  for (const file of inputs) {
    const before = await fs.readFile(file.path);
    const layer = await service.importLayer(regionId, [file], { name: 'Native source', purpose: 'road' }, editor);
    const data = await service.getLayerData(regionId, layer.id, { draft: 'true' }, editor);
    expect(data).toMatchObject({ kind: 'vector', geojson: { type: 'FeatureCollection', features: [expect.objectContaining({ geometry: expect.objectContaining({ type: 'Point' }) })] } });
    const download = await service.downloadLayer(regionId, layer.id, { draft: 'true' }, editor);
    expect(await fs.readFile(download.path)).toEqual(before);
    expect(await fs.readFile(file.path)).toEqual(before);
    expect(JSON.stringify({ layer, data })).not.toMatch(/storagePath|storage_path|warning-management\//);
  }
}, 60000);
test('real SHP companions and SHP ZIP validate, and original downloads preserve matching names and bytes', async () => {
  const source = await input('source.geojson', JSON.stringify(geojson));
  const directory = path.dirname(source.path);
  await run('ogr2ogr', ['-f', 'ESRI Shapefile', path.join(directory, 'survey.shp'), source.path, '-a_srs', 'EPSG:4326']);
  await fs.writeFile(path.join(directory, 'survey.cpg'), 'UTF-8');
  const names = ['survey.shp', 'survey.shx', 'survey.dbf', 'survey.prj', 'survey.cpg'];
  const files = names.map(originalname => ({ originalname, path: path.join(directory, originalname) }));
  const layer = await service.importLayer(regionId, files, { name: 'Survey', purpose: 'shapefile' }, editor);
  const download = await service.downloadLayer(regionId, layer.id, { draft: 'true' }, editor);
  try {
    const archive = await yauzl.openPromise(download.path);
    const found = [];
    try {
      for await (const entry of archive.eachEntry()) {
        const chunks = [];
        for await (const chunk of await archive.openReadStreamPromise(entry)) chunks.push(chunk);
        expect(Buffer.concat(chunks)).toEqual(await fs.readFile(path.join(directory, entry.fileName)));
        found.push(entry.fileName);
      }
    } finally { archive.close(); }
    expect(found.sort()).toEqual(names.slice().sort());
    const zipped = await service.importLayer(regionId, [{ path: download.path, originalname: 'survey.zip' }], { name: 'Zipped survey', purpose: 'shapefile' }, editor);
    expect((await service.getLayerData(regionId, zipped.id, { draft: 'true' }, editor)).geojson.features).toHaveLength(1);
  } finally { await download.cleanup(); }
}, 60000);
test('TIFF becomes a new COG; preview/tiles use signed bounded TiTiler requests, never whole-file reads', async () => {
  const source = path.join(root, 'source.tif');
  await run('gdal_create', ['-of', 'GTiff', '-outsize', '16', '16', '-bands', '1', '-burn', '1.25', '-ot', 'Float32',
    '-a_ullr', '121', '25', '122', '24', '-a_srs', 'EPSG:4326', source]);
  const original = await fs.readFile(source);
  const readFile = fs.readFile.bind(fs);
  const readSpy = jest.spyOn(fs, 'readFile').mockImplementation((filename, ...args) => {
    if (/\.tiff?$/i.test(String(filename))) throw new Error('Full TIFF reads are forbidden');
    return readFile(filename, ...args);
  });
  const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const request = new URL(url);
    expect(request.origin).toBe('http://127.0.0.1:8080');
    expect(options.redirect).toBe('error');
    const asset = new URL(request.searchParams.get('url'));
    const grant = readAssetGrant(asset.searchParams.get('assetToken'), process.env.JWT_SECRET);
    expect(grant.path).toMatch(/^uploads\/data\/warning-management\/.+\/display_cog\.tif$/);
    expect(asset.pathname).toBe(`/${grant.path}`);
    if (request.pathname.endsWith('.png')) return new Response(Buffer.from('89504e470d0a1a0a', 'hex'), { headers: { 'content-type': 'image/png' } });
    return new Response(JSON.stringify({ bounds: [121, 24, 122, 25] }));
  });
  let layer;
  try {
    layer = await service.importLayer(regionId, [{ path: source, originalname: 'source.tif' }], { name: 'Raster', purpose: 'insar' }, editor);
    const row = rows.find(row => row.id === layer.id);
    const { stdout } = await run('gdalinfo', ['-json', '-stats', resolveStoragePath(row.draft.asset.rasterPath)]);
    const info = JSON.parse(stdout);
    expect(info.metadata.IMAGE_STRUCTURE.LAYOUT).toBe('COG');
    expect(info.bands[0].type).toBe('Float32');
    expect(info.bands[0].noDataValue).toBeUndefined();
    expect(Number(info.bands[0].metadata[''].STATISTICS_MINIMUM)).toBe(1.25);
    const preview = await service.getLayerData(regionId, layer.id, { draft: 'true' }, editor);
    expect(preview).toMatchObject({ kind: 'raster', bounds: [121, 24, 122, 25] });
    expect(preview.tileUrl).toContain('?draft=true');
    expect(preview.tileUrl).not.toContain('uploads');
    await service.publishLayer(regionId, layer.id, { revision: 1 }, admin);
    expect(await service.getLayerTile(regionId, layer.id, ['0', '0', '0'], {}, editor)).toEqual(Buffer.from('89504e470d0a1a0a', 'hex'));
    await expect(service.getLayerTile(regionId, layer.id, ['0', '1', '0'], {}, editor)).rejects.toMatchObject({ status: 400 });
    fetchSpy.mockResolvedValueOnce(new Response('x', { headers: { 'content-length': '2097153', 'content-type': 'image/png' } }));
    await expect(service.getLayerTile(regionId, layer.id, ['0', '0', '0'], {}, editor)).rejects.toMatchObject({ status: 503 });
    fetchSpy.mockResolvedValueOnce(new Response('not a PNG', { headers: { 'content-type': 'image/png' } }));
    await expect(service.getLayerTile(regionId, layer.id, ['0', '0', '0'], {}, editor)).rejects.toMatchObject({ status: 503 });
  } finally { readSpy.mockRestore(); fetchSpy.mockRestore(); }
  expect(await fs.readFile(source)).toEqual(original);
  expect(await fs.readFile((await service.downloadLayer(regionId, layer.id, {}, editor)).path)).toEqual(original);
}, 60000);
test('mature validation rejects disguised TIFF and an invalid SHP archive without an ORM write', async () => {
  const before = rows.length;
  const fake = await input('fake.tif', 'not TIFF content');
  await expect(service.importLayer(regionId, [fake], { name: 'Fake', purpose: 'insar' }, editor)).rejects.toBeDefined();
  const text = await input('notes.txt', 'not a SHP archive');
  const zip = path.join(path.dirname(text.path), 'wrong.zip');
  await run('zip', ['-q', zip, 'notes.txt'], { cwd: path.dirname(text.path) });
  await expect(service.importLayer(regionId, [{ path: zip, originalname: 'wrong.zip' }], { name: 'Wrong ZIP', purpose: 'shapefile' }, editor)).rejects.toMatchObject({ status: 422 });
  expect(rows).toHaveLength(before);
}, 30000);

test('legacy raster read and tile requests use its immutable existing asset without conversion', async () => {
  const source = path.join(process.env.UPLOADS_ROOT, 'monitoring/old.tif');
  await fs.mkdir(path.dirname(source), { recursive: true });
  await run('gdal_create', ['-of', 'GTiff', '-outsize', '8', '8', '-bands', '1', '-burn', '2',
    '-a_ullr', '121', '25', '122', '24', '-a_srs', 'EPSG:4326', source]);
  const before = await fs.readFile(source);
  const id = randomUUID();
  legacyRows.push({ layer_id: id, region_id: regionId, storage_path: 'uploads/monitoring/old.tif', layer_type: 'insar', layer_name: 'Legacy' });
  const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    const request = new URL(url);
    expect(new URL(request.searchParams.get('url')).pathname).toBe('/uploads/monitoring/old.tif');
    return request.pathname.endsWith('.png') ? new Response(Buffer.from('89504e470d0a1a0a', 'hex'), { headers: { 'content-type': 'image/png' } })
      : new Response(JSON.stringify({ bounds: [121, 24, 122, 25] }));
  });
  try {
    expect(await service.getLayerData(regionId, `legacy:${id}`, {}, editor)).toMatchObject({ kind: 'raster', bounds: [121, 24, 122, 25] });
    expect(await service.getLayerTile(regionId, `legacy:${id}`, ['0', '0', '0'], {}, editor)).toBeInstanceOf(Buffer);
  } finally { fetchSpy.mockRestore(); }
  expect(await fs.readFile(source)).toEqual(before);
}, 30000);

test('pinned raster bounds, tile URLs, signed tile assets and originals keep the selected publication and parent', async () => {
  const files = [];
  for (const [index, bounds] of [[121, 25, 122, 24], [122, 26, 123, 25]].entries()) {
    const filename = path.join(root, `version-${index + 1}.tif`);
    await run('gdal_create', ['-of', 'GTiff', '-outsize', '8', '8', '-bands', '1', '-burn', String(index + 1),
      '-a_ullr', ...bounds.map(String), '-a_srs', 'EPSG:4326', filename]);
    files.push({ path: filename, originalname: path.basename(filename) });
  }
  const layer = await service.importLayer(regionId, [files[0]], { name: 'Pinned raster', purpose: 'insar' }, editor);
  await service.publishLayer(regionId, layer.id, { revision: 1 }, admin);
  await service.importLayerVersion(regionId, layer.id, [files[1]], { revision: 2 }, editor);
  await service.publishLayer(regionId, layer.id, { revision: 3 }, admin);
  const assets = [1, 2].map(version => versionRows.find(row => row.layer_id === layer.id && row.version === version).snapshot.asset.rasterPath);
  expect(assets[0]).not.toBe(assets[1]);
  const bounds = [[121, 24, 122, 25], [122, 25, 123, 26]];
  const tileBytes = [1, 2].map(version => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from([version])]));
  const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    const request = new URL(url);
    const source = new URL(request.searchParams.get('url'));
    const grant = readAssetGrant(source.searchParams.get('assetToken'), process.env.JWT_SECRET);
    const index = assets.indexOf(grant.path);
    expect(index).toBeGreaterThanOrEqual(0);
    return request.pathname.endsWith('.png') ? new Response(tileBytes[index], { headers: { 'content-type': 'image/png' } })
      : new Response(JSON.stringify({ bounds: bounds[index] }));
  });
  try {
    for (const version of [1, 2]) {
      const query = { version: String(version) };
      const data = await service.getLayerData(regionId, layer.id, query, editor);
      expect(data.bounds).toEqual(bounds[version - 1]);
      const url = new URL(data.tileUrl, 'http://backend.test');
      expect(url.searchParams.get('version')).toBe(String(version));
      expect(url.pathname).toContain(`/regions/${regionId}/layers/${layer.id}/tiles/`);
      expect(await service.getLayerTile(regionId, layer.id, ['0', '0', '0'], query, editor)).toEqual(tileBytes[version - 1]);
      const download = await service.downloadLayer(regionId, layer.id, query, editor);
      expect(download.filename).toBe(files[version - 1].originalname);
      expect(await fs.readFile(download.path)).toEqual(await fs.readFile(files[version - 1].path));
    }
    expect((await service.getLayerData(regionId, layer.id, {}, editor)).bounds).toEqual(bounds[1]);
    const foreignLayer = await service.importLayer(regionId, [files[0]], { name: 'Other layer', purpose: 'insar' }, editor);
    await service.publishLayer(regionId, foreignLayer.id, { revision: 1 }, admin);
    const requestsBeforeDenial = fetchSpy.mock.calls.length;
    for (const [parent, id, version] of [
      [randomUUID(), layer.id, '1'], [regionId, foreignLayer.id, '2'], [regionId, layer.id, '99']
    ]) {
      for (const read of [
        () => service.getLayerData(parent, id, { version }, editor),
        () => service.getLayerTile(parent, id, ['0', '0', '0'], { version }, editor),
        () => service.downloadLayer(parent, id, { version }, editor)
      ]) await expect(read()).rejects.toMatchObject({ status: 404 });
    }
    expect(fetchSpy).toHaveBeenCalledTimes(requestsBeforeDenial);
  } finally { fetchSpy.mockRestore(); }
}, 60000);
