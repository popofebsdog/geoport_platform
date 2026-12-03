import { Op } from 'sequelize';
import { createHmac } from 'node:crypto';
import { DataFile } from '../models/DataFile.js';
import { FeatureUpload } from '../models/FeatureUpload.js';
import { ProjectShare } from '../models/ProjectShare.js';
import { User } from '../models/User.js';
import { getLayer } from './gisWorkspaceService.js';
import { resolveStoragePath, toStoragePath } from './storageService.js';
import { publicationError, validatePublicationTarget, hashShareSecret, isShareActive, signAssetGrant } from './publicationPolicy.js';

const FILE_LIMIT = 200;
const LAYER_LIMIT = 50;
const REPORT_FEATURE_LIMIT = 100;
const PUBLIC_FEATURE_LIMIT = 10000;
const PUBLIC_BYTES = 8 * 1024 * 1024;
const IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const fileAttributes = ['fileId', 'projectId', 'fileName', 'originalName', 'fileType', 'fileExtension', 'storagePath', 'storageType', 'metadata'];
const photoAttributes = ['upload_id', 'data_files_id', 'feature_id', 'upload_name', 'upload_description', 'original_name',
  'mime_type', 'file_size', 'storage_path', 'created_at', 'feature_properties'];
const denied = () => publicationError(404, '圖層或附件不存在');
const unavailable = () => publicationError(503, '圖資服務暫時無法使用');

export function publicationGISKind(file) {
  const ext = String(file.fileExtension || file.originalName?.match(/\.[^.]+$/)?.[0] || '').toLowerCase();
  if (file.fileType === 'raster' || ['.tif', '.tiff'].includes(ext)) return 'raster';
  if (['vector', 'potential_analysis', 'profile_observation'].includes(file.fileType) || ['.geojson', '.json', '.kml', '.shp', '.zip'].includes(ext)) return 'vector';
  return null;
}

const cleanText = (clean, value, limit = 255) => {
  const result = clean(typeof value === 'string' ? value : value == null ? '' : String(value));
  return typeof result === 'string' ? result.slice(0, limit) : '';
};
const descriptor = (file, clean) => ({ id: file.fileId, name: cleanText(clean, file.fileName || file.originalName),
  kind: publicationGISKind(file), color: /^#[\da-f]{6}$/i.test(file.metadata?.layer_color || '') ? file.metadata.layer_color.toLowerCase() : '#0d9488',
  featureCount: publicationGISKind(file) === 'raster' ? 0 : null });

async function scopedFile(kind, scope, fileId) {
  validatePublicationTarget(kind, fileId);
  if (kind !== 'disaster') throw denied();
  const file = await DataFile.findOne({ where: { fileId, projectId: { [Op.in]: scope.ids }, deletedAt: null }, attributes: fileAttributes, raw: true });
  if (!file || !publicationGISKind(file)) throw denied();
  return file;
}

function featureDTO(feature, index, clean, report = false) {
  const properties = feature.properties || {};
  const featureId = String(properties.ProfileId ?? properties.Id ?? properties.ID ?? properties.fid ?? properties.id ?? feature.id ?? index);
  const id = String(properties.__geoport_uid ?? featureId);
  const label = cleanText(clean, properties.__geoport_label || properties.name || properties.Name || featureId, 500);
  let geometry = feature.geometry;
  if (report && Buffer.byteLength(JSON.stringify(geometry) || '') > 128 * 1024) geometry = null;
  return { type: 'Feature', id, featureId, label, geometry, properties: { ...clean(properties), ProfileId: featureId,
    ...(properties.__geoport_uid != null ? { __geoport_uid: id } : {}),
    ...(typeof properties.__geoport_label === 'string' ? { __geoport_label: cleanText(clean, properties.__geoport_label, 500) } : {}),
    ...(typeof properties.__geoport_annotation === 'boolean' ? { __geoport_annotation: properties.__geoport_annotation } : {}) } };
}

async function vectorData(file) {
  try {
    const layer = await getLayer(file.projectId, file.fileId);
    if (layer.geojson?.type !== 'FeatureCollection' || !Array.isArray(layer.geojson.features)) throw unavailable();
    return layer.geojson;
  } catch (error) {
    throw publicationError([404, 413, 422, 503].includes(error.status) ? error.status : 503, '此圖層目前無法公開讀取');
  }
}

export async function collectScopedGIS(kind, scope, clean) {
  const result = { layers: [], media: [], warnings: [] };
  if (kind !== 'disaster') return result;
  let files;
  try {
    files = await DataFile.findAll({ where: { projectId: { [Op.in]: scope.ids }, deletedAt: null }, attributes: fileAttributes,
      order: [['createdAt', 'ASC']], limit: FILE_LIMIT + 1, raw: true });
  } catch { result.warnings.push('GIS 圖層清單暫時無法讀取'); return result; }
  if (files.length > FILE_LIMIT) result.warnings.push(`GIS 檔案超過 ${FILE_LIMIT} 筆，本次僅列出前 ${FILE_LIMIT} 筆`);
  files = files.slice(0, FILE_LIMIT);
  const selected = files.filter(file => publicationGISKind(file));
  if (selected.length > LAYER_LIMIT) result.warnings.push(`GIS 圖層超過 ${LAYER_LIMIT} 筆，本次僅列出前 ${LAYER_LIMIT} 筆`);
  const labels = new Map();
  for (const file of selected.slice(0, LAYER_LIMIT)) {
    const layer = descriptor(file, clean);
    if (layer.kind === 'vector') {
      try {
        const data = await vectorData(file);
        layer.featureCount = data.features.length;
        layer.features = data.features.slice(0, REPORT_FEATURE_LIMIT).map((feature, index) => featureDTO(feature, index, clean, true));
        for (const feature of layer.features) {
          const key = `${file.fileId}:${feature.featureId}`;
          const names = labels.get(key) || [];
          if (!names.includes(feature.label) && names.length < 5) names.push(feature.label);
          labels.set(key, names);
        }
        if (data.features.length > layer.features.length) result.warnings.push(`${layer.name} 共 ${data.features.length} 個要素，報告節錄前 ${REPORT_FEATURE_LIMIT} 個`);
        if (layer.features.some((feature, index) => feature.geometry === null && data.features[index].geometry !== null)) {
          result.warnings.push(`${layer.name} 部分幾何超過報告上限，已保留其屬性紀錄`);
        }
      } catch { result.warnings.push(`${layer.name} 暫時無法載入，已保留圖層清單`); }
    }
    result.layers.push(layer);
  }
  if (!files.length) return result;
  try {
    const photos = await FeatureUpload.findAll({ where: { data_files_id: { [Op.in]: files.map(file => file.fileId) },
      deleted_at: null, upload_type: 'image', mime_type: { [Op.in]: IMAGE_MIMES } }, attributes: photoAttributes,
    order: [['created_at', 'ASC']], limit: FILE_LIMIT + 1, raw: true });
    if (photos.length > FILE_LIMIT) result.warnings.push(`要素照片超過 ${FILE_LIMIT} 筆，本次僅列出前 ${FILE_LIMIT} 筆`);
    const byId = new Map(files.map(file => [file.fileId, file]));
    result.media = photos.slice(0, FILE_LIMIT).map(photo => {
      const file = byId.get(photo.data_files_id);
      const featureId = cleanText(clean, photo.feature_id);
      return { id: photo.upload_id, collection: 'featurePhotos', fileId: photo.data_files_id, featureId,
        sourceProjectId: file.projectId, layerName: cleanText(clean, file.fileName || file.originalName),
        featureLabel: (labels.get(`${file.fileId}:${featureId}`) || []).join('、') || cleanText(clean, photo.feature_properties?.__geoport_label || featureId),
        name: cleanText(clean, photo.upload_name || photo.original_name),
        description: typeof photo.upload_description === 'string' ? clean(photo.upload_description, 0, 4000) : '',
        mimeType: photo.mime_type, size: Number(photo.file_size) || 0, takenAt: null, uploadedAt: photo.created_at, createdAt: photo.created_at };
    });
  } catch { result.warnings.push('要素照片暫時無法讀取'); }
  return result;
}

export async function getScopedFeaturePhoto(kind, scope, assetId) {
  validatePublicationTarget(kind, assetId);
  if (kind !== 'disaster') throw denied();
  const photo = await FeatureUpload.findOne({ where: { upload_id: assetId, deleted_at: null, upload_type: 'image', mime_type: { [Op.in]: IMAGE_MIMES } },
    attributes: photoAttributes, raw: true });
  if (!photo) throw denied();
  const file = await DataFile.findOne({ where: { fileId: photo.data_files_id, projectId: { [Op.in]: scope.ids }, deletedAt: null }, attributes: ['fileId'], raw: true });
  if (!file) throw denied();
  return { storage_path: photo.storage_path, original_name: photo.original_name, mime_type: photo.mime_type, file_size: photo.file_size };
}

async function rasterSource(kind, scope, file, access) {
  if (!resolveStoragePath(file.storagePath) || file.storageType && file.storageType !== 'local') throw denied();
  const portable = toStoragePath(file.storagePath);
  if (!/\.(tif|tiff)$/i.test(portable)) throw denied();
  let userId = access.user?.userId;
  if (!userId) {
    const share = await ProjectShare.findOne({ where: { token_hash: hashShareSecret(access.shareToken) } });
    if (!isShareActive(share) || share.kind !== kind || share.project_id !== scope.project.id) throw denied();
    userId = share.created_by;
  }
  const user = userId ? await User.findByPk(userId) : null;
  if (!user?.is_active || !user.password_hash || !process.env.JWT_SECRET) throw unavailable();
  const secret = process.env.JWT_SECRET;
  const grant = signAssetGrant({ path: portable, userId: user.user_id,
    credentialVersion: createHmac('sha256', secret).update(user.password_hash).digest('hex') }, secret);
  const origin = trustedURL(process.env.TITILER_ASSET_ORIGIN || 'http://localhost:3001');
  const source = new URL(`${origin.href.replace(/\/$/, '')}/${portable.split('/').map(encodeURIComponent).join('/')}`);
  source.searchParams.set('assetToken', grant);
  return source.href;
}

function trustedURL(value) {
  let url;
  try { url = new URL(value); } catch { throw unavailable(); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw unavailable();
  return url;
}

async function limitedBody(response, maximum) {
  if (Number(response.headers.get('content-length')) > maximum) {
    await response.body?.cancel(); throw unavailable();
  }
  if (!response.body) throw unavailable();
  const reader = response.body.getReader();
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) { await reader.cancel(); throw unavailable(); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size);
  } finally { reader.releaseLock(); }
}

async function rasterRequest(kind, scope, file, route, access, png = false) {
  try {
    const source = await rasterSource(kind, scope, file, access);
    const base = trustedURL(process.env.TITILER_INTERNAL_URL || 'http://127.0.0.1:8080');
    const url = new URL(base.href.replace(/\/$/, '') + route);
    url.searchParams.set('url', source);
    const response = await fetch(url.href, { redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { accept: png ? 'image/png' : 'application/json' } });
    if (!response.ok) { await response.body?.cancel(); throw unavailable(); }
    if (png && !/^image\/png(?:;|$)/i.test(response.headers.get('content-type') || '')) { await response.body?.cancel(); throw unavailable(); }
    const bytes = await limitedBody(response, png ? 2 * 1024 * 1024 : 65536);
    if (png) {
      if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw unavailable();
      return bytes;
    }
    const bounds = JSON.parse(bytes).bounds;
    if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite) || bounds[0] < -180 || bounds[2] > 180 ||
        bounds[1] < -90 || bounds[3] > 90 || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) throw unavailable();
    return bounds;
  } catch (error) { if (error.status === 404) throw error; throw unavailable(); }
}

export async function getScopedGISLayer(kind, scope, fileId, clean, access = {}) {
  const file = await scopedFile(kind, scope, fileId);
  const layer = descriptor(file, clean);
  if (layer.kind === 'raster') return { ...layer, bounds: await rasterRequest(kind, scope, file, '/cog/bounds', access) };
  const data = await vectorData(file);
  if (data.features.length > PUBLIC_FEATURE_LIMIT) throw publicationError(413, '圖層超過公開檢視上限，請先分割圖層');
  const geojson = { type: 'FeatureCollection', features: data.features.map((feature, index) => featureDTO(feature, index, clean)) };
  if (Buffer.byteLength(JSON.stringify(geojson)) > PUBLIC_BYTES) throw publicationError(413, '圖層超過公開檢視上限，請先分割圖層');
  return { ...layer, featureCount: data.features.length, geojson };
}

export async function getScopedRasterTile(kind, scope, fileId, coordinates, access = {}) {
  const values = coordinates.map(value => /^(0|[1-9]\d*)$/.test(String(value)) ? Number(value) : NaN);
  const [z, x, y] = values;
  if (!values.every(Number.isSafeInteger) || z > 22 || x >= 2 ** z || y >= 2 ** z) throw publicationError(400, '無效的地圖磚座標');
  const file = await scopedFile(kind, scope, fileId);
  if (publicationGISKind(file) !== 'raster') throw denied();
  return rasterRequest(kind, scope, file, `/cog/tiles/WebMercatorQuad/${z}/${x}/${y}.png`, access, true);
}
