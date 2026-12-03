import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sequelize } from '../config/database.js';
import { Project } from '../models/Project.js';
import { DataFile } from '../models/DataFile.js';
import { SpatialLayer } from '../models/SpatialLayer.js';
import { resolveStoragePath, toStoragePath, storageConfig } from './storageService.js';
import { isValidUUID } from '../utils/validators.js';
import { parseVectorFile } from './vectorFileService.js';
import { MAX_VECTOR_BYTES, engineInfo, importVectors, saveVector, exportVector, inspectRaster } from './rustgisEngine.js';

const run = promisify(execFile);
export const MAX_RASTER_BYTES = 512 * 1024 * 1024;
export const vectorLimit = Math.min(MAX_VECTOR_BYTES, 64 * 1024 * 1024);
const vectorExtensions = new Set(['.kml', '.geojson', '.json', '.shp', '.zip']);
const companions = new Set(['.shp', '.dbf', '.shx', '.prj', '.cpg']);
const rasterExtensions = new Set(['.tif', '.tiff']);
export const allowedExtensions = new Set([...vectorExtensions, ...companions, ...rasterExtensions]);
const fault = (status, message) => Object.assign(new Error(message), { status });
const remove = target => fs.rm(target, { recursive: true, force: true });
const revisionOf = row => Number.isSafeInteger(row.metadata?.gisRevision) && row.metadata.gisRevision > 0 ? row.metadata.gisRevision : 1;
let rasterActive = 0;
const rasterWaiting = [];

export async function withRasterSlot(work) {
  if (rasterActive >= 2) {
    if (rasterWaiting.length >= 8) throw fault(503, 'Raster processing is busy');
    await new Promise(resolve => rasterWaiting.push(resolve));
  } else rasterActive++;
  try { return await work(); }
  finally {
    const next = rasterWaiting.shift();
    if (next) next();
    else rasterActive--;
  }
}

function checkUUID(value) {
  if (typeof value !== 'string' || !isValidUUID(value)) throw fault(400, 'Invalid UUID');
}

export async function assertProject(projectId, transaction) {
  checkUUID(projectId);
  const project = await Project.findOne({ where: { projectId, deletedAt: null },
    ...(transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {}) });
  if (!project) throw fault(404, 'Project not found');
  return project;
}

function kindOf(row) {
  const extension = (row.fileExtension || path.extname(row.originalName || row.storagePath || '')).toLowerCase();
  if (row.fileType === 'raster' || rasterExtensions.has(extension)) return 'raster';
  if (['vector', 'potential_analysis', 'profile_observation'].includes(row.fileType) || vectorExtensions.has(extension)) return 'vector';
  return null;
}

async function findLayer(projectId, fileId, transaction) {
  checkUUID(fileId);
  await assertProject(projectId, transaction);
  const row = await DataFile.findOne({ where: { projectId, fileId, deletedAt: null },
    ...(transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {}) });
  if (!row || !kindOf(row) || !resolveStoragePath(row.storagePath) || (row.storageType && row.storageType !== 'local')) {
    throw fault(404, 'Layer not found');
  }
  return row;
}

function descriptor(row) {
  return { id: row.fileId, name: row.fileName, kind: kindOf(row), revision: revisionOf(row),
    color: /^#[\da-f]{6}$/i.test(row.metadata?.layer_color || '') ? row.metadata.layer_color.toLowerCase() : '#0d9488',
    storagePath: toStoragePath(row.storagePath), originalName: safeDownloadName(row.originalName || row.fileName),
    editable: kindOf(row) === 'vector' };
}

export async function listWorkspace(projectId) {
  await assertProject(projectId);
  const rows = await DataFile.findAll({ where: { projectId, deletedAt: null }, order: [['createdAt', 'ASC']] });
  const info = await engineInfo().catch(() => ({ available: false }));
  return { engine: { name: 'RustGIS', version: '0.9.0', available: info.available === true },
    layers: rows.filter(row => kindOf(row) && resolveStoragePath(row.storagePath) && (!row.storageType || row.storageType === 'local')).map(descriptor) };
}

export function validateImportName(name) {
  if (typeof name !== 'string' || !name || Buffer.byteLength(name) > 240 ||
      /[\x00-\x1f\x7f/\\:%]/.test(name) || name === '.' || name === '..' || name.startsWith('.') || name.endsWith(' ') || name.endsWith('.')) {
    throw fault(400, 'Unsafe filename');
  }
  const extension = path.extname(name).toLowerCase();
  if (!allowedExtensions.has(extension)) throw fault(415, 'Unsupported file');
  return extension;
}

function safeDownloadName(name) {
  return path.basename(String(name || 'layer').replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f]/g, '_').slice(0, 240) || 'layer';
}

function validateName(name) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 255 || /[\x00-\x1f\x7f]/.test(name)) {
    throw fault(400, 'Invalid layer name');
  }
  return name.trim();
}

// Only attributes are managed here; the native engine validates/normalizes geometry.
function withProfileIds(input, { missingId = () => randomUUID(), preferMapId = false, duplicateUid } = {}) {
  const value = structuredClone(input);
  if (value?.type !== 'FeatureCollection' || !Array.isArray(value.features)) return value;
  const counts = new Map();
  for (const [index, feature] of value.features.entries()) {
    if (!feature || typeof feature !== 'object') throw fault(422, 'Invalid feature');
    feature.properties ??= {};
    if (typeof feature.properties !== 'object' || Array.isArray(feature.properties)) throw fault(422, 'Invalid properties');
    const properties = feature.properties;
    if (!preferMapId && properties.Id != null && properties.ProfileId != null && String(properties.Id) !== String(properties.ProfileId)) {
      throw fault(422, 'Id conflicts with the saved feature photo identity');
    }
    const previous = (preferMapId ? properties.Id ?? properties.ProfileId : properties.ProfileId ?? properties.Id)
      ?? properties.ID ?? properties.fid ?? properties.id ?? feature.id;
    if (previous != null && !['string', 'number'].includes(typeof previous)) throw fault(422, 'Invalid ProfileId');
    const id = previous == null ? missingId(index) : String(previous);
    if (!id.trim() || id.length > 255 || /[\x00-\x1f\x7f/\\]/.test(id)) throw fault(422, 'Invalid ProfileId');
    feature.properties.ProfileId = id;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  const seen = new Set();
  for (const [index, feature] of value.features.entries()) {
    const properties = feature.properties;
    const repeated = counts.get(properties.ProfileId) > 1;
    if (repeated && properties.__geoport_uid == null && duplicateUid) properties.__geoport_uid = duplicateUid(index);
    const uid = properties.__geoport_uid;
    if (uid != null && (typeof uid !== 'string' || !uid.trim() || uid.length > 255 || /[\x00-\x1f\x7f/\\]/.test(uid))) {
      throw fault(422, 'Invalid editor UID');
    }
    const editorId = uid ?? properties.ProfileId;
    if ((repeated && uid == null) || seen.has(editorId)) throw fault(422, 'Repeated photo identities require distinct editor UIDs');
    seen.add(editorId);
  }
  return value;
}

function compatibilityGeoJSON(content, extension, knownSrid) {
  const srid = [3826, 4326].includes(Number(knownSrid)) ? Number(knownSrid) : null;
  if (extension !== '.kml' && srid) {
    const value = JSON.parse(content.replace(/^\uFEFF/, ''));
    if (!value.crs) value.crs = { type: 'name', properties: { name: `EPSG:${srid}` } };
    content = JSON.stringify(value);
  }
  const parsed = parseVectorFile(content, extension);
  parsed.geojson.crs ||= { type: 'name', properties: { name: `EPSG:${srid || parsed.srid}` } };
  return parsed.geojson;
}

function legacyPhotoIds(input, fileId) {
  const value = structuredClone(input);
  for (const [index, feature] of value.features.entries()) {
    const properties = feature.properties ||= {};
    // Match the existing map's getFeatureId precedence before native code renumbers feature.id.
    properties.ProfileId = properties.Id ?? properties.ProfileId ?? properties.ID ?? properties.fid ?? properties.id ?? feature.id ?? index;
  }
  return withProfileIds(value, { missingId: index => String(index),
    duplicateUid: index => createHash('sha256').update(`${fileId}:${index}`).digest('hex') });
}

async function privateStage() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'geoport-gis-work-'));
}

async function boundedFile(filename, limit) {
  const stat = await fs.lstat(filename);
  if (!stat.isFile() || stat.isSymbolicLink()) throw fault(400, 'Not a regular file');
  if (stat.size > limit) throw fault(413, 'File exceeds limit');
  if (!stat.size) throw fault(422, 'Empty file');
  return stat;
}

async function checksum(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function saveCanonical(geojson, directory, preferMapId = false) {
  const input = withProfileIds(geojson, { preferMapId });
  if (Buffer.byteLength(JSON.stringify(input) || '') > vectorLimit) throw fault(413, 'Vector exceeds limit');
  const expected = new Map(Array.isArray(input?.features) ? input.features.map(feature => [
    feature.properties.__geoport_uid ?? feature.properties.ProfileId,
    { photoId: feature.properties.ProfileId, uid: feature.properties.__geoport_uid ?? null }
  ]) : []);
  const saved = await saveVector(input, directory);
  // Native reordering is allowed, but neither editor identities nor their photo bindings may change.
  if (!Array.isArray(input?.features) || !Array.isArray(saved.geojson?.features) || saved.geojson.features.length !== expected.size ||
      saved.geojson.features.some(feature => {
        const properties = feature?.properties;
        const key = properties?.__geoport_uid ?? properties?.ProfileId;
        const identity = expected.get(key);
        expected.delete(key);
        return !identity || identity.photoId !== properties?.ProfileId || identity.uid !== (properties?.__geoport_uid ?? null);
      })) {
    throw fault(422, 'Native output changed feature identities');
  }
  await boundedFile(saved.geojsonPath, vectorLimit);
  return { ...saved, kind: 'vector' };
}

async function validateRaster(filename) {
  try {
    const { stdout } = await run('gdalinfo', ['-if', 'GTiff', '-json', '-checksum', filename], { timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    const info = JSON.parse(stdout);
    if (!info.coordinateSystem?.wkt || !Array.isArray(info.geoTransform) || info.geoTransform.length !== 6 ||
        !info.geoTransform.every(Number.isFinite)) throw fault(422, 'Missing georeferencing');
    return info;
  } catch (error) {
    throw fault(error.code === 'ENOENT' ? 503 : 422, 'Raster validation unavailable or invalid');
  }
}

async function prepareRaster(filename, directory) {
  return withRasterSlot(() => prepareRasterInSlot(filename, directory));
}

async function prepareRasterInSlot(filename, directory) {
  await boundedFile(filename, MAX_RASTER_BYTES);
  await inspectRaster(filename);
  await validateRaster(filename);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const rasterPath = path.join(directory, 'display.tif');
  try {
    await run('gdal_translate', ['-if', 'GTiff', '-of', 'COG', '-co', 'COMPRESS=LZW', '-co', 'BLOCKSIZE=512',
      '-co', 'RESAMPLING=AVERAGE', '-co', 'BIGTIFF=IF_SAFER', filename, rasterPath], { timeout: 600000, maxBuffer: 1024 * 1024 });
  } catch (error) { throw fault(error.code === 'ENOENT' ? 503 : 422, 'COG conversion failed'); }
  await boundedFile(rasterPath, MAX_RASTER_BYTES);
  await validateRaster(rasterPath);
  return { kind: 'raster', rasterPath };
}

async function copyFileInStage(source, stage, destination) {
  const relative = path.relative(stage, source);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw fault(422, 'Invalid engine output');
  const physical = await fs.realpath(source);
  const physicalRelative = path.relative(await fs.realpath(stage), physical);
  if (physicalRelative.startsWith('..') || path.isAbsolute(physicalRelative)) throw fault(422, 'Invalid engine output');
  await boundedFile(source, MAX_RASTER_BYTES);
  await fs.copyFile(source, destination, 1);
}

// Publish only new UUID directories, tracked before copying so partial copies roll back too.
async function publish(prepared, stage, owned) {
  const directory = resolveStoragePath(path.join(storageConfig.uploadsRoot, 'data/gis', randomUUID()));
  if (!directory) throw fault(500, 'Storage unavailable');
  owned.push(directory);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  let stored, native;
  if (prepared.kind === 'vector') {
    stored = path.join(directory, 'canonical.geojson');
    native = path.join(directory, 'native.rgis');
    await copyFileInStage(prepared.geojsonPath, stage, stored);
    await copyFileInStage(prepared.nativePath, stage, native);
  } else {
    stored = path.join(directory, 'display_cog.tif');
    await copyFileInStage(prepared.rasterPath, stage, stored);
  }
  let original;
  if (prepared.originals?.length) {
    const originalsDir = path.join(directory, 'original');
    await fs.mkdir(originalsDir, { mode: 0o700 });
    for (const file of prepared.originals) {
      const destination = path.join(originalsDir, file.name);
      await copyFileInStage(file.path, stage, destination);
      if (file.primary) original = destination;
    }
  }
  return { storagePath: toStoragePath(stored), fileSize: (await fs.stat(stored)).size, fileHash: await checksum(stored),
    nativePath: native ? toStoragePath(native) : undefined,
    originalPath: original ? toStoragePath(original) : undefined,
    originalHash: original ? await checksum(original) : undefined };
}

function fieldsFor(prepared, published, oldMetadata = {}, revision = 1) {
  return { storagePath: published.storagePath, fileSize: published.fileSize, fileHash: published.fileHash,
    fileExtension: prepared.kind === 'vector' ? '.geojson' : '.tif',
    mimeType: prepared.kind === 'vector' ? 'application/geo+json' : 'image/tiff',
    processingStatus: 'completed', validationStatus: 'valid', hasSpatialData: true,
    ...(prepared.kind === 'vector' ? { srid: 4326, coordinateSystem: 'EPSG:4326' } : {}),
    metadata: { ...oldMetadata, gisEngine: 'RustGIS', gisRevision: revision,
      ...(published.nativePath ? { gisNativePath: published.nativePath } : {}),
      ...(published.originalPath ? { original_storage_path: published.originalPath, original_file_hash: published.originalHash } : {}),
      ...(prepared.kind === 'raster' ? { cog_optimized: true } : {}),
      data_type: oldMetadata.data_type || (prepared.kind === 'raster' ? 'basemap' : 'general') } };
}

async function maintainSpatial(row, prepared, transaction, existing = false) {
  const types = new Set(prepared.geojson?.features.map(feature => feature.geometry?.type).filter(Boolean));
  const vectorTypes = new Set(['Point', 'LineString', 'Polygon', 'MultiPoint', 'MultiLineString', 'MultiPolygon']);
  const singleType = types.size === 1 ? [...types][0] : null;
  const values = { layer_name: row.fileName, display_name: row.fileName,
    geometry_type: prepared.kind === 'raster' ? 'Raster' : (vectorTypes.has(singleType) ? singleType : 'Collection'),
    feature_count: prepared.kind === 'vector' ? prepared.geojson.features.length : 0,
    ...(prepared.kind === 'vector' ? { srid: 4326 } : {}), processing_status: 'completed' };
  const where = { project_id: row.projectId, source_file_id: row.fileId };
  if (existing) {
    const [count] = await SpatialLayer.update(values, { where, transaction });
    if (count) return;
  }
  await SpatialLayer.create({ ...where, ...values, metadata: { gisEngine: 'RustGIS', created_from: 'gis' } }, { transaction });
}

async function preparedCommit(stage, work) {
  const owned = [];
  try { return await sequelize.transaction(transaction => work(transaction, owned)); }
  catch (error) { await Promise.all(owned.map(remove)); throw error; }
  finally { await remove(stage); }
}

export async function createLayer(projectId, payload, uploaderId) {
  await assertProject(projectId);
  const name = validateName(payload?.name);
  const originalName = `${safeDownloadName(name)}.geojson`;
  const stage = await privateStage();
  let prepared;
  try { prepared = await saveCanonical(payload?.geojson, path.join(stage, 'saved'), true); }
  catch (error) { await remove(stage); throw error; }
  return preparedCommit(stage, async (transaction, owned) => {
    await assertProject(projectId, transaction);
    const published = await publish(prepared, stage, owned);
    const fileId = randomUUID();
    const row = await DataFile.create({ fileId, projectId, fileName: name, originalName,
      fileType: 'vector', storageType: 'local', uploaderId, uploadDate: new Date(),
      ...fieldsFor(prepared, published, { originalName,
        original_storage_path: published.storagePath, original_file_hash: published.fileHash }) }, { transaction });
    await maintainSpatial(row, prepared, transaction);
    return { ...descriptor(row), geojson: prepared.geojson };
  });
}

async function groupImports(files, stage) {
  if (!Array.isArray(files) || !files.length || files.length > 20) throw fault(400, 'Expected 1 to 20 files');
  const names = new Set(), groups = new Map();
  // Validate the whole batch before copying or invoking native parsers.
  for (const file of files) {
    const ext = validateImportName(file.originalname);
    const key = file.originalname.normalize('NFC').toLowerCase();
    if (names.has(key)) throw fault(400, 'Duplicate filename');
    names.add(key);
    await boundedFile(file.path, rasterExtensions.has(ext) ? MAX_RASTER_BYTES : vectorLimit);
    const base = path.basename(key, ext);
    const groupKey = companions.has(ext) ? `shape:${base}` : key;
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push({ file, ext, name: companions.has(ext) ? `${base}${ext}` : file.originalname,
      primary: !companions.has(ext) || ext === '.shp' });
  }
  for (const group of groups.values()) {
    if (!group.some(file => file.primary)) throw fault(400, 'Orphan shapefile companion');
    const directory = path.join(stage, randomUUID());
    await fs.mkdir(directory, { mode: 0o700 });
    for (const file of group) {
      file.path = path.join(directory, file.name);
      await fs.copyFile(file.file.path, file.path, 1);
    }
  }
  return [...groups.values()];
}

export async function importFiles(projectId, files, uploaderId) {
  await assertProject(projectId);
  const stage = await privateStage();
  const prepared = [];
  try {
    for (const group of await groupImports(files, stage)) {
      const primary = group.find(file => file.primary);
      const outputDir = path.join(stage, randomUUID());
      let nativeInput = primary.path;
      if (['.json', '.geojson'].includes(primary.ext)) {
        const geojson = withProfileIds(compatibilityGeoJSON(await fs.readFile(primary.path, 'utf8'), primary.ext),
          { preferMapId: true, duplicateUid: () => randomUUID() });
        const directory = path.join(stage, randomUUID());
        await fs.mkdir(directory, { mode: 0o700 });
        nativeInput = path.join(directory, primary.name);
        await fs.writeFile(nativeInput, JSON.stringify(geojson), { flag: 'wx', mode: 0o600 });
      }
      const results = rasterExtensions.has(primary.ext)
        ? [await prepareRaster(primary.path, outputDir)]
        : await importVectors([nativeInput], outputDir);
      if (!Array.isArray(results) || !results.length || results.length > 100) throw fault(422, 'No importable layers');
      for (const result of results) {
        if (result.kind !== 'raster') {
          // Source GeoJSON was stamped before import; other formats must not adopt synthetic native feature.id values.
          result.geojson = structuredClone(result.geojson);
          for (const feature of result.geojson.features) {
            const properties = feature.properties ||= {};
            properties.ProfileId ??= properties.Id ?? properties.ID ?? properties.fid ?? properties.id ?? randomUUID();
          }
          result.geojson = withProfileIds(result.geojson, { preferMapId: true, duplicateUid: () => randomUUID() });
        }
        const saved = result.kind === 'raster' ? result : await saveCanonical(result.geojson, path.join(stage, randomUUID()), true);
        prepared.push({ ...saved, name: validateName(result.name || path.basename(primary.file.originalname, path.extname(primary.file.originalname))),
          originalName: primary.file.originalname, originals: group.map(file => ({ path: file.path, name: file.name, primary: file.primary })) });
      }
    }
  } catch (error) { await remove(stage); throw error; }
  return preparedCommit(stage, async (transaction, owned) => {
    await assertProject(projectId, transaction);
    const layers = [];
    for (const item of prepared) {
      const published = await publish(item, stage, owned);
      const row = await DataFile.create({ fileId: randomUUID(), projectId, fileName: item.name, originalName: item.originalName,
        fileType: item.kind, storageType: 'local', uploaderId, uploadDate: new Date(),
        ...fieldsFor(item, published, { originalName: item.originalName }) }, { transaction });
      await maintainSpatial(row, item, transaction);
      layers.push({ ...descriptor(row), ...(item.kind === 'vector' ? { geojson: item.geojson } : {}) });
    }
    return layers;
  });
}

const isCanonical = row => row.metadata?.gisEngine === 'RustGIS' && row.metadata?.gisNativePath && row.fileExtension === '.geojson';

async function prepareLegacyRead(row, stage) {
  const source = resolveStoragePath(row.storagePath);
  await boundedFile(source, vectorLimit);
  const extension = (row.fileExtension || path.extname(source)).toLowerCase();
  if (['.json', '.geojson', '.kml'].includes(extension)) {
    const geojson = compatibilityGeoJSON(await fs.readFile(source, 'utf8'), extension, row.srid);
    return saveCanonical(legacyPhotoIds(geojson, row.fileId), path.join(stage, 'saved'));
  }
  const results = await importVectors([source], path.join(stage, 'imported'));
  if (results.length !== 1) throw fault(422, 'Legacy file contains multiple layers; import it as a workspace');
  return saveCanonical(legacyPhotoIds(results[0].geojson, row.fileId), path.join(stage, 'saved'));
}

async function readCanonical(row) {
  const filename = resolveStoragePath(row.storagePath);
  await boundedFile(filename, vectorLimit);
  return JSON.parse(await fs.readFile(filename, 'utf8'));
}

export async function getLayer(projectId, fileId) {
  const row = await findLayer(projectId, fileId);
  if (kindOf(row) !== 'vector') return descriptor(row);
  if (isCanonical(row)) return { ...descriptor(row), geojson: await readCanonical(row) };
  const stage = await privateStage();
  try {
    const prepared = await prepareLegacyRead(row, stage);
    return { ...descriptor(row), geojson: prepared.geojson };
  } finally { await remove(stage); }
}

export async function updateLayer(projectId, fileId, payload) {
  const row = await findLayer(projectId, fileId);
  if (kindOf(row) !== 'vector') throw fault(422, 'Raster is not editable');
  if (!Number.isSafeInteger(payload?.revision) || payload.revision < 1) throw fault(400, 'Invalid revision');
  if (revisionOf(row) !== payload.revision) throw fault(409, 'Stale revision');
  const name = validateName(payload.name);
  if (payload.color !== undefined && (typeof payload.color !== 'string' || !/^#[\da-f]{6}$/i.test(payload.color))) throw fault(400, 'Invalid layer color');
  const color = payload.color?.toLowerCase();
  const stage = await privateStage();
  let prepared;
  try { prepared = await saveCanonical(payload.geojson, path.join(stage, 'saved'), !isCanonical(row)); }
  catch (error) { await remove(stage); throw error; }
  return preparedCommit(stage, async (transaction, owned) => {
    const current = await findLayer(projectId, fileId, transaction);
    if (revisionOf(current) !== payload.revision) throw fault(409, 'Stale revision');
    const published = await publish(prepared, stage, owned);
    await current.update({ fileName: name, ...fieldsFor(prepared, published, { ...current.metadata,
      ...(color ? { layer_color: color } : {}),
      original_storage_path: toStoragePath(current.metadata?.original_storage_path || current.storagePath),
      originalName: current.metadata?.originalName || current.originalName }, payload.revision + 1) }, { transaction });
    await maintainSpatial(current, prepared, transaction, true);
    return { ...descriptor(current), geojson: prepared.geojson };
  });
}

export async function deleteLayer(projectId, fileId) {
  await sequelize.transaction(async transaction => {
    const row = await findLayer(projectId, fileId, transaction);
    await SpatialLayer.destroy({ where: { project_id: projectId, source_file_id: fileId }, transaction });
    await row.destroy({ transaction });
  });
}

export async function exportLayer(projectId, fileId, format) {
  if (!['geojson', 'kml', 'shp', 'original'].includes(format)) throw fault(400, 'Unsupported export format');
  const row = await findLayer(projectId, fileId);
  if (format === 'original') {
    const filename = resolveStoragePath(row.metadata?.original_storage_path || row.storagePath);
    if (!filename) throw fault(404, 'Original unavailable');
    if (path.extname(filename).toLowerCase() === '.shp') {
      // shortcut: original companion ZIP packaging is deferred; native SHP export is portable.
      throw Object.assign(fault(422, 'Original loose SHP requires companion files; choose SHP export for a ZIP.'), { code: 'GIS_ORIGINAL_SHP_REQUIRES_ZIP' });
    }
    await boundedFile(filename, kindOf(row) === 'raster' ? MAX_RASTER_BYTES : vectorLimit);
    return { path: filename, filename: safeDownloadName(row.metadata?.originalName || row.originalName || row.fileName),
      mime: 'application/octet-stream', warnings: [], cleanup: async () => {} };
  }
  if (kindOf(row) !== 'vector') throw fault(422, 'Raster supports original export only');
  const stage = await privateStage();
  try {
    const source = isCanonical(row) ? resolveStoragePath(row.storagePath) : (await prepareLegacyRead(row, stage)).geojsonPath;
    const exported = await exportVector(source, format, stage);
    const relative = path.relative(await fs.realpath(stage), await fs.realpath(exported.path));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw fault(422, 'Invalid export output');
    await boundedFile(exported.path, MAX_RASTER_BYTES);
    return { path: exported.path, filename: safeDownloadName(exported.filename),
      mime: { geojson: 'application/geo+json', kml: 'application/vnd.google-earth.kml+xml', shp: 'application/zip' }[format],
      warnings: Array.isArray(exported.warnings) ? exported.warnings.filter(value => typeof value === 'string') : [],
      cleanup: () => remove(stage) };
  } catch (error) { await remove(stage); throw error; }
}
