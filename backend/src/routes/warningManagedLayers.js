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
import * as layers from '../services/warningLayerService.js';

const router = express.Router({ mergeParams: true });
const error = (status, message) => Object.assign(new Error(message), { status });
const handler = action => (req, res, next) => Promise.resolve().then(() => action(req, res)).catch(next);
const success = (res, data, status = 200) => res.status(status).json({ success: true, data });
const editor = (req, _res, next) => next(['admin', 'editor'].includes(req.user?.role) ? undefined : error(403, '需要編輯者或管理員權限'));
const admin = (req, _res, next) => next(req.user?.role === 'admin' ? undefined : error(403, '需要管理員權限'));
const cleanup = req => req.layerUploadStage ? fs.rm(req.layerUploadStage, { recursive: true, force: true }) : Promise.resolve();
const upload = multer({
  preservePath: true,
  storage: {
    _handleFile(req, file, callback) {
      const filename = path.join(req.layerUploadStage, randomUUID());
      const maximum = /\.tiff?$/i.test(file.originalname) ? layers.MAX_RASTER_BYTES : layers.vectorLimit;
      let size = 0;
      const counter = new Transform({ transform(chunk, _encoding, done) {
        size += chunk.length; req.layerUploadBytes += chunk.length;
        done(size > maximum || req.layerUploadBytes > layers.MAX_RASTER_BYTES ? error(413, '上傳資料超過大小限制') : null, chunk);
      } });
      pipeline(file.stream, counter, createWriteStream(filename, { flags: 'wx', mode: 0o600 }))
        .then(() => callback(null, { path: filename, size }))
        .catch(async problem => {
          try { await fs.rm(filename, { force: true }); } finally { callback(problem); }
        });
    },
    _removeFile(_req, file, callback) { fs.rm(file.path, { force: true }).then(() => callback(null), callback); }
  },
  limits: { fileSize: layers.MAX_RASTER_BYTES, files: 20, fields: 8, fieldSize: 4096, parts: 28 },
  fileFilter(req, file, callback) {
    try {
      if (!['files', 'files[]'].includes(file.fieldname)) throw error(400, '上傳欄位格式不正確');
      layers.validateImportName(file.originalname);
      const key = file.originalname.normalize('NFC').toLowerCase();
      if (req.layerUploadNames.has(key)) throw error(400, '上傳檔案名稱重複');
      req.layerUploadNames.add(key); callback(null, true);
    } catch (problem) { callback(problem); }
  }
}).any();

router.use((req, res, next) => {
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }); next();
}, requireDataAccount, (req, _res, next) => next(isValidUUID(req.params.regionId) ? undefined : error(400, '地區識別碼格式不正確')),
express.json({ limit: '32kb' }));
router.param('id', (_req, _res, next, id) => next(isValidUUID(id.startsWith('legacy:') ? id.slice(7) : id) ? undefined : error(400, '圖層識別碼格式不正確')));

const selectors = (req, _res, next) => {
  if (Object.keys(req.query).some(key => !['draft', 'version'].includes(key)) ||
      (req.query.draft !== undefined && !['true', 'false'].includes(req.query.draft)) ||
      (req.query.version !== undefined && (typeof req.query.version !== 'string' || !/^[1-9]\d*$/.test(req.query.version) || !Number.isSafeInteger(Number(req.query.version)))) ||
      (req.query.draft === 'true' && req.query.version !== undefined)) return next(error(400, '圖層版本查詢條件不正確'));
  if (req.query.draft === 'true') return editor(req, _res, next);
  return next();
};
async function receive(req, res, work) {
  if (!req.is('multipart/form-data')) return work([], req.body || {});
  req.layerUploadStage = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-warning-upload-'));
  req.layerUploadNames = new Set(); req.layerUploadBytes = 0;
  const abort = () => { cleanup(req).catch(() => {}); };
  req.once('aborted', abort);
  try {
    await new Promise((resolve, reject) => upload(req, res, problem => problem ? reject(problem) : resolve()));
    const payload = { ...req.body };
    if (payload.revision !== undefined) {
      if (!/^[1-9]\d*$/.test(payload.revision) || !Number.isSafeInteger(Number(payload.revision))) throw error(400, '修訂版號格式不正確');
      payload.revision = Number(payload.revision);
    }
    return await work(req.files || [], payload);
  } finally { req.off('aborted', abort); await cleanup(req); }
}

router.get('/', handler(async (req, res) => success(res, await layers.listLayers(req.params.regionId))));
router.post('/', editor, handler(async (req, res) => {
  await layers.assertRegion(req.params.regionId);
  success(res, await receive(req, res, (files, payload) => layers.importLayer(req.params.regionId, files, payload, req.user)), 201);
}));
router.get('/:id', handler(async (req, res) => success(res, await layers.getLayerDetail(req.params.regionId, req.params.id, req.user))));
router.patch('/:id', editor, handler(async (req, res) => success(res, await layers.patchLayer(req.params.regionId, req.params.id, req.body, req.user))));
router.delete('/:id', editor, handler(async (req, res) => success(res, await layers.disableLayer(req.params.regionId, req.params.id, req.body, req.user))));
router.post('/:id/publish', admin, handler(async (req, res) => success(res, await layers.publishLayer(req.params.regionId, req.params.id, req.body, req.user))));
router.post('/:id/rollback', admin, handler(async (req, res) => success(res, await layers.rollbackLayer(req.params.regionId, req.params.id, req.body, req.user))));
router.get('/:id/versions', handler(async (req, res) => success(res, await layers.listLayerVersions(req.params.regionId, req.params.id))));
router.get('/:id/versions/:version', handler(async (req, res) => success(res, await layers.getLayerVersion(req.params.regionId, req.params.id, req.params.version))));
router.post('/:id/versions', editor, handler(async (req, res) => {
  await layers.assertRegion(req.params.regionId);
  success(res, await receive(req, res, (files, payload) => layers.importLayerVersion(req.params.regionId, req.params.id, files, payload, req.user)), 201);
}));
router.get('/:id/data', selectors, handler(async (req, res) => success(res, await layers.getLayerData(req.params.regionId, req.params.id, req.query, req.user))));
router.get('/:id/tiles/:z/:x/:y.png', selectors, handler(async (req, res) => {
  const { regionId, id, z, x, y } = req.params;
  res.type('image/png').send(await layers.getLayerTile(regionId, id, [z, x, y], req.query, req.user));
}));
router.get('/:id/download', selectors, handler(async (req, res) => {
  const download = await layers.downloadLayer(req.params.regionId, req.params.id, req.query, req.user);
  let cleaned = false;
  const finish = () => { if (!cleaned) { cleaned = true; download.cleanup().catch(() => {}); } };
  res.once('finish', finish); res.once('close', finish);
  res.download(download.path, download.filename, problem => {
    finish();
    if (problem && !res.headersSent) res.status(503).json({ success: false, message: '原始檔案暫時無法下載，請稍後重試' });
    else if (problem) res.destroy();
  });
}));
router.use((problem, _req, res, _next) => {
  if (res.headersSent) return res.destroy();
  const status = problem instanceof multer.MulterError ? (problem.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
    : problem.type === 'entity.too.large' ? 413 : [400, 401, 403, 404, 409, 413, 415, 422, 503].includes(problem.status) ? problem.status : 500;
  const messages = { 400: '圖資請求格式不正確', 401: '請先登入', 403: '目前帳號沒有此操作權限', 404: '找不到地區、圖層或版本',
    409: '圖層已被更新，請重新載入後再儲存', 413: '檔案或整批上傳資料超過大小限制', 415: '不支援此圖資檔案格式',
    422: '圖資內容或座標系統無法通過驗證', 503: '圖資服務暫時無法使用，請稍後重試', 500: '圖資操作失敗，請稍後重試' };
  res.status(status).json({ success: false, message: messages[status] });
});
export default router;
