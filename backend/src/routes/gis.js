import express from 'express';
import multer from 'multer';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { requireDataAccount } from '../middleware/privateDataAccess.js';
import { isValidUUID } from '../utils/validators.js';
import * as workspace from '../services/gisWorkspaceService.js';
import gisAttachments from './gisAttachments.js';
import gisGeometry from './gisGeometry.js';

const router = express.Router();
const handler = action => (req, res, next) => Promise.resolve().then(() => action(req, res)).catch(next);
const cleanup = req => req.gisUploadStage ? fs.rm(req.gisUploadStage, { recursive: true, force: true }) : Promise.resolve();
export function countUploadBytes(req, bytes) {
  req.gisUploadBytes = (req.gisUploadBytes || 0) + bytes;
  if (req.gisUploadBytes > workspace.MAX_RASTER_BYTES) throw Object.assign(new Error('Upload too large'), { status: 413 });
}
const upload = multer({
  preservePath: true,
  storage: {
    _handleFile(req, file, callback) {
      const filename = path.join(req.gisUploadStage, randomUUID());
      const ext = path.extname(file.originalname).toLowerCase();
      const limit = ['.tif', '.tiff'].includes(ext) ? workspace.MAX_RASTER_BYTES : workspace.vectorLimit;
      let size = 0;
      const counter = new Transform({ transform(chunk, _encoding, done) {
        size += chunk.length;
        try {
          countUploadBytes(req, chunk.length);
          done(size > limit ? Object.assign(new Error('Upload too large'), { status: 413 }) : null, chunk);
        } catch (error) { done(error); }
      } });
      pipeline(file.stream, counter, createWriteStream(filename, { flags: 'wx', mode: 0o600 }))
        .then(() => callback(null, { path: filename, size }))
        .catch(async error => {
          try { await fs.rm(filename, { force: true }); } finally { callback(error); }
        });
    },
    _removeFile(_req, file, callback) { fs.rm(file.path, { force: true }).then(() => callback(null), callback); }
  },
  limits: { fileSize: workspace.MAX_RASTER_BYTES, files: 20, fields: 0, parts: 21 },
  fileFilter(req, file, callback) {
    try {
      workspace.validateImportName(file.originalname);
      const name = file.originalname.normalize('NFC').toLowerCase();
      if (req.gisUploadNames.has(name)) throw Object.assign(new Error('Duplicate filename'), { status: 400 });
      req.gisUploadNames.add(name);
      callback(null, true);
    } catch (error) { callback(error); }
  }
}).array('files', 20);

router.use((req, res, next) => {
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  next();
}, requireDataAccount, (req, res, next) => {
  const calculation = req.method === 'POST' && /^\/[^/]+\/tools\/measure\/?$/i.test(req.path);
  if (!calculation && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !['editor', 'admin'].includes(req.user?.role)) {
    return res.status(403).json({ success: false, message: '需要編輯者或管理員權限才能修改資料' });
  }
  next();
});
router.param('projectId', (req, res, next, value) => isValidUUID(value) ? next() : res.status(400).json({ success: false, message: '專案 ID 格式不正確' }));
router.param('id', (req, res, next, value) => isValidUUID(value) ? next() : res.status(400).json({ success: false, message: '圖層 ID 格式不正確' }));

router.use('/:projectId/tools', gisGeometry);
router.use('/:projectId/layers/:id/attachments', gisAttachments);

router.get('/:projectId', handler(async (req, res) => res.json({ success: true, data: await workspace.listWorkspace(req.params.projectId) })));
router.get('/:projectId/layers/:id', handler(async (req, res) => res.json({ success: true, data: await workspace.getLayer(req.params.projectId, req.params.id) })));
router.post('/:projectId/import', handler(async (req, res) => {
  await workspace.assertProject(req.params.projectId);
  req.gisUploadStage = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-gis-upload-'));
  req.gisUploadNames = new Set();
  req.gisUploadBytes = 0;
  const onAbort = () => { cleanup(req).catch(() => {}); };
  req.once('aborted', onAbort);
  try {
    await new Promise((resolve, reject) => upload(req, res, error => error ? reject(error) : resolve()));
    const layers = await workspace.importFiles(req.params.projectId, req.files, req.user.userId);
    await cleanup(req);
    res.status(201).json({ success: true, data: { layers } });
  } finally { req.off('aborted', onAbort); await cleanup(req); }
}));
router.post('/:projectId/layers', express.json({ limit: workspace.vectorLimit }), handler(async (req, res) => {
  res.status(201).json({ success: true, data: await workspace.createLayer(req.params.projectId, req.body, req.user.userId) });
}));
router.put('/:projectId/layers/:id', express.json({ limit: workspace.vectorLimit }), handler(async (req, res) => {
  res.json({ success: true, data: await workspace.updateLayer(req.params.projectId, req.params.id, req.body) });
}));
router.delete('/:projectId/layers/:id', handler(async (req, res) => {
  await workspace.deleteLayer(req.params.projectId, req.params.id);
  res.json({ success: true });
}));
router.get('/:projectId/layers/:id/export', handler(async (req, res) => {
  const exported = await workspace.exportLayer(req.params.projectId, req.params.id, req.query.format || 'geojson');
  let cleaned = false;
  const finish = () => {
    if (cleaned) return;
    cleaned = true;
    exported.cleanup().catch(() => {});
  };
  res.once('finish', finish);
  res.once('close', finish);
  res.set('Access-Control-Expose-Headers', 'X-GeoPort-Warning, Content-Disposition');
  if (exported.warnings?.length) res.set('X-GeoPort-Warning', encodeURIComponent(exported.warnings.join('; ')));
  res.type(exported.mime);
  res.download(exported.path, exported.filename, error => {
    finish();
    if (error && !res.headersSent) res.status(500).json({ success: false, message: '圖資匯出失敗' });
    else if (error) res.destroy();
  });
}));

router.use((error, _req, res, _next) => {
  if (res.headersSent) return res.destroy();
  const status = error instanceof multer.MulterError ? (error.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
    : [400, 404, 409, 413, 415, 422, 503].includes(error.status) ? error.status : 500;
  const messages = { 400: '圖資請求格式不正確', 404: '找不到專案或圖層', 409: '圖層已被更新，請重新載入後再儲存',
    413: '檔案或整批上傳資料超過大小限制', 415: '不支援此圖資檔案格式', 422: '圖資無法通過驗證，請檢查檔案內容與座標系統',
    503: '圖資處理服務暫時無法使用，請稍後重試', 500: '圖資操作失敗，請稍後重試' };
  const message = status === 422 && error.code === 'GIS_ORIGINAL_SHP_REQUIRES_ZIP'
    ? '原始 SHP 需要配套檔案，請選擇 SHP 匯出下載完整 ZIP。' : messages[status];
  res.status(status).json({ success: false, message });
});
export default router;
