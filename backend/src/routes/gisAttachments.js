import express from 'express';
import multer from 'multer';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import * as attachments from '../services/gisAttachmentService.js';
import { isValidUUID } from '../utils/validators.js';

const router = express.Router({ mergeParams: true });
const handler = action => (req, res, next) => Promise.resolve().then(() => action(req, res)).catch(next);
// Busboy emits partsLimit on equality; six valid parts require a limit of seven.
const upload = multer({ preservePath: true, storage: multer.diskStorage({
  destination: (req, _file, done) => done(null, req.attachmentStage), filename: (_req, _file, done) => done(null, randomUUID())
}), limits: { fileSize: attachments.MAX_ATTACHMENT_BYTES, files: 1, fields: 5, parts: 7, fieldSize: 16384 },
fileFilter: (_req, file, done) => {
  try { attachments.validateAttachmentName(file.originalname); done(null, true); } catch (error) { done(error); }
} }).single('file');

router.use((req, res, next) => {
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !['editor', 'admin'].includes(req.user?.role)) {
    return res.status(403).json({ success: false, message: '需要編輯者或管理員權限才能修改附件' });
  }
  if (![req.params.projectId, req.params.id].every(id => typeof id === 'string' && isValidUUID(id))) {
    return res.status(400).json({ success: false, message: '專案或圖層 ID 格式不正確' });
  }
  next();
});
router.param('attachmentId', (req, res, next, value) => isValidUUID(value) ? next()
  : res.status(400).json({ success: false, message: '附件 ID 格式不正確' }));
router.get('/', handler(async (req, res) => res.json({ success: true,
  data: await attachments.listAttachments(req.params.projectId, req.params.id, req.query.featureId) })));
router.post('/', handler(async (req, res) => {
  req.attachmentStage = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-gis-attachment-'));
  try {
    await new Promise((resolve, reject) => upload(req, res, error => error ? reject(error) : resolve()));
    if (req.body.config !== undefined) {
      try { req.body.config = JSON.parse(req.body.config); } catch { throw Object.assign(new Error('Invalid config'), { status: 400 }); }
    }
    res.status(201).json({ success: true, data: await attachments.createAttachment(req.params.projectId, req.params.id, req.file, req.body, req.user.userId) });
  } finally { await fs.rm(req.attachmentStage, { recursive: true, force: true }); }
}));
router.patch('/:attachmentId', express.json({ limit: '32kb' }), handler(async (req, res) => res.json({ success: true,
  data: await attachments.updateAttachment(req.params.projectId, req.params.id, req.params.attachmentId, req.body) })));
router.delete('/:attachmentId', handler(async (req, res) => {
  await attachments.deleteAttachment(req.params.projectId, req.params.id, req.params.attachmentId); res.json({ success: true });
}));
router.get('/:attachmentId/chart', handler(async (req, res) => res.json({ success: true,
  data: await attachments.getAttachmentChart(req.params.projectId, req.params.id, req.params.attachmentId) })));
router.get('/:attachmentId/file', handler(async (req, res) => {
  const file = await attachments.getAttachmentFile(req.params.projectId, req.params.id, req.params.attachmentId);
  res.type(file.mimeType).download(file.path, file.name, error => {
    if (error && !res.headersSent) res.status(404).json({ success: false, message: '附件不存在或已無法存取' });
    else if (error) res.destroy();
  });
}));
router.use((error, _req, res, _next) => {
  if (res.headersSent) return res.destroy();
  const status = error instanceof multer.MulterError ? error.code === 'LIMIT_FILE_SIZE' ? 413 : 400
    : [400, 404, 409, 413, 415, 422, 503].includes(error.status) ? error.status : 500;
  const messages = { 400: '附件請求格式不正確', 404: '找不到附件、專案或圖層', 409: '附件已被更新，請重新載入後再儲存',
    413: '附件超過大小、資料列數或欄位數限制', 415: '不支援此附件檔案格式', 422: '附件內容無法通過驗證，CSV 須有欄名與資料列',
    503: '附件服務暫時無法使用，請稍後重試', 500: '附件操作失敗，請稍後重試' };
  res.status(status).json({ success: false, message: messages[status] });
});
export default router;
