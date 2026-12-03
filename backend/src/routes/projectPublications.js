import express from 'express';
import rateLimit from 'express-rate-limit';
import { DataFile } from '../models/DataFile.js';
import { WarningRegionLayer } from '../models/WarningRegionLayer.js';
import { PublicationMedia } from '../models/PublicationRecords.js';
import { validatePublicationTarget, publicationError, signAssetGrant } from '../services/publicationPolicy.js';
import * as snapshotService from '../services/projectSnapshotService.js';
import { createProjectShare, listProjectShares, revokeProjectShare, resolveProjectShare } from '../services/projectShareService.js';
import { loadReportPhotos, renderProjectReport } from '../services/projectReportService.js';
import { toStoragePath } from '../services/storageService.js';
import { createLogger } from '../utils/logger.js';
import { requireDataAccount } from '../middleware/privateDataAccess.js';
import { getScopedGISLayer, getScopedRasterTile } from '../services/scopedGISPublicationService.js';
import * as gisAttachments from '../services/gisAttachmentService.js';

const { getProjectSnapshot, resolvePublicationAsset } = snapshotService;

const log = createLogger('project-publications');
const endpoint = handler => (req, res, next) => Promise.resolve(handler(req, res)).catch(next);
const gisEndpoint = handler => (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  return Promise.resolve().then(() => handler(req, res)).catch(error => {
    if (res.headersSent) return res.destroy();
    const status = [400, 404, 413, 422, 503].includes(error.status) ? error.status : 503;
    const messages = { 400: '圖層或地圖磚請求格式不正確', 404: '圖層不存在或已無法存取',
      413: '圖層超過公開檢視上限', 422: '圖層目前無法通過公開檢視驗證', 503: '圖資服務暫時無法使用' };
    res.status(status).json({ success: false, message: messages[status] });
  });
};
const mutationLimit = rateLimit({ windowMs: 3600000, limit: 30, standardHeaders: true, legacyHeaders: false });
const exportLimit = rateLimit({ windowMs: 60000, limit: 10, standardHeaders: true, legacyHeaders: false });
const isRasterTile = req => /^\/gis\/layers\/[a-f\d-]+\/tiles\/\d+\/\d+\/\d+\.png\/?$/i.test(req.path);
const guestLimit = rateLimit({ windowMs: 60000, limit: 120, standardHeaders: true, legacyHeaders: false, skip: isRasterTile });
const guestTileLimit = rateLimit({ windowMs: 60000, limit: 600, standardHeaders: true, legacyHeaders: false, skip: req => !isRasterTile(req) });
const editor = (req, res, next) => ['admin', 'editor'].includes(req.user?.role)
  ? next() : res.status(403).json({ success: false, message: '僅管理者或編輯者可管理分享連結' });

export const projectPublications = express.Router();
projectPublications.use(requireDataAccount);
const access = req => ({ user: req.user, shareToken: req.get('X-Share-Token') });
const scopedLayer = async (req, res, kind, id) => {
  const scope = await snapshotService.publicationScope(kind, id);
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  res.json({ success: true, data: await getScopedGISLayer(kind, scope, req.params.fileId, snapshotService.cleanInspection, access(req)) });
};
const scopedTile = async (req, res, kind, id) => {
  if (Object.keys(req.query).length) throw publicationError(400, '地圖磚不接受自訂來源');
  const scope = await snapshotService.publicationScope(kind, id);
  const bytes = await getScopedRasterTile(kind, scope, req.params.fileId, [req.params.z, req.params.x, req.params.y], access(req));
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).type('image/png').send(bytes);
};

function attachmentReadRoutes(router, prefix, target) {
  const context = async req => {
    const { kind, id } = target(req);
    return snapshotService.publicationAttachmentScope(kind, id, req.params.fileId);
  };
  router.get(`${prefix}/attachments`, gisEndpoint(async (req, res) => {
    const scope = await context(req);
    res.json({ success: true, data: await gisAttachments.listAttachments(scope.projectId, scope.layerId, req.query.featureId, { publicOnly: true }) });
  }));
  router.get(`${prefix}/attachments/:attachmentId/chart`, gisEndpoint(async (req, res) => {
    const scope = await context(req);
    res.json({ success: true, data: await gisAttachments.getAttachmentChart(scope.projectId, scope.layerId, req.params.attachmentId, { publicOnly: true }) });
  }));
  router.get(`${prefix}/attachments/:attachmentId/file`, gisEndpoint(async (req, res) => {
    const scope = await context(req);
    const file = await gisAttachments.getAttachmentFile(scope.projectId, scope.layerId, req.params.attachmentId, { publicOnly: true });
    res.type(file.mimeType).sendFile(file.path, error => {
      if (error && !res.headersSent) res.status(404).json({ success: false, message: '附件不存在或已無法存取' });
      else if (error) res.destroy();
    });
  }));
}
projectPublications.use('/:kind/:id', (req, res, next) => {
  try { validatePublicationTarget(req.params.kind, req.params.id); next(); } catch (error) { next(error); }
});
projectPublications.get('/:kind/:id', endpoint(async (req, res) => {
  res.json({ success: true, data: await getProjectSnapshot(req.params.kind, req.params.id) });
}));
projectPublications.get('/:kind/:id/gis/layers/:fileId', gisEndpoint((req, res) => scopedLayer(req, res, req.params.kind, req.params.id)));
projectPublications.get('/:kind/:id/gis/layers/:fileId/tiles/:z/:x/:y.png', gisEndpoint((req, res) => scopedTile(req, res, req.params.kind, req.params.id)));
attachmentReadRoutes(projectPublications, '/:kind/:id/gis/layers/:fileId', req => req.params);
projectPublications.get('/:kind/:id/shares', editor, endpoint(async (req, res) => {
  res.json({ success: true, data: await listProjectShares(req.params.kind, req.params.id) });
}));
projectPublications.post('/:kind/:id/shares', editor, mutationLimit, endpoint(async (req, res) => {
  res.status(201).json({ success: true, data: await createProjectShare(req.params.kind, req.params.id, req.user) });
}));
projectPublications.delete('/:kind/:id/shares/:shareId', editor, endpoint(async (req, res) => {
  validatePublicationTarget(req.params.kind, req.params.shareId);
  await revokeProjectShare(req.params.kind, req.params.id, req.params.shareId);
  res.json({ success: true });
}));
projectPublications.get('/:kind/:id/assets/:collection/:assetId', endpoint(async (req, res) => {
  const asset = await resolvePublicationAsset(req.params.kind, req.params.id, req.params.collection, req.params.assetId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.type(asset.mimeType).sendFile(asset.path);
}));
projectPublications.get('/:kind/:id/report/:format', exportLimit, endpoint(async (req, res) => {
  if (!['pdf', 'docx'].includes(req.params.format)) throw publicationError(400, '報告格式必須為 PDF 或 Word');
  const snapshot = await getProjectSnapshot(req.params.kind, req.params.id);
  const { photos, warnings } = await loadReportPhotos(snapshot);
  const buffer = await renderProjectReport({ ...snapshot, warnings: [...snapshot.warnings, ...warnings] }, req.params.format, { photos });
  const name = `${snapshot.project.name.replace(/[\r\n/\\]/g, '_').slice(0, 100)}.${req.params.format}`;
  log.info('Project report exported', { kind: req.params.kind, targetId: req.params.id, format: req.params.format, bytes: buffer.length });
  res.setHeader('Content-Disposition', `attachment; filename="project-report.${req.params.format}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.type(req.params.format === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document').send(buffer);
}));

export const sharedProject = express.Router();
sharedProject.use((req, res, next) => {
  res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  if (!['GET', 'HEAD'].includes(req.method)) return res.status(405).set('Allow', 'GET, HEAD').json({ success: false, message: '分享頁僅供唯讀檢視' });
  next();
});
sharedProject.use(guestLimit, guestTileLimit, (req, res, next) => {
  resolveProjectShare(req.get('X-Share-Token')).then(share => { req.projectShare = share; next(); })
    .catch(error => next([400, 404].includes(error.status) ? publicationError(404, '分享連結已失效或不存在') : error));
});
sharedProject.get('/', endpoint(async (req, res) => {
  const { kind, id, expiresAt } = req.projectShare;
  res.json({ success: true, data: { ...await getProjectSnapshot(kind, id), expiresAt } });
}));
sharedProject.get('/gis/layers/:fileId', gisEndpoint((req, res) => scopedLayer(req, res, req.projectShare.kind, req.projectShare.id)));
sharedProject.get('/gis/layers/:fileId/tiles/:z/:x/:y.png', gisEndpoint((req, res) => scopedTile(req, res, req.projectShare.kind, req.projectShare.id)));
attachmentReadRoutes(sharedProject, '/gis/layers/:fileId', req => req.projectShare);
sharedProject.get('/assets/:collection/:assetId', endpoint(async (req, res) => {
  const { kind, id } = req.projectShare;
  const asset = await resolvePublicationAsset(kind, id, req.params.collection, req.params.assetId, { anonymous: true });
  if (req.params.collection === 'files' && (/\.tiff?$/i.test(asset.path) || /^image\/tiff$/i.test(asset.mimeType))) {
    throw publicationError(404, '影像請透過範圍限定的地圖磚讀取');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.type(asset.mimeType).sendFile(asset.path);
}));

export const projectAssets = express.Router();
projectAssets.get('/sign', endpoint(async (req, res) => {
  const input = req.query.path;
  if (typeof input !== 'string' || input.length > 1024 || !/^(uploads|data)\//.test(input) || input.split('/').includes('..') || input.includes('\\')) {
    throw publicationError(400, '無效的附件路徑');
  }
  const storagePath = toStoragePath(input);
  const exists = await DataFile.findOne({ where: { storagePath }, attributes: ['fileId'], raw: true }) ||
    await PublicationMedia.findOne({ where: { storage_path: storagePath, deleted_at: null }, attributes: ['media_id'], raw: true }) ||
    await WarningRegionLayer.findOne({ where: { storage_path: storagePath, is_active: true }, attributes: ['layer_id'], raw: true });
  if (!exists) throw publicationError(404, '附件不存在');
  const assetToken = signAssetGrant({ path: storagePath, userId: req.user.userId, credentialVersion: req.authCredentialVersion }, process.env.JWT_SECRET);
  res.json({ success: true, data: { assetToken, expiresAt: new Date(Date.now() + 300000).toISOString() } });
}));
