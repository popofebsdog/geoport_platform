import fs from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sequelize } from '../config/database.js';
import { WarningManagedLayer, WarningManagedLayerVersion } from '../models/WarningManagedLayer.js';
import { WarningRegion, WarningRegionLayer } from '../models/WarningRegionLayer.js';
import { User } from '../models/User.js';
import { isValidUUID } from '../utils/validators.js';
import { storageConfig, resolveStoragePath, toStoragePath } from './storageService.js';
import { importVectors, inspectRaster } from './rustgisEngine.js';
import { MAX_RASTER_BYTES, vectorLimit, validateImportName, withRasterSlot } from './gisWorkspaceService.js';
import { validateUploadContent } from '../middleware/secureUpload.js';
import { signAssetGrant } from './publicationPolicy.js';
import { credentialVersion } from './authTokenService.js';

export { MAX_RASTER_BYTES, vectorLimit, validateImportName };
const run = promisify(execFile);
const fail = (status, message) => Object.assign(new Error(message), { status });
const purposes = ['road', 'insar', 'shapefile', 'hotspot'];
const shapeParts = ['.shp', '.shx', '.dbf', '.prj', '.cpg'];
const raster = name => /\.tiff?$/i.test(name);
const remove = filename => fs.rm(filename, { recursive: true, force: true });
const defaults = { color: '#0d9488', opacity: 1, order: 0, defaultVisible: true };
const copy = value => structuredClone(value);

function role(user, adminOnly = false) {
  if (!user?.userId || !(adminOnly ? ['admin'] : ['admin', 'editor']).includes(user.role)) throw fail(403, 'Insufficient permission');
}
function uuid(value) { if (typeof value !== 'string' || !isValidUUID(value)) throw fail(400, 'Invalid UUID'); }
function keys(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw fail(400, 'Invalid fields');
}
function name(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 255 || /[\x00-\x1f\x7f]/.test(value)) throw fail(400, 'Invalid name');
  return value.trim();
}
function revision(row, value) {
  if (!Number.isSafeInteger(value) || value < 1) throw fail(400, 'Invalid revision');
  if (row.revision !== value) throw fail(409, 'Layer has changed');
}
function reason(value = '') {
  if (typeof value !== 'string' || value.length > 1000 || /[\x00-\x1f\x7f]/.test(value)) throw fail(400, 'Invalid reason');
  return value.trim();
}
function style(value) {
  const result = {};
  if (value.color !== undefined) {
    if (typeof value.color !== 'string' || !/^#[a-f\d]{6}$/i.test(value.color)) throw fail(400, 'Invalid color');
    result.color = value.color.toLowerCase();
  }
  if (value.opacity !== undefined) {
    if (!Number.isFinite(value.opacity) || value.opacity < 0 || value.opacity > 1) throw fail(400, 'Invalid opacity');
    result.opacity = value.opacity;
  }
  if (value.order !== undefined) {
    if (!Number.isSafeInteger(value.order) || Math.abs(value.order) > 1000000) throw fail(400, 'Invalid order');
    result.order = value.order;
  }
  if (value.defaultVisible !== undefined) {
    if (typeof value.defaultVisible !== 'boolean') throw fail(400, 'Invalid visibility');
    result.defaultVisible = value.defaultVisible;
  }
  return result;
}
const metadata = snapshot => snapshot ? Object.fromEntries(['name', 'purpose', 'kind', ...Object.keys(defaults)].map(key => [key, snapshot[key]])) : null;
function descriptor(row) {
  const snapshot = row.published || row.draft;
  return { id: row.id, ...metadata(snapshot), revision: row.revision, publishedVersion: row.published_version,
    status: row.disabled ? 'disabled' : !row.published || JSON.stringify(row.draft) !== JSON.stringify(row.published) ? 'draft' : 'published',
    ...(row.legacy_layer_id ? { legacyId: row.legacy_layer_id } : {}), active: Boolean(row.published && !row.disabled) };
}
function legacyDescriptor(row, replaced = new Set()) {
  const config = row.display_config || {};
  const safeStyle = { ...defaults };
  for (const key of Object.keys(defaults)) {
    try { Object.assign(safeStyle, style({ [key]: config[key] })); } catch { /* Old malformed styles use defaults. */ }
  }
  return { id: `legacy:${row.layer_id}`, legacyId: row.layer_id, name: row.layer_name, purpose: row.layer_type,
    kind: raster(row.storage_path) ? 'raster' : 'vector', revision: 0, publishedVersion: 0, status: 'legacy',
    ...safeStyle, active: row.is_active !== false && !replaced.has(row.layer_id) };
}

export async function assertRegion(regionId, transaction) {
  uuid(regionId);
  const region = await WarningRegion.findOne({ where: { region_id: regionId, deleted_at: null },
    ...(transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {}) });
  if (!region) throw fail(404, 'Region not found');
  return region;
}
async function findManaged(regionId, id, transaction) {
  uuid(id);
  await assertRegion(regionId, transaction);
  const row = await WarningManagedLayer.findOne({ where: { id, region_id: regionId },
    ...(transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {}) });
  if (!row) throw fail(404, 'Layer not found');
  return row;
}
async function findLegacy(regionId, id, transaction) {
  uuid(id);
  await assertRegion(regionId, transaction);
  const row = await WarningRegionLayer.findOne({ where: { layer_id: id, region_id: regionId }, ...(transaction ? { transaction } : {}) });
  if (!row) throw fail(404, 'Legacy layer not found');
  return row;
}
export async function listLayers(regionId) {
  await assertRegion(regionId);
  const rows = await WarningManagedLayer.findAll({ where: { region_id: regionId }, order: [['created_at', 'ASC']] });
  const legacy = await WarningRegionLayer.findAll({ where: { region_id: regionId }, order: [['created_at', 'ASC']] });
  const replaced = new Set(rows.filter(row => row.published && !row.disabled).map(row => row.legacy_layer_id));
  return { layers: [...rows.map(descriptor), ...legacy.map(row => legacyDescriptor(row, replaced))]
    .sort((a, b) => a.order - b.order) };
}
export async function getLayerDetail(regionId, id, user) {
  if (id.startsWith('legacy:')) return { layer: legacyDescriptor(await findLegacy(regionId, id.slice(7))), draft: null, published: null };
  const row = await findManaged(regionId, id);
  return { layer: descriptor(row), draft: ['editor', 'admin'].includes(user?.role) ? metadata(row.draft) : null, published: metadata(row.published) };
}

async function bounded(filename, maximum) {
  const stat = await fs.lstat(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || !stat.size) throw fail(422, 'Invalid file');
  if (stat.size > maximum) throw fail(413, 'File exceeds size limit');
  return stat.size;
}
async function hash(filename) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(filename)) digest.update(chunk);
  return digest.digest('hex');
}
function privatePath(portable) {
  const filename = resolveStoragePath(portable);
  const root = path.join(storageConfig.uploadsRoot, 'data/warning-management');
  const relative = filename && path.relative(root, filename);
  if (!filename || !relative || relative.startsWith('..') || path.isAbsolute(relative)) throw fail(404, 'Invalid layer asset');
  return filename;
}
async function legacyFiles(row) {
  const filename = resolveStoragePath(row.storage_path);
  if (!filename) throw fail(404, 'Legacy file not found');
  const files = [{ path: filename, originalname: path.basename(filename) }];
  if (path.extname(filename).toLowerCase() === '.shp') {
    const stem = path.basename(filename, path.extname(filename));
    const members = await fs.readdir(path.dirname(filename));
    for (const ext of shapeParts.filter(value => value !== '.shp')) {
      const member = members.find(value => value.toLowerCase() === `${stem}${ext}`.toLowerCase());
      if (member) {
        const source = resolveStoragePath(path.join(path.dirname(filename), member));
        if (!source) throw fail(404, 'Invalid companion');
        files.push({ path: source, originalname: member });
      }
    }
  }
  return files;
}

async function prepareRaster(filename, output) {
  return withRasterSlot(async () => {
    await inspectRaster(filename);
    try {
      const { stdout } = await run('gdalinfo', ['-if', 'GTiff', '-json', filename], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
      const info = JSON.parse(stdout);
      if (!info.coordinateSystem?.wkt || !Array.isArray(info.geoTransform) || info.geoTransform.length !== 6 ||
          !info.geoTransform.every(Number.isFinite)) throw fail(422, 'Missing raster coordinates');
      await run('gdal_translate', ['-if', 'GTiff', '-of', 'COG', '-co', 'COMPRESS=LZW', '-co', 'BLOCKSIZE=512',
        '-co', 'RESAMPLING=AVERAGE', '-co', 'BIGTIFF=IF_SAFER', filename, output], { timeout: 600000, maxBuffer: 1024 * 1024 });
      await bounded(output, MAX_RASTER_BYTES);
    } catch (error) { throw fail(error.code === 'ENOENT' ? 503 : 422, 'Raster conversion unavailable or invalid'); }
  });
}

// Every import owns a fresh UUID directory. Never derive a writable path from a legacy row or client field.
async function prepareFiles(files) {
  if (!Array.isArray(files) || !files.length || files.length > 20) throw fail(400, 'Expected 1 to 20 files');
  const names = new Set(); let total = 0;
  const inputs = [];
  for (const file of files) {
    const ext = validateImportName(file.originalname);
    const key = file.originalname.normalize('NFC').toLowerCase();
    if (names.has(key)) throw fail(400, 'Duplicate filename');
    names.add(key);
    total += await bounded(file.path, ext === '.cpg' ? 4096 : raster(file.originalname) ? MAX_RASTER_BYTES : vectorLimit);
    if (total > MAX_RASTER_BYTES) throw fail(413, 'Batch exceeds limit');
    // CPG encoding declarations use the existing bounded UTF-8 text validator.
    await validateUploadContent(file.path, ext === '.cpg' ? 'encoding.prj' : file.originalname);
    inputs.push({ ...file, ext, name: file.originalname.normalize('NFC') });
  }
  const shapes = inputs.filter(file => shapeParts.includes(file.ext));
  if (shapes.length) {
    const stem = shapes[0].name.slice(0, -shapes[0].ext.length).toLowerCase();
    if (shapes.length !== inputs.length || shapes.some(file => file.name.slice(0, -file.ext.length).toLowerCase() !== stem) ||
        !['.shp', '.shx', '.dbf', '.prj'].every(ext => shapes.some(file => file.ext === ext))) throw fail(400, 'Expected one complete SHP set');
  } else if (inputs.length !== 1) throw fail(400, 'Import one dataset at a time');
  const directory = resolveStoragePath(path.join(storageConfig.uploadsRoot, 'data/warning-management', randomUUID()));
  if (!directory) throw fail(503, 'Storage unavailable');
  try {
    const originals = path.join(directory, 'original');
    await fs.mkdir(originals, { recursive: true, mode: 0o700 });
    const manifest = [];
    for (const file of inputs) {
      const storedName = shapes.length ? `${shapes[0].name.slice(0, -shapes[0].ext.length).toLowerCase()}${file.ext}` : file.name;
      const destination = path.join(originals, storedName);
      await fs.copyFile(file.path, destination, constants.COPYFILE_EXCL);
      await fs.chmod(destination, 0o400);
      file.staged = destination;
      manifest.push({ name: file.name, path: toStoragePath(destination), hash: await hash(destination) });
    }
    const primary = shapes.length ? inputs.find(file => file.ext === '.shp') : inputs[0];
    const asset = { originals: manifest };
    let kind;
    if (raster(primary.name)) {
      kind = 'raster';
      const output = path.join(directory, 'display_cog.tif');
      await prepareRaster(primary.staged, output);
      asset.rasterPath = toStoragePath(output);
    } else {
      kind = 'vector';
      const result = await importVectors([primary.staged], path.join(directory, 'derived'));
      if (!Array.isArray(result) || !result.length) throw fail(422, 'No vector layers');
      const geojson = { type: 'FeatureCollection', features: [] };
      let bytes = 0;
      for (const layer of result) {
        if (layer.geojson?.type !== 'FeatureCollection' || !Array.isArray(layer.geojson.features)) throw fail(422, 'Invalid native output');
        bytes += Buffer.byteLength(JSON.stringify(layer.geojson));
        if (bytes > vectorLimit) throw fail(413, 'Derived vector exceeds limit');
        geojson.features = geojson.features.concat(layer.geojson.features);
      }
      const output = path.join(directory, 'canonical.geojson');
      await fs.writeFile(output, JSON.stringify(geojson), { flag: 'wx', mode: 0o400 });
      asset.vectorPath = toStoragePath(output);
    }
    return { directory, kind, asset };
  } catch (error) { await remove(directory); throw error; }
}

export async function importLayer(regionId, files, payload, user) {
  role(user); keys(payload, ['name', 'purpose', 'legacyLayerId']);
  const layerName = name(payload.name);
  if (!purposes.includes(payload.purpose)) throw fail(400, 'Invalid purpose');
  await assertRegion(regionId);
  let legacy;
  if (payload.legacyLayerId !== undefined) legacy = await findLegacy(regionId, payload.legacyLayerId);
  if (!files?.length && legacy) files = await legacyFiles(legacy);
  const prepared = await prepareFiles(files);
  try {
    return await sequelize.transaction(async transaction => {
      await assertRegion(regionId, transaction);
      if (legacy) await findLegacy(regionId, legacy.layer_id, transaction);
      const draft = { name: layerName, purpose: payload.purpose, kind: prepared.kind, ...defaults, asset: prepared.asset };
      const row = await WarningManagedLayer.create({ region_id: regionId, revision: 1, name: layerName, purpose: payload.purpose,
        draft, published: null, published_version: 0, legacy_layer_id: legacy?.layer_id || null, disabled: false }, { transaction });
      return descriptor(row);
    });
  } catch (error) { await remove(prepared.directory); throw error; }
}
export async function importLayerVersion(regionId, id, files, payload, user) {
  role(user); keys(payload, ['revision']);
  revision(await findManaged(regionId, id), payload.revision);
  const prepared = await prepareFiles(files);
  try {
    return await sequelize.transaction(async transaction => {
      const row = await findManaged(regionId, id, transaction); revision(row, payload.revision);
      await row.update({ draft: { ...copy(row.draft), kind: prepared.kind, asset: prepared.asset }, revision: row.revision + 1 }, { transaction });
      return descriptor(row);
    });
  } catch (error) { await remove(prepared.directory); throw error; }
}
export async function patchLayer(regionId, id, payload, user) {
  role(user); keys(payload, ['revision', 'name', 'color', 'opacity', 'order', 'defaultVisible']);
  const changes = style(payload);
  if (payload.name !== undefined) changes.name = name(payload.name);
  return sequelize.transaction(async transaction => {
    const row = await findManaged(regionId, id, transaction); revision(row, payload.revision);
    await row.update({ ...(changes.name ? { name: changes.name } : {}), draft: { ...copy(row.draft), ...changes }, revision: row.revision + 1 }, { transaction });
    return descriptor(row);
  });
}
async function publish(row, snapshot, payload, user, transaction, action) {
  const version = row.published_version + 1;
  await WarningManagedLayerVersion.create({ layer_id: row.id, version, snapshot: copy(snapshot), actor_id: user.userId,
    reason: reason(payload.reason), action, source_version: action === 'rollback' ? payload.version : null }, { transaction });
  await row.update({ name: snapshot.name, purpose: snapshot.purpose, draft: copy(snapshot), published: copy(snapshot),
    published_version: version, revision: row.revision + 1, disabled: false }, { transaction });
  return descriptor(row);
}
export async function publishLayer(regionId, id, payload, user) {
  role(user, true); keys(payload, ['revision', 'reason']); reason(payload.reason);
  return sequelize.transaction(async transaction => {
    const row = await findManaged(regionId, id, transaction); revision(row, payload.revision);
    return publish(row, row.draft, payload, user, transaction, 'publish');
  });
}
export async function rollbackLayer(regionId, id, payload, user) {
  role(user, true); keys(payload, ['revision', 'version', 'reason']); reason(payload.reason);
  if (!Number.isSafeInteger(payload.version) || payload.version < 1) throw fail(400, 'Invalid version');
  return sequelize.transaction(async transaction => {
    const row = await findManaged(regionId, id, transaction); revision(row, payload.revision);
    const old = await WarningManagedLayerVersion.findOne({ where: { layer_id: row.id, version: payload.version }, transaction });
    if (!old) throw fail(404, 'Version not found');
    return publish(row, old.snapshot, payload, user, transaction, 'rollback');
  });
}
export async function disableLayer(regionId, id, payload, user) {
  role(user); keys(payload, ['revision']);
  return sequelize.transaction(async transaction => {
    const row = await findManaged(regionId, id, transaction); revision(row, payload.revision);
    await row.update({ disabled: true, revision: row.revision + 1 }, { transaction });
    return descriptor(row);
  });
}
const versionDTO = row => ({ version: row.version, createdAt: row.created_at, actorId: row.actor_id, reason: row.reason,
  action: row.action, ...(row.source_version ? { sourceVersion: row.source_version } : {}), ...metadata(row.snapshot) });
export async function listLayerVersions(regionId, id) {
  if (id.startsWith('legacy:')) { await findLegacy(regionId, id.slice(7)); return { versions: [] }; }
  const row = await findManaged(regionId, id);
  return { versions: (await WarningManagedLayerVersion.findAll({ where: { layer_id: row.id }, order: [['version', 'DESC']] })).map(versionDTO) };
}
export async function getLayerVersion(regionId, id, version) {
  const row = await findManaged(regionId, id);
  const number = positiveInteger(version);
  const old = await WarningManagedLayerVersion.findOne({ where: { layer_id: row.id, version: number } });
  if (!old) throw fail(404, 'Version not found');
  return versionDTO(old);
}
function positiveInteger(value) {
  if (!['string', 'number'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw fail(400, 'Invalid version');
  return Number(value);
}
function selector(query, user) {
  keys(query, ['draft', 'version']);
  if (query.draft !== undefined && !['true', 'false', true, false].includes(query.draft)) throw fail(400, 'Invalid draft selector');
  const draft = query.draft === 'true' || query.draft === true;
  if (draft) role(user);
  if (draft && query.version !== undefined) throw fail(400, 'Choose draft or published version');
  return { draft, version: query.version === undefined ? null : positiveInteger(query.version) };
}
async function selected(regionId, id, query, user) {
  const selection = selector(query, user);
  if (id.startsWith('legacy:')) {
    if (selection.draft || selection.version) throw fail(400, 'Legacy layers have no managed versions');
    return { legacy: await findLegacy(regionId, id.slice(7)) };
  }
  const row = await findManaged(regionId, id);
  let snapshot = selection.draft ? row.draft : row.published;
  if (selection.version) {
    const version = await WarningManagedLayerVersion.findOne({ where: { layer_id: row.id, version: selection.version } });
    snapshot = version?.snapshot;
  }
  if (!snapshot) throw fail(404, 'Published layer not found');
  return { snapshot };
}
function tileUrl(regionId, id, query) {
  const suffix = new URLSearchParams(query).toString();
  return `/api/warning-management/regions/${regionId}/layers/${encodeURIComponent(id)}/tiles/{z}/{x}/{y}.png${suffix ? `?${suffix}` : ''}`;
}
export async function getLayerData(regionId, id, query = {}, user) {
  const { snapshot, legacy } = await selected(regionId, id, query, user);
  if (legacy) {
    if (raster(legacy.storage_path)) {
      const filename = resolveStoragePath(legacy.storage_path);
      if (!filename) throw fail(404, 'Legacy raster not found');
      return { kind: 'raster', bounds: await rasterRequest(filename, '/cog/bounds', user), tileUrl: tileUrl(regionId, id, query) };
    }
    const files = await legacyFiles(legacy);
    const prepared = await prepareFiles(files);
    try { return await snapshotData(regionId, id, { kind: prepared.kind, asset: prepared.asset }, query, user); }
    finally { await remove(prepared.directory); }
  }
  return snapshotData(regionId, id, snapshot, query, user);
}
async function snapshotData(regionId, id, snapshot, query, user) {
  if (snapshot.kind === 'raster') return { kind: 'raster', bounds: await rasterRequest(privatePath(snapshot.asset.rasterPath), '/cog/bounds', user), tileUrl: tileUrl(regionId, id, query) };
  const filename = privatePath(snapshot.asset.vectorPath);
  await bounded(filename, vectorLimit);
  return { kind: 'vector', geojson: JSON.parse(await fs.readFile(filename, 'utf8')) };
}
export async function downloadLayer(regionId, id, query = {}, user) {
  const { snapshot, legacy } = await selected(regionId, id, query, user);
  const originals = legacy ? (await legacyFiles(legacy)).map(file => ({ name: file.originalname, path: file.path })) : snapshot.asset.originals;
  const files = [];
  for (const file of originals) {
    if (!legacy) validateImportName(file.name);
    const filename = legacy ? resolveStoragePath(file.path) : privatePath(file.path);
    if (!filename) throw fail(404, 'Original not found');
    await bounded(filename, MAX_RASTER_BYTES);
    files.push({ filename, name: file.name });
  }
  if (files.length === 1) return { path: files[0].filename, filename: files[0].name, cleanup: async () => {} };
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-warning-download-'));
  try {
    const names = [];
    for (const file of files) {
      const filename = file.name;
      await fs.copyFile(file.filename, path.join(directory, filename), constants.COPYFILE_EXCL);
      names.push(filename);
    }
    const output = path.join(directory, 'originals.zip');
    await run('zip', ['-q', output, '--', ...names], { cwd: directory, timeout: 30000, maxBuffer: 65536 });
    await bounded(output, MAX_RASTER_BYTES);
    return { path: output, filename: 'originals.zip', cleanup: () => remove(directory) };
  } catch (error) { await remove(directory); throw error; }
}

function trustedURL(value) {
  let url;
  try { url = new URL(value); } catch { throw fail(503, 'Invalid raster service origin'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw fail(503, 'Invalid raster service origin');
  return url;
}
async function limitedBody(response, maximum) {
  if (Number(response.headers.get('content-length')) > maximum || !response.body) {
    await response.body?.cancel(); throw fail(503, 'Raster response exceeds limit');
  }
  const reader = response.body.getReader(); let size = 0; const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) { await reader.cancel(); throw fail(503, 'Raster response exceeds limit'); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size);
  } finally { reader.releaseLock(); }
}
async function rasterRequest(filename, route, user, png = false) {
  await bounded(filename, MAX_RASTER_BYTES);
  try {
    const account = user?.userId ? await User.findByPk(user.userId) : null;
    if (!account?.is_active || !account.password_hash || !process.env.JWT_SECRET) throw fail(503, 'Raster account unavailable');
    const portable = toStoragePath(filename);
    const grant = signAssetGrant({ path: portable, userId: account.user_id, credentialVersion: credentialVersion(account.password_hash) }, process.env.JWT_SECRET);
    const origin = trustedURL(process.env.TITILER_ASSET_ORIGIN || 'http://localhost:3001');
    const source = new URL(`${origin.href.replace(/\/$/, '')}/${portable.split('/').map(encodeURIComponent).join('/')}`);
    source.searchParams.set('assetToken', grant);
    const base = trustedURL(process.env.TITILER_INTERNAL_URL || 'http://127.0.0.1:8080');
    const url = new URL(base.href.replace(/\/$/, '') + route);
    url.searchParams.set('url', source.href);
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000), headers: { accept: png ? 'image/png' : 'application/json' } });
    if (!response.ok || (png && !/^image\/png(?:;|$)/i.test(response.headers.get('content-type') || ''))) {
      await response.body?.cancel(); throw fail(503, 'Raster service unavailable');
    }
    const bytes = await limitedBody(response, png ? 2 * 1024 * 1024 : 65536);
    if (png) {
      if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw fail(503, 'Invalid raster tile');
      return bytes;
    }
    const bounds = JSON.parse(bytes).bounds;
    if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite) || bounds[0] < -180 || bounds[2] > 180 ||
        bounds[1] < -90 || bounds[3] > 90 || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) throw fail(503, 'Invalid raster bounds');
    return bounds;
  } catch { throw fail(503, 'Raster service unavailable'); }
}
export async function getLayerTile(regionId, id, coordinates, query = {}, user) {
  const values = coordinates.map(value => /^(0|[1-9]\d*)$/.test(String(value)) ? Number(value) : NaN);
  const [z, x, y] = values;
  if (values.length !== 3 || !values.every(Number.isSafeInteger) || z > 22 || x >= 2 ** z || y >= 2 ** z) throw fail(400, 'Invalid tile coordinates');
  const { snapshot, legacy } = await selected(regionId, id, query, user);
  if (legacy) {
    if (!raster(legacy.storage_path)) throw fail(404, 'Not a raster layer');
    const filename = resolveStoragePath(legacy.storage_path);
    if (!filename) throw fail(404, 'Raster not found');
    return rasterRequest(filename, `/cog/tiles/WebMercatorQuad/${z}/${x}/${y}.png`, user, true);
  }
  if (snapshot.kind !== 'raster') throw fail(404, 'Not a raster layer');
  return rasterRequest(privatePath(snapshot.asset.rasterPath), `/cog/tiles/WebMercatorQuad/${z}/${x}/${y}.png`, user, true);
}
