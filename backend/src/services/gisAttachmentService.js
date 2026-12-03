import fs from 'node:fs/promises';
import { createReadStream, constants } from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { Op } from 'sequelize';
import { sequelize } from '../config/database.js';
import { DataFile } from '../models/DataFile.js';
import * as workspace from './gisWorkspaceService.js';
import { resolveStoragePath, toStoragePath, storageConfig } from './storageService.js';
import { validateUploadContent } from '../middleware/secureUpload.js';
import { readCSV, parseCSVNumber } from './csvService.js';
import { isValidUUID } from '../utils/validators.js';

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const csvOptions = { strict: true, maxBytes: MAX_ATTACHMENT_BYTES, maxRows: 50000, maxColumns: 64 };
const imageExtensions = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const timeFormats = new Set(['auto', 'YYYY-MM-DD', 'YYYY/MM/DD', 'YYYY-MM-DD HH:mm:ss', 'YYYY/MM/DD HH:mm:ss', 'YYYYMMDD']);
const fault = (status, message = 'Invalid attachment request') => Object.assign(new Error(message), { status });
const metadata = row => row.metadata?.gisAttachment;
const checkId = id => { if (typeof id !== 'string' || !isValidUUID(id)) throw fault(400); };

export function validateAttachmentName(name) {
  if (typeof name !== 'string' || !name || Buffer.byteLength(name) > 240 || /[\x00-\x1f\x7f/\\:%]/.test(name) ||
      name.startsWith('.') || name.endsWith('.') || name.endsWith(' ')) throw fault(400);
  const ext = path.extname(name).toLowerCase();
  if (ext !== '.csv' && !imageExtensions.has(ext)) throw fault(415);
  return ext;
}

function text(value, limit, required = false) {
  if (typeof value !== 'string' || value.length > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) || required && !value.trim()) throw fault(400);
  return value.trim();
}

function featureKey(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 255 || /[\x00-\x1f\x7f/\\]/.test(value)) throw fault(400);
  return value;
}

async function parent(projectId, layerId, transaction) {
  checkId(projectId); checkId(layerId);
  await workspace.assertProject(projectId, transaction);
  const row = await DataFile.findOne({ where: { projectId, fileId: layerId, deletedAt: null },
    ...(transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {}) });
  const ext = String(row?.fileExtension || path.extname(row?.originalName || '')).toLowerCase();
  if (!row || metadata(row) || !(['vector', 'raster', 'potential_analysis', 'profile_observation'].includes(row.fileType) ||
      ['.json', '.geojson', '.kml', '.shp', '.zip', '.tif', '.tiff'].includes(ext)) ||
      row.storageType && row.storageType !== 'local' || !resolveStoragePath(row.storagePath)) throw fault(404);
  return row;
}

async function assertFeature(projectId, layerId, featureId) {
  if (featureId === null) return;
  const layer = await workspace.getLayer(projectId, layerId);
  const found = layer.geojson?.features?.some(feature => {
    const properties = feature.properties || {};
    return String(properties.__geoport_uid ?? properties.ProfileId ?? '') === featureId;
  });
  if (!found) throw fault(404);
}

async function attachment(projectId, layerId, attachmentId, transaction) {
  checkId(attachmentId);
  await parent(projectId, layerId, transaction);
  const row = await DataFile.findOne({ where: { projectId, parentFileId: layerId, fileId: attachmentId, deletedAt: null },
    ...(transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {}) });
  const info = row && metadata(row);
  if (!info || !['csv', 'image'].includes(info.kind) || row.fileType !== info.kind) throw fault(404);
  await assertFeature(projectId, layerId, featureKey(info.featureId));
  return row;
}

function configFor(value, headers) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['xColumn', 'yColumns', 'xType', 'timeFormat', 'unit'].includes(key))) throw fault(400);
  const { xColumn, yColumns, xType = 'category', timeFormat = 'auto', unit = '' } = value;
  if (typeof xColumn !== 'string' || !headers.includes(xColumn) || !Array.isArray(yColumns) || !yColumns.length ||
      yColumns.length > 6 || new Set(yColumns).size !== yColumns.length || yColumns.some(name => typeof name !== 'string' || name === xColumn || !headers.includes(name)) ||
      !['datetime', 'number', 'category'].includes(xType) || !timeFormats.has(timeFormat)) throw fault(400);
  return { xColumn, yColumns, xType, timeFormat, unit: text(unit, 100) };
}

function descriptor(row, publicOnly = false) {
  const info = metadata(row);
  const result = { id: row.fileId, kind: info.kind === 'csv' ? 'chart' : 'photo', name: row.fileName, description: info.description || '',
    originalName: row.originalName, mimeType: row.mimeType, createdAt: row.createdAt, revision: info.revision, featureId: info.featureId ?? null };
  if (info.kind === 'csv') Object.assign(result, { config: info.config,
    headers: publicOnly ? [...new Set([info.config.xColumn, ...info.config.yColumns])] : info.headers, rowCount: info.rowCount });
  return result;
}

async function regularFile(filename) {
  const stat = await fs.lstat(filename).catch(() => { throw fault(404); });
  if (!stat.isFile() || stat.isSymbolicLink()) throw fault(400);
  if (stat.size > MAX_ATTACHMENT_BYTES) throw fault(413);
  if (!stat.size) throw fault(422);
  return stat;
}

async function storedPath(row) {
  if (row.storageType && row.storageType !== 'local') throw fault(404);
  const filename = resolveStoragePath(row.storagePath);
  if (!filename) throw fault(404);
  await regularFile(filename);
  return filename;
}

export async function listAttachments(projectId, layerId, target = null, { publicOnly = false } = {}) {
  const key = featureKey(target);
  await parent(projectId, layerId); await assertFeature(projectId, layerId, key);
  const rows = await DataFile.findAll({ where: { projectId, parentFileId: layerId, deletedAt: null,
    [Op.or]: ['csv', 'image'].map(kind => ({ fileType: kind,
      metadata: { [Op.contains]: { gisAttachment: { featureId: key, kind } } } }))
  }, order: [['createdAt', 'ASC']], limit: 501 });
  if (rows.length > 500) throw fault(413);
  return { attachments: rows.filter(row => metadata(row) && ['csv', 'image'].includes(metadata(row).kind) &&
    metadata(row).kind === row.fileType && (metadata(row).featureId ?? null) === key).map(row => descriptor(row, publicOnly)) };
}

export async function createAttachment(projectId, layerId, file, payload, uploaderId) {
  await parent(projectId, layerId);
  if (!payload || Object.keys(payload).some(key => !['kind', 'name', 'description', 'featureId', 'config'].includes(key)) || !file?.path) throw fault(400);
  const ext = validateAttachmentName(file.originalname);
  const kind = ext === '.csv' ? 'csv' : 'image';
  if (payload.kind !== (kind === 'csv' ? 'chart' : 'photo')) throw fault(400);
  const name = text(payload.name ?? file.originalname, 255, true), description = text(payload.description ?? '', 4000);
  const key = featureKey(payload.featureId);
  await assertFeature(projectId, layerId, key);
  const stat = await regularFile(file.path);
  let mimeType;
  try { mimeType = await validateUploadContent(file.path, file.originalname); } catch { throw fault(422); }
  const info = { kind, featureId: key, revision: 1, description };
  if (kind === 'csv') {
    const { headers, rows } = await readCSV(file.path, [], false, csvOptions);
    if (headers.length < 2 || !rows.length) throw fault(422);
    info.headers = headers; info.rowCount = rows.length;
    info.config = configFor(payload.config ?? { xColumn: headers[0], yColumns: headers.slice(1, 7) }, headers);
  } else if (payload.config !== undefined) throw fault(400);
  let owned;
  try {
    return await sequelize.transaction(async transaction => {
      await parent(projectId, layerId, transaction); await assertFeature(projectId, layerId, key);
      owned = resolveStoragePath(path.join(storageConfig.uploadsRoot, 'data/gis-attachments', randomUUID()));
      if (!owned) throw fault(503);
      await fs.mkdir(owned, { recursive: true, mode: 0o700 });
      const destination = path.join(owned, `original${ext}`);
      await fs.copyFile(file.path, destination, constants.COPYFILE_EXCL);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(destination)) hash.update(chunk);
      const row = await DataFile.create({ fileId: randomUUID(), projectId, parentFileId: layerId, fileName: name,
        originalName: file.originalname, fileExtension: ext, fileType: kind, mimeType, fileSize: stat.size,
        storagePath: toStoragePath(destination), storageType: 'local', fileHash: hash.digest('hex'), uploaderId, uploadDate: new Date(),
        isPublic: false, accessLevel: 'private', hasSpatialData: false, processingStatus: 'completed', validationStatus: 'valid',
        metadata: { gisAttachment: info } }, { transaction });
      return descriptor(row);
    });
  } catch (error) {
    if (owned) await fs.rm(owned, { recursive: true, force: true });
    throw error;
  }
}

export async function updateAttachment(projectId, layerId, attachmentId, payload) {
  if (!payload || !Number.isSafeInteger(payload.revision) || payload.revision < 1 ||
      Object.keys(payload).some(key => !['revision', 'name', 'description', 'config'].includes(key))) throw fault(400);
  return sequelize.transaction(async transaction => {
    const row = await attachment(projectId, layerId, attachmentId, transaction);
    const info = { ...metadata(row) };
    if (info.revision !== payload.revision) throw fault(409);
    const name = payload.name === undefined ? row.fileName : text(payload.name, 255, true);
    if (payload.description !== undefined) info.description = text(payload.description, 4000);
    if (payload.config !== undefined) {
      if (info.kind !== 'csv') throw fault(400);
      info.config = configFor(payload.config, info.headers);
    }
    info.revision++;
    await row.update({ fileName: name, metadata: { ...row.metadata, gisAttachment: info } }, { transaction });
    return descriptor(row);
  });
}

export async function deleteAttachment(projectId, layerId, attachmentId) {
  await sequelize.transaction(async transaction => {
    const row = await attachment(projectId, layerId, attachmentId, transaction);
    await row.destroy({ transaction });
  });
}

// Explicit date layouts avoid JS Date's locale guessing and invalid-day rollover.
function datetime(value, format) {
  const input = String(value ?? '').trim();
  let match;
  if (format === 'YYYYMMDD' || format === 'auto' && /^\d{8}$/.test(input)) {
    match = /^(\d{4})(\d{2})(\d{2})$/.exec(input);
  } else {
    const separator = format.includes('/') ? '/' : '-';
    const dateOnly = ['YYYY-MM-DD', 'YYYY/MM/DD'].includes(format);
    const timeRequired = format.includes('HH');
    if (format === 'auto') match = /^(\d{4})([-/])(\d{2})\2(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(input);
    else match = new RegExp(`^(\\d{4})(${separator})(\\d{2})\\2(\\d{2})${dateOnly ? '' : '(?: (\\d{2}):(\\d{2}):(\\d{2}))' + (timeRequired ? '' : '?')}$`).exec(input);
    if (match) match = [match[0], match[1], match[3], match[4], ...match.slice(5)];
  }
  if (!match) return null;
  const [, yearText, monthText, dayText, h = '0', m = '0', s = '0', fraction = '', zone = '+08:00'] = match;
  const [year, month, day, hour, minute, second] = [yearText, monthText, dayText, h, m, s].map(Number);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate() || hour > 23 || minute > 59 || second > 59) return null;
  let offset = 480;
  if (zone === 'Z') offset = 0;
  else {
    const parts = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
    if (!parts || Number(parts[2]) > 14 || Number(parts[3]) > 59 || Number(parts[2]) === 14 && Number(parts[3]) !== 0) return null;
    offset = (Number(parts[2]) * 60 + Number(parts[3])) * (parts[1] === '-' ? -1 : 1);
  }
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second, Math.round(Number(fraction || 0) * 1000)) - offset * 60000).toISOString();
}

export async function getAttachmentChart(projectId, layerId, attachmentId, { publicOnly = false } = {}) {
  const row = await attachment(projectId, layerId, attachmentId);
  const info = metadata(row);
  if (info.kind !== 'csv') throw fault(404);
  const config = configFor(info.config, info.headers);
  const selected = [...new Set([config.xColumn, ...config.yColumns])];
  const { headers, rows } = await readCSV(await storedPath(row), selected, false, csvOptions);
  const series = config.yColumns.map(name => ({ name, data: [] }));
  let skipped = 0, missing = 0;
  for (const record of rows) {
    const value = record[config.xColumn];
    const x = config.xType === 'datetime' ? datetime(value, config.timeFormat)
      : config.xType === 'number' ? parseCSVNumber(value) : value.trim() || null;
    if (x === null) { skipped++; continue; }
    for (const item of series) {
      const y = parseCSVNumber(record[item.name]); if (y === null) missing++;
      item.data.push({ x, y });
    }
  }
  const warnings = [];
  if (skipped) warnings.push(`${skipped} 列的 X 軸資料無效或缺漏，已略過`);
  if (missing) warnings.push(`${missing} 筆數值無效或缺漏，已保留為空值`);
  return { headers: publicOnly ? selected : headers, config, xType: config.xType, series, warnings,
    rowCount: rows.length, plottedCount: rows.length - skipped };
}

export async function getAttachmentFile(projectId, layerId, attachmentId, { publicOnly = false } = {}) {
  const row = await attachment(projectId, layerId, attachmentId);
  if (publicOnly && metadata(row).kind !== 'image') throw fault(404);
  const filename = await storedPath(row);
  if (publicOnly) {
    if (!imageExtensions.has(path.extname(row.originalName || '').toLowerCase())) throw fault(404);
    try {
      const mime = await validateUploadContent(filename, row.originalName);
      if (mime !== row.mimeType) throw fault(404);
    } catch { throw fault(404); }
  }
  return { path: filename, name: row.originalName, mimeType: row.mimeType };
}
