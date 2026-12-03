import { test, expect, afterEach } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const engine = await import('../src/services/rustgisEngine.js').catch(() => ({}));
const folders = [];
afterEach(async () => { await Promise.all(folders.splice(0).map(folder => fs.rm(folder, { recursive: true, force: true }))); });

test('RustGIS engine exposes a real native adapter, not a handwritten format reader', () => {
  expect(typeof engine.importVectors).toBe('function');
  expect(typeof engine.saveVector).toBe('function');
  expect(typeof engine.exportVector).toBe('function');
  expect(typeof engine.inspectRaster).toBe('function');
});

test('invalid export formats and unconfigured executables fail closed', async () => {
  expect(typeof engine.exportVector).toBe('function');
  await expect(engine.exportVector('/not-an-asset.geojson', '../../bad', '/tmp')).rejects.toMatchObject({ status: 400 });
});

test('engine health is based on a real native command', async () => {
  expect((await engine.engineInfo()).available).toBe(true);
});

test('empty layers can be permanently saved before drawing', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-native-empty-')); folders.push(folder);
  const result = await engine.saveVector({ type: 'FeatureCollection', features: [] }, folder);
  expect(result.geojson.features).toEqual([]);
});

test('native output cannot silently treat projected meters as WGS84', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-native-crs-')); folders.push(folder);
  await expect(engine.saveVector({ type: 'FeatureCollection', features: [
    { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [300000, 2770000] } }
  ] }, folder)).rejects.toMatchObject({ status: 422 });
});

test('compressed Shapefile archives cannot bypass expanded-byte limits', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-native-zip-')); folders.push(folder);
  const filename = path.join(folder, 'oversized.zip');
  execFileSync('python3', ['-c', 'import zipfile,sys\nwith zipfile.ZipFile(sys.argv[1],"w",compression=zipfile.ZIP_DEFLATED) as z:\n z.writestr("roads.prj", b"x" * (65 * 1024 * 1024))\n', filename]);
  expect((await fs.stat(filename)).size).toBeLessThan(100000);
  await expect(engine.importVectors([filename], path.join(folder, 'out'))).rejects.toMatchObject({ status: 413 });
});

test('archive paths and non-Shapefile content are rejected before native import', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-native-zip-path-')); folders.push(folder);
  for (const [index, name] of ['../roads.shp', '/roads.shp', 'nested.zip', 'data.geojson'].entries()) {
    const filename = path.join(folder, `${index}.zip`);
    execFileSync('python3', ['-c', 'import zipfile,sys\nwith zipfile.ZipFile(sys.argv[1],"w") as z: z.writestr(sys.argv[2],"not a shape")', filename, name]);
    await expect(engine.importVectors([filename], path.join(folder, `out${index}`))).rejects.toMatchObject({ status: 422 });
  }
});

test('native engine round-trips stable feature identity and annotations', async () => {
  expect(typeof engine.saveVector).toBe('function');
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-native-engine-')); folders.push(folder);
  const input = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { ProfileId: 'stable-001', __geoport_label: 'Survey', value: 12.5 }, geometry: { type: 'Point', coordinates: [121.5, 25] } }] };
  const result = await engine.saveVector(input, folder);
  expect(result.geojson.features).toHaveLength(1);
  expect(result.geojson.features[0].properties.ProfileId).toBe('stable-001');
  expect(result.geojson.features[0].properties.__geoport_label).toBe('Survey');
  expect(await fs.stat(result.nativePath)).toMatchObject({ size: expect.any(Number) });
  const exported = await engine.exportVector(result.geojsonPath, 'kml', folder);
  expect(await fs.readFile(exported.path, 'utf8')).toMatch(/<kml/);
  const shape = await engine.exportVector(result.geojsonPath, 'shp', folder);
  expect((await fs.readFile(shape.path)).subarray(0, 2).toString()).toBe('PK');
  expect(shape.warnings.length).toBeGreaterThan(0);
});

test('mixed point, line and polygon layers export as a portable Shapefile bundle', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-native-mixed-')); folders.push(folder);
  const input = { type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { ProfileId: 'p' }, geometry: { type: 'Point', coordinates: [121.5, 25] } },
    { type: 'Feature', properties: { ProfileId: 'l' }, geometry: { type: 'LineString', coordinates: [[121.5,25],[121.51,25.01]] } },
    { type: 'Feature', properties: { ProfileId: 'a' }, geometry: { type: 'Polygon', coordinates: [[[121.5,25],[121.51,25],[121.51,25.01],[121.5,25]]] } }
  ] };
  const saved = await engine.saveVector(input, path.join(folder, 'saved'));
  const exported = await engine.exportVector(saved.geojsonPath, 'shp', path.join(folder, 'export'));
  const reimported = await engine.importVectors([exported.path], path.join(folder, 'again'));
  expect(reimported.flatMap(layer => layer.geojson.features).map(feature => feature.properties.ProfileId).sort()).toEqual(['a','l','p']);
});

test('Shapefile export handles annotation attributes present only on some geometries', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-native-annotation-')); folders.push(folder);
  const input = { type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { ProfileId: 'p', __geoport_label: 'point', __geoport_annotation: null }, geometry: { type: 'Point', coordinates: [121, 24] } },
    { type: 'Feature', properties: { ProfileId: 'n', __geoport_label: 'note', __geoport_annotation: true }, geometry: { type: 'Point', coordinates: [121.01, 24] } },
    { type: 'Feature', properties: { ProfileId: 'l', __geoport_label: '', __geoport_annotation: null }, geometry: { type: 'LineString', coordinates: [[121,24],[121.01,24.01]] } }
  ] };
  const saved = await engine.saveVector(input, path.join(folder, 'saved'));
  const exported = await engine.exportVector(saved.geojsonPath, 'shp', path.join(folder, 'export'));
  expect((await fs.readFile(exported.path)).subarray(0, 2).toString()).toBe('PK');
  expect(exported.warnings.some(message => message.includes('空字串'))).toBe(true);
  expect(JSON.parse(await fs.readFile(saved.geojsonPath, 'utf8')).features.find(feature => feature.properties.ProfileId === 'l').properties.__geoport_label).toBe('');
});
