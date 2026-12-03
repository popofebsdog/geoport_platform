import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cliPath } from './install-rustgis-cli.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const script = fileURLToPath(import.meta.url);
const backend = path.join(repo, 'backend');
const cli = process.env.RUSTGIS_CLI_PATH || cliPath;
const requireBackend = createRequire(path.join(backend, 'package.json'));
const pgPort = '55437';
const say = message => process.stderr.write(`[rustgis-acceptance] ${message}\n`);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const point = (properties = {}) => ({ type: 'Feature', properties, geometry: { type: 'Point', coordinates: [121.5, 25] } });
const fc = features => ({ type: 'FeatureCollection', features });

async function command(executable, args, { env = process.env, input, cwd, timeout = 60000, signal } = {}) {
  const child = spawn(executable, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], signal });
  const parts = { stdout: [], stderr: [] };
  let size = 0;
  for (const name of ['stdout', 'stderr']) child[name].on('data', chunk => {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) child.kill('SIGKILL');
    else parts[name].push(chunk);
  });
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  try {
    const [code] = await once(child, 'exit');
    const result = Object.fromEntries(Object.entries(parts).map(([key, chunks]) => [key, Buffer.concat(chunks).toString()]));
    if (code !== 0) throw new Error(`${path.basename(executable)} failed (${code}): ${result.stderr.slice(-5000)}`);
    return result;
  } finally { clearTimeout(timer); }
}

async function makeFixtures(root, env, signal) {
  const directory = path.join(root, 'fixtures');
  await fs.mkdir(directory, { mode: 0o700 });
  const geojson = path.join(directory, 'point.geojson');
  await fs.writeFile(geojson, JSON.stringify(fc([point({ ProfileId: 'fixture-point', label: 'Source', value: 1 })])));
  const kml = path.join(directory, 'point.kml');
  const shapeDir = path.join(directory, 'shape');
  await command('ogr2ogr', ['-f', 'KML', kml, geojson], { env, signal });
  await command('ogr2ogr', ['-f', 'ESRI Shapefile', shapeDir, geojson, '-a_srs', 'EPSG:4326', '-lco', 'ENCODING=UTF-8'], { env, signal });
  const shapeFiles = (await fs.readdir(shapeDir)).filter(name => /\.(shp|dbf|shx|prj|cpg)$/i.test(name)).sort().map(name => path.join(shapeDir, name));
  assert(shapeFiles.some(filename => filename.endsWith('.shp')));
  const zip = path.join(directory, 'shape.zip');
  await command('zip', ['-q', zip, ...shapeFiles.map(filename => path.basename(filename))], { env, cwd: shapeDir, signal });
  const tif = path.join(directory, 'pixels.tif');
  await command('gdal_create', ['-of', 'GTiff', '-outsize', '64', '64', '-bands', '3', '-burn', '70', '-burn', '160', '-burn', '220',
    '-a_srs', 'EPSG:4326', '-a_ullr', '121.49', '25.01', '121.51', '24.99', '-co', 'TILED=YES', tif], { env, signal });
  const sharp = requireBackend('sharp');
  const photo = path.join(directory, 'photo.png');
  await sharp({ create: { width: 8, height: 8, channels: 3, background: '#329e96' } }).png().toFile(photo);
  const legacy = path.join(directory, 'legacy.geojson');
  const legacyData = fc([
    { ...point({ Id: 'map-priority', ProfileId: 'older-profile' }), id: 'old-top-id' },
    { ...point(), id: 'top-photo' }, point()
  ]);
  legacyData.features.forEach((feature, index) => { feature.geometry.coordinates = [250000 + index * 10, 2700000]; });
  await fs.writeFile(legacy, JSON.stringify(legacyData));
  const identity = path.join(directory, 'identity.geojson');
  await fs.writeFile(identity, JSON.stringify(fc([
    point({ Id: 'map-photo', ProfileId: 'previous-profile' }), { ...point(), id: 'source-top-id' }
  ])));
  return { directory, geojson, kml, shp: shapeFiles, shapeFiles, zip, tiff: tif, tif, photo, legacy, identity };
}

async function backendWorker() {
  const root = process.env.GEOPORT_GIS_FIXTURE_ROOT;
  assert(root?.startsWith('/tmp/geoport-gis-accept-'));
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.DB_HOST, path.join(root, 'socket'));
  assert.equal(process.env.DB_PORT, pgPort);
  assert.match(process.env.DB_NAME_TEST, /^geoport_gis_accept_[a-f0-9]+$/);
  assert.equal(process.env.DB_NAME, 'unusedmain');
  const { sequelize, pool } = await import('../backend/src/config/database.js');
  const { User } = await import('../backend/src/models/User.js');
  const { Project } = await import('../backend/src/models/Project.js');
  const { DataFile } = await import('../backend/src/models/DataFile.js');
  const { SpatialLayer } = await import('../backend/src/models/SpatialLayer.js');
  const { ensureLocalStorageRoots, toStoragePath } = await import('../backend/src/services/storageService.js');
  const bcrypt = requireBackend('bcryptjs');
  const warningTest = process.env.WARNING_MANAGEMENT_TEST_SCHEMA === '1' && process.env.NODE_ENV === 'test';
  if (warningTest) {
    const { ensureWarningManagementSchema } = await import('../backend/database/warning-management-schema.js');
    await ensureWarningManagementSchema();
  }
  const { default: app } = await import('../backend/src/app.js');
  await sequelize.authenticate();
  await ensureLocalStorageRoots();
  const suffix = randomBytes(4).toString('hex');
  const credentials = { username: `gis_admin_${suffix}`, password: `Test-${randomBytes(16).toString('hex')}!` };
  const viewer = { username: `gis_viewer_${suffix}`, password: `Test-${randomBytes(16).toString('hex')}!` };
  const editor = { username: `gis_editor_${suffix}`, password: `Test-${randomBytes(16).toString('hex')}!` };
  let owner;
  for (const [role, account] of [['admin', credentials], ['viewer', viewer], ...(warningTest ? [['editor', editor]] : [])]) {
    const row = await User.create({ username: account.username, email: `${account.username}@fixture.invalid`, display_name: 'Disposable GIS fixture',
      password_hash: await bcrypt.hash(account.password, 10), role, is_active: true, is_verified: true });
    if (role === 'admin') owner = row;
  }
  const project = await Project.create({ projectId: randomUUID(), name: 'Disposable RustGIS acceptance', ownerId: owner.user_id, status: 'active' });
  const legacyLayers = [];
  for (const [filename, srid] of [['legacy.geojson', 3826], ['point.kml', 4326]]) {
    const destination = path.join(root, 'uploads', filename);
    await fs.copyFile(path.join(root, 'fixtures', filename), destination);
    const row = await DataFile.create({ projectId: project.projectId, fileName: `Legacy ${filename}`, originalName: filename,
      fileExtension: path.extname(filename), fileType: 'vector', storagePath: toStoragePath(destination),
      fileSize: (await fs.stat(destination)).size, storageType: 'local', srid });
    legacyLayers.push({ id: row.fileId, sourcePath: destination, srid });
  }
  let server;
  try {
    server = app.listen(Number(process.env.PORT), '127.0.0.1');
    await once(server, 'listening');
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  let stopWarningMonitoring;
  if (warningTest) {
    const monitoring = await import('../backend/src/services/warningMonitoringService.js');
    monitoring.startWarningMonitoring({ intervalMs: 100 });
    stopWarningMonitoring = monitoring.stopWarningMonitoring;
  }
  process.on('message', async message => {
    if (warningTest && message.action === 'warning-snapshot') {
      try {
        const snapshot = {};
        for (const table of ['warning_regions', 'warning_region_layers', 'warning_region_data', 'warning_region_point_colors', 'warning_region_alert_lights']) {
          snapshot[table] = await sequelize.getQueryInterface().select(null, table, {});
          snapshot[table].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        }
        const { WarningMonitoringRun } = await import('../backend/src/models/WarningMonitoring.js');
        process.send?.({ requestId: message.requestId, snapshot, monitoring: {
          runs: (await WarningMonitoringRun.findAll({ order: [['createdAt', 'ASC']] })).map(row => row.toJSON())
        } });
      } catch { process.send?.({ requestId: message.requestId, error: 'Warning fixture snapshot failed' }); }
      return;
    }
    if (message.action !== 'snapshot') return;
    try {
      const files = await DataFile.findAll({ where: { projectId: project.projectId }, order: [['fileId', 'ASC']] });
      const layers = await SpatialLayer.findAll({ where: { project_id: project.projectId }, order: [['layer_id', 'ASC']] });
      process.send?.({ requestId: message.requestId, snapshot: { files: files.map(row => row.toJSON()), layers: layers.map(row => row.toJSON()) } });
    } catch { process.send?.({ requestId: message.requestId, error: 'Fixture snapshot failed' }); }
  });
  let closing;
  const close = () => closing ||= (async () => {
    await stopWarningMonitoring?.();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await sequelize.close(); await pool.end();
    process.exit(0);
  })();
  process.once('SIGTERM', close); process.once('SIGINT', close);
  process.env.TITILER_ASSET_ORIGIN = `http://127.0.0.1:${server.address().port}`;
  process.send?.({ ready: true, backendOrigin: `http://127.0.0.1:${server.address().port}`, projectId: project.projectId,
    ...credentials, viewer, ...(warningTest ? { editor } : {}), legacyLayers });
}

async function acceptance(fixture, worker, env, signal) {
  const checks = [];
  const passed = name => { checks.push(name); say(`PASS ${name}`); };
  const raw = (pathname, options = {}, token) => fetch(fixture.backendOrigin + pathname, {
    ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(150000)]),
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...options.headers }
  });
  const json = async (pathname, { method = 'GET', body, token } = {}, expected = 200) => {
    const response = await raw(pathname, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) }, token);
    assert.equal(response.status, expected, `${method} ${pathname}: HTTP ${response.status}`);
    const result = await response.json();
    if (expected < 400) assert.equal(result.success, true, result.message);
    return result;
  };
  const login = async account => (await json('/api/auth/login', { method: 'POST', body: account })).token;
  const admin = await login({ username: fixture.username, password: fixture.password });
  const viewer = await login(fixture.viewer);
  const root = `/api/gis/${fixture.projectId}`;
  await json(root, {}, 401);
  await json(`${root}/layers`, { method: 'POST', body: { name: 'Denied', geojson: fc([]) }, token: viewer }, 403);
  assert.equal((await json(root, { token: admin })).data.engine.available, true);
  passed('real authentication, viewer write denial, native engine availability');

  const snapshot = () => new Promise((resolve, reject) => {
    const requestId = randomUUID();
    const timer = setTimeout(() => { worker.off('message', listener); reject(new Error('Snapshot timed out')); }, 10000);
    const listener = message => {
      if (message.requestId !== requestId) return;
      clearTimeout(timer); worker.off('message', listener);
      if (message.error) reject(new Error(message.error)); else resolve(message.snapshot);
    };
    worker.on('message', listener); worker.send({ action: 'snapshot', requestId });
  });
  const beforeRead = await snapshot();
  for (const legacy of fixture.legacyLayers) {
    const sourceHash = sha(await fs.readFile(legacy.sourcePath));
    const first = (await json(`${root}/layers/${legacy.id}`, { token: viewer })).data;
    const second = (await json(`${root}/layers/${legacy.id}`, { token: viewer })).data;
    assert.deepEqual(first.geojson.features, second.geojson.features);
    if (legacy.srid === 3826) {
      assert.deepEqual(first.geojson.features.map(feature => feature.properties.ProfileId), ['map-priority', 'top-photo', '2']);
      const [x, y] = first.geojson.features[0].geometry.coordinates;
      assert(Math.abs(x - 121) < 0.001 && Math.abs(y - 24.4061114) < 0.001);
    }
    const download = await raw(`${root}/layers/${legacy.id}/export?format=geojson`, {}, viewer);
    assert.equal(download.status, 200); await download.arrayBuffer();
    assert.equal(sha(await fs.readFile(legacy.sourcePath)), sourceHash);
  }
  assert.deepEqual(await snapshot(), beforeRead);
  passed('real native legacy CRS/photo identity compatibility; viewer GET/export does not mutate PostgreSQL or sources');

  let layer = (await json(`${root}/layers`, { method: 'POST', token: admin, body: { name: 'Drawn acceptance', geojson: fc([]) } }, 201)).data;
  const original = Buffer.from(await (await raw(`${root}/layers/${layer.id}/export?format=original`, {}, admin)).arrayBuffer());
  const features = [point({ ProfileId: 'point-photo', __geoport_label: 'Point label', value: 12.5 }),
    { type: 'Feature', properties: { ProfileId: 'line-photo', __geoport_label: 'Line label' }, geometry: { type: 'LineString', coordinates: [[121.5, 25], [121.51, 25.01]] } },
    { type: 'Feature', properties: { ProfileId: 'polygon-photo', __geoport_label: 'Polygon label' }, geometry: { type: 'Polygon', coordinates: [[[121.5, 25], [121.51, 25], [121.51, 25.01], [121.5, 25]]] } }];
  const update = { name: 'Saved geometry', revision: layer.revision, geojson: fc(features) };
  layer = (await json(`${root}/layers/${layer.id}`, { method: 'PUT', token: admin, body: update })).data;
  assert.equal(layer.revision, 2);
  await json(`${root}/layers/${layer.id}`, { method: 'PUT', token: admin, body: update }, 409);
  const reopened = (await json(`${root}/layers/${layer.id}`, { token: admin })).data;
  assert.deepEqual(reopened.geojson.features.map(feature => feature.properties.ProfileId).sort(), features.map(feature => feature.properties.ProfileId).sort());
  assert.deepEqual(reopened.geojson.features.map(feature => feature.properties.__geoport_label).sort(), features.map(feature => feature.properties.__geoport_label).sort());
  assert.equal(sha(Buffer.from(await (await raw(`${root}/layers/${layer.id}/export?format=original`, {}, admin)).arrayBuffer())), sha(original));
  passed('empty layer, native point/line/polygon labels, PostgreSQL reopen, 409 revision and immutable original');

  const photoForm = new FormData();
  const photoDescription = '現場照片：右側排水溝受損。\r\n拍攝方向：面向下游。';
  for (const [key, value] of Object.entries({ data_files_id: layer.id, feature_id: 'point-photo', upload_name: 'Fixture photo',
    upload_description: photoDescription, feature_properties: JSON.stringify(features[0].properties) })) photoForm.append(key, value);
  photoForm.append('file', new Blob([await fs.readFile(fixture.fixtures.photo)], { type: 'image/png' }), 'photo.png');
  const photoResponse = await raw('/api/data/feature/upload', { method: 'POST', body: photoForm }, admin);
  assert.equal(photoResponse.status, 200, 'existing feature photo upload');
  const uploadedPhoto = (await photoResponse.json()).data;
  assert.equal(uploadedPhoto.upload_description, photoDescription);
  const photoPath = path.join(fixture.fixtureRoot, uploadedPhoto.storage_path);
  const photoChecksum = sha(await fs.readFile(photoPath));
  const editPath = `/api/data/feature/${uploadedPhoto.upload_id}`;
  await json(editPath, { method: 'PATCH', token: viewer, body: { upload_description: 'Denied' } }, 403);
  await json(editPath, { method: 'PATCH', token: admin, body: { upload_description: {} } }, 400);
  await json('/api/data/feature/not-a-uuid', { method: 'PATCH', token: admin, body: { upload_description: 'Invalid UUID' } }, 400);
  const editedDescription = '補充現場紀錄：排水溝受損位置已標示，待後續修復。\n保留原圖與要素綁定。';
  const editedPhoto = (await json(editPath, { method: 'PATCH', token: admin, body: { upload_description: editedDescription,
    data_files_id: randomUUID(), feature_id: 'must-not-rebind', storage_path: 'must-not-change' } })).data;
  assert.deepEqual(editedPhoto, { upload_id: uploadedPhoto.upload_id, upload_description: editedDescription });
  const relogged = await login({ username: fixture.username, password: fixture.password });
  const photos = (await json(`/api/data/feature/${layer.id}/point-photo`, { token: relogged })).data;
  const persistedPhoto = photos.find(photo => photo.upload_id === uploadedPhoto.upload_id);
  assert.equal(persistedPhoto?.upload_description, editedDescription);
  assert.equal(persistedPhoto.storage_path, uploadedPhoto.storage_path);
  assert.equal(sha(await fs.readFile(photoPath)), photoChecksum);
  const photoDownload = await raw(`/${persistedPhoto.storage_path}`, {}, relogged);
  assert.equal(photoDownload.status, 200);
  assert.equal(sha(Buffer.from(await photoDownload.arrayBuffer())), photoChecksum);
  const again = (await json(`${root}/layers/${layer.id}`, { token: relogged })).data;
  assert.equal(again.geojson.features.find(feature => feature.properties.ProfileId === 'point-photo').properties.__geoport_label, 'Point label');
  passed('photo description PATCH persists across re-login, preserves binding and original checksum, and enforces 400/403');

  const mixedShape = path.join(fixture.fixtures.directory, 'mixed-native.zip');
  for (const format of ['geojson', 'kml', 'shp']) {
    const response = await raw(`${root}/layers/${layer.id}/export?format=${format}`, { headers: { origin: 'http://localhost:5176' } }, relogged);
    assert.equal(response.status, 200, `native ${format} export`);
    assert.match(response.headers.get('content-disposition'), /^attachment;/);
    assert.match(response.headers.get('access-control-expose-headers'), /Content-Disposition/i);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (format === 'geojson') assert.equal(JSON.parse(bytes).features.length, 3);
    if (format === 'kml') assert.match(bytes.toString(), /<kml/);
    if (format === 'shp') {
      assert.equal(bytes.subarray(0, 2).toString(), 'PK');
      assert.match(decodeURIComponent(response.headers.get('x-geoport-warning') || ''), /10 bytes/);
      assert.match(response.headers.get('access-control-expose-headers'), /X-GeoPort-Warning/i);
      await fs.writeFile(mixedShape, bytes);
    }
  }
  passed('native GeoJSON/KML/mixed SHP ZIP exports with cross-origin readable truncation warning');

  const doImport = async files => {
    const form = new FormData();
    for (const filename of files) form.append('files', new Blob([await fs.readFile(filename)], { type: 'application/octet-stream' }), path.basename(filename));
    const response = await raw(`${root}/import`, { method: 'POST', body: form }, relogged);
    assert.equal(response.status, 201, `native import ${files.map(filename => path.extname(filename)).join(',')}`);
    return (await response.json()).data.layers;
  };
  for (const files of [[fixture.fixtures.geojson], [fixture.fixtures.kml], fixture.fixtures.shapeFiles, [fixture.fixtures.zip]]) {
    const imported = await doImport(files);
    assert(imported.length > 0 && imported.every(item => item.kind === 'vector'));
    for (const item of imported) assert((await json(`${root}/layers/${item.id}`, { token: relogged })).data.geojson.features.length > 0);
    const originalResponse = await raw(`${root}/layers/${imported[0].id}/export?format=original`, {}, relogged);
    if (files.length === 1) {
      assert.equal(originalResponse.status, 200);
      assert.equal(sha(Buffer.from(await originalResponse.arrayBuffer())), sha(await fs.readFile(files[0])));
    } else { assert.equal(originalResponse.status, 422); await originalResponse.arrayBuffer(); }
  }
  const [identityLayer] = await doImport([fixture.fixtures.identity]);
  const identity = (await json(`${root}/layers/${identityLayer.id}`, { token: relogged })).data;
  assert.deepEqual(identity.geojson.features.map(feature => feature.properties.ProfileId), ['map-photo', 'source-top-id']);
  const conflict = structuredClone(identity.geojson); conflict.features[0].properties.Id = 'changed';
  await json(`${root}/layers/${identityLayer.id}`, { method: 'PUT', token: relogged,
    body: { name: 'Conflicting identity', revision: identity.revision, geojson: conflict } }, 422);
  assert.equal((await json(`${root}/layers/${identityLayer.id}`, { token: relogged })).data.revision, identity.revision);
  const mixedAgain = await doImport([mixedShape]);
  const mixedIds = [];
  for (const item of mixedAgain) mixedIds.push(...(await json(`${root}/layers/${item.id}`, { token: relogged })).data.geojson.features.map(feature => feature.properties.ProfileId));
  assert.deepEqual(mixedIds.sort(), features.map(feature => feature.properties.ProfileId).sort());
  passed('pre-native source IDs and conflicting aliases align with the old map; canonical IDs cannot fork; mixed native SHP ZIP reimports');
  const [raster] = await doImport([fixture.fixtures.tif]);
  assert.equal(raster.kind, 'raster'); assert.match(raster.storagePath, /_cog\.tif$/);
  const gdal = async filename => JSON.parse((await command('gdalinfo', ['-if', 'GTiff', '-json', '-checksum', filename], { env, signal })).stdout);
  const sourceInfo = await gdal(fixture.fixtures.tif);
  const cogInfo = await gdal(path.join(fixture.fixtureRoot, raster.storagePath));
  assert.deepEqual(cogInfo.bands.map(band => band.checksum), sourceInfo.bands.map(band => band.checksum));
  assert.deepEqual(cogInfo.geoTransform, sourceInfo.geoTransform);
  assert.equal(cogInfo.metadata.IMAGE_STRUCTURE.LAYOUT, 'COG');
  const rasterOriginal = await raw(`${root}/layers/${raster.id}/export?format=original`, {}, relogged);
  assert.equal(sha(Buffer.from(await rasterOriginal.arrayBuffer())), sha(await fs.readFile(fixture.fixtures.tif)));
  passed('real GeoJSON/KML/loose SHP/ZIP/TIFF imports; GDAL COG pixel checksums, georeferencing and exact raster original');
  return checks;
}

async function main() {
  assert(process.getuid?.() !== 0, 'Run the disposable PostgreSQL cluster as the regular user, not root');
  assert(process.argv.slice(2).every(arg => ['--serve', '--self-test'].includes(arg)), 'Only --serve and --self-test are supported');
  process.umask(0o077);
  const serve = process.argv.includes('--serve');
  const abort = new AbortController();
  let interrupted = false;
  const interrupt = () => { interrupted = true; abort.abort(); };
  process.once('SIGTERM', interrupt); process.once('SIGINT', interrupt);
  const watchdog = setTimeout(() => abort.abort(new Error('Fixture lifetime limit reached')), serve ? 30 * 60 * 1000 : 10 * 60 * 1000);
  const root = await fs.mkdtemp('/tmp/geoport-gis-accept-');
  const socket = path.join(root, 'socket'), pgdata = path.join(root, 'pgdata');
  let worker, forward, started = false;
  const suffix = randomBytes(8).toString('hex');
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR || '/tmp', LC_ALL: 'C', LANG: 'C',
    NODE_ENV: 'test', LOG_LEVEL: 'error', DB_HOST: socket, DB_PORT: pgPort, DB_USER: 'geoport_gis_fixture', DB_PASSWORD: randomBytes(24).toString('hex'),
    DB_NAME: `geoport_gis_accept_${suffix}`, DB_SSL: 'false', PGCONNECT_TIMEOUT: '5',
    UPLOADS_ROOT: path.join(root, 'uploads'), DATA_ROOT: path.join(root, 'data'), STORAGE_PROVIDER: 'local',
    JWT_SECRET: randomBytes(48).toString('hex'), RUSTGIS_CLI_PATH: cli,
    ALLOWED_ORIGINS: ['localhost', '127.0.0.1'].flatMap(host => [5173, 5174, 5175, 5176, 5178].map(port => `http://${host}:${port}`)).join(','),
    PORT: '3003', TITILER_INTERNAL_URL: 'http://127.0.0.1:8082', GEOPORT_GIS_FIXTURE_ROOT: root };
  // Only this explicit disposable-test mode may add schema and local upstream allowances.
  if (process.env.GIS_AI_OLLAMA_PORT) {
    env.GIS_AI_OLLAMA_PORT = process.env.GIS_AI_OLLAMA_PORT;
    env.GIS_AI_ENABLED = process.env.GIS_AI_ENABLED === 'true' ? 'true' : 'false';
  }
  if (process.env.WARNING_MANAGEMENT_TEST_SCHEMA === '1') {
    for (const key of ['WARNING_MANAGEMENT_TEST_SCHEMA', 'WARNING_API_ALLOWED_ORIGINS', 'WARNING_API_ALLOWED_NETWORKS']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    env.WARNING_MANAGEMENT_ENABLED = 'true';
  }
  let result;
  try {
    await fs.access(cli);
    await fs.mkdir(socket, { mode: 0o700 });
    say('Initializing a new socket-only PostgreSQL cluster; no existing database is used');
    await command('initdb', ['-D', pgdata, '-U', env.DB_USER, '--auth-local=trust', '--auth-host=reject', '--no-locale', '--encoding=UTF8'], { env, signal: abort.signal });
    await fs.appendFile(path.join(pgdata, 'postgresql.conf'), `\nlisten_addresses = ''\nport = ${pgPort}\nunix_socket_directories = '${socket}'\nunix_socket_permissions = 0700\nmax_connections = 24\nshared_buffers = '16MB'\n`);
    started = true;
    await command('pg_ctl', ['-D', pgdata, '-l', path.join(root, 'postgres.log'), '-w', '-t', '25', 'start'], { env, signal: abort.signal });
    say('Applying the existing full schema to the random fixture database');
    await command('bash', [path.join(backend, 'database/deploy.sh')], { env, input: 'n\n', timeout: 120000, signal: abort.signal });
    const fixtures = await makeFixtures(root, env, abort.signal);
    const childEnv = { ...env, DB_NAME_TEST: env.DB_NAME, DB_NAME: 'unusedmain' };
    worker = spawn(process.execPath, [script, '--backend-worker'], { cwd: backend, env: childEnv,
      detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    // App logging (including its console bridge) must not contaminate the stdout handoff.
    worker.stdout.pipe(process.stderr); worker.stderr.pipe(process.stderr);
    if (env.WARNING_MANAGEMENT_TEST_SCHEMA === '1' && process.send) {
      forward = message => { if (message.action === 'warning-snapshot' && worker.connected) worker.send(message); };
      process.on('message', forward);
      worker.on('message', message => { if (message.requestId) process.send?.(message); });
    }
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Fixture backend startup timed out')), 30000);
      worker.once('error', error => { clearTimeout(timer); reject(error); });
      worker.once('exit', code => { clearTimeout(timer); reject(new Error(`Fixture backend exited (${code})`)); });
      worker.on('message', message => { if (message.ready) { clearTimeout(timer); resolve(message); } });
    });
    const fixture = { testOnly: true, fixtureRoot: root, ...ready, fixtures,
      uploadsRoot: env.UPLOADS_ROOT, dataRoot: env.DATA_ROOT, titilerEnv: { TITILER_ASSET_ORIGIN: ready.backendOrigin } };
    delete fixture.ready;
    const fixtureFile = path.join(root, 'fixture.json');
    await fs.writeFile(fixtureFile, JSON.stringify(fixture, null, 2), { flag: 'wx', mode: 0o600 });
    if (serve) {
      process.stdout.write(JSON.stringify({ fixtureFile, backendOrigin: ready.backendOrigin, projectId: ready.projectId }) + '\n');
      say('Ready for browser verification; SIGTERM cleans all fixture data (maximum lifetime 30 minutes)');
      if (!abort.signal.aborted) await once(abort.signal, 'abort');
      if (!interrupted) throw new Error('Fixture lifetime limit reached');
    } else {
      const checks = await acceptance(fixture, worker, env, abort.signal);
      result = { success: true, checks };
    }
  } finally {
    clearTimeout(watchdog);
    if (worker?.pid && worker.exitCode === null && worker.signalCode === null) {
      const exited = once(worker, 'exit');
      worker.kill('SIGTERM');
      const kill = setTimeout(() => { try { process.kill(-worker.pid, 'SIGKILL'); } catch {} }, 10000);
      await exited.catch(() => {}); clearTimeout(kill);
    }
    if (worker?.pid) { try { process.kill(-worker.pid, 'SIGKILL'); } catch {} }
    if (started) {
      try { await command('pg_ctl', ['-D', pgdata, '-m', 'immediate', '-w', '-t', '20', 'stop'], { env, timeout: 25000 }); }
      catch (error) {
        if (await fs.stat(path.join(pgdata, 'postmaster.pid')).catch(() => null)) throw error;
      }
    }
    await fs.rm(root, { recursive: true, force: true });
    process.off('SIGTERM', interrupt); process.off('SIGINT', interrupt);
    if (forward) process.off('message', forward);
    process.disconnect?.();
    say('Disposed backend, private credentials, uploads and PostgreSQL cluster');
  }
  if (result) process.stdout.write(JSON.stringify(result) + '\n');
}

if (process.argv.includes('--backend-worker')) {
  backendWorker().catch(error => { say(`Backend fixture failed: ${error.message}`); process.exitCode = 1; process.disconnect?.(); });
} else {
  main().catch(error => { say(error.message); process.exitCode = 1; });
}
