import { jest, test, expect, beforeAll, afterAll } from '@jest/globals';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import sharp from 'sharp';
import CFB from 'cfb';
import ExcelJS from 'exceljs';

const originalEnv = process.env;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-upload-security-'));
process.env = { ...process.env, UPLOADS_ROOT: path.join(root, 'uploads'), DATA_ROOT: path.join(root, 'data') };
const { storageConfig, ensureLocalStorageRoots, resolveStoragePath } = await import('../src/services/storageService.js');
const { upload, uploadChildProjectMedia } = await import('../src/controllers/childProjectMediaController.js');
const { serveMonitoringFile } = await import('../src/controllers/warningRegionController.js');
const { pool, sequelize } = await import('../src/config/database.js');
const { PublicationMedia } = await import('../src/models/PublicationRecords.js');
const { validateUploadFile, createMulterFileFilter } = await import('../src/config/uploadPolicy.js');
const { default: multer, validateUploadContent, cleanupUploads } = await import('../src/middleware/secureUpload.js');
const { requireStoredAsset } = await import('../src/middleware/privateDataAccess.js');
const id = '11111111-1111-4111-8111-111111111111';
let server, base;
beforeAll(async () => {
  await ensureLocalStorageRoots();
  jest.spyOn(pool, 'query').mockResolvedValue({ rows: [{ media_id: id }] });
  jest.spyOn(sequelize, 'transaction').mockImplementation(async callback => callback({}));
  jest.spyOn(PublicationMedia, 'create').mockResolvedValue({ media_id: id });
  const app = express();
  app.post('/media/:projectId', upload.array('file', 20), uploadChildProjectMedia);
  app.get('/monitoring', serveMonitoringFile);
  app.use('/uploads', requireStoredAsset, express.static(storageConfig.uploadsRoot));
  const tiny = multer({ storage: multer.diskStorage({ destination: (_req, _file, cb) => cb(null, mediaDir),
    filename: (_req, _file, cb) => cb(null, 'too-large.png') }),
    fileFilter: createMulterFileFilter('media'), limits: { fileSize: 32 } });
  app.post('/small', tiny.single('file'), (_req, res) => res.sendStatus(201));
  app.use((error, _req, res, _next) => res.status(error.status || (error.code === 'LIMIT_FILE_SIZE' ? 413 : 400)).json({ success: false }));
  server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => {
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  jest.restoreAllMocks(); await sequelize.close(); await pool.end();
  process.env = originalEnv; await fs.rm(root, { recursive: true, force: true });
});
const mediaDir = path.join(storageConfig.uploadsRoot, 'data/child-project-media');
const files = async () => fs.readdir(mediaDir).catch(() => []);
async function send(bytes, mime = 'image/png', name = 'photo.png') {
  const form = new FormData(); form.append('file', new Blob([bytes], { type: mime }), name);
  return fetch(`${base}/media/${id}`, { method: 'POST', body: form });
}
test('extension and declared MIME must agree', () => {
  expect(validateUploadFile('media', { originalname: 'photo.png', mimetype: 'video/mp4' }).ok).toBe(false);
});
test('text disguised as PNG is rejected and leaves no promoted file', async () => {
  const before = await files();
  const result = await send('not-a-png');
  expect(result.status).toBe(400);
  expect(await files()).toEqual(before);
});
test('a real PNG with generic browser MIME is accepted with a detected image MIME', async () => {
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } }).png().toBuffer();
  const result = await send(png, 'application/octet-stream');
  expect(result.status).toBe(201);
  expect((await result.json()).data[0].mimeType).toBe('image/png');
});
test('a failed persistence operation removes all new files', async () => {
  const before = await files();
  const refused = new Error('isolated test refusal');
  pool.query.mockRejectedValueOnce(refused);
  PublicationMedia.create.mockRejectedValueOnce(refused);
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } }).png().toBuffer();
  expect((await send(png)).status).toBe(500);
  expect(await files()).toEqual(before);
});
test('a later invalid file removes earlier files from the same multipart request', async () => {
  const before = await files();
  const form = new FormData();
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } }).png().toBuffer();
  form.append('file', new Blob([png], { type: 'image/png' }), 'valid.png');
  form.append('file', new Blob(['not-png'], { type: 'image/png' }), 'invalid.png');
  expect((await fetch(`${base}/media/${id}`, { method: 'POST', body: form })).status).toBe(400);
  expect(await files()).toEqual(before);
});
test('a later database failure rolls back the batch and removes all its files', async () => {
  const before = await files();
  PublicationMedia.create.mockResolvedValueOnce({ media_id: id }).mockRejectedValueOnce(new Error('second insert refused'));
  const form = new FormData();
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } }).png().toBuffer();
  for (const name of ['first.png', 'second.png']) form.append('file', new Blob([png], { type: 'image/png' }), name);
  expect((await fetch(`${base}/media/${id}`, { method: 'POST', body: form })).status).toBe(500);
  expect(await files()).toEqual(before);
  const calls = PublicationMedia.create.mock.calls.slice(-2);
  expect(calls[0][1].transaction).toBe(calls[1][1].transaction);
});
test('oversized content is rejected without promoting a file', async () => {
  const before = await files();
  const form = new FormData();
  form.append('file', new Blob([Buffer.alloc(100)], { type: 'image/png' }), 'large.png');
  expect((await fetch(`${base}/small`, { method: 'POST', body: form })).status).toBe(413);
  expect(await files()).toEqual(before);
});
test('protected static serving rejects a symlink outside storage', async () => {
  const secret = path.join(root, 'static-test-only.txt'); await fs.writeFile(secret, 'fixture');
  await fs.symlink(secret, path.join(storageConfig.uploadsRoot, 'link.txt'));
  expect((await fetch(`${base}/uploads/link.txt`)).status).toBe(403);
});
test('directory indexes cannot bypass the protected static path check', async () => {
  const secret = path.join(root, 'index-test-only.html'); await fs.writeFile(secret, 'fixture');
  const dir = path.join(storageConfig.uploadsRoot, 'directory'); await fs.mkdir(dir);
  await fs.symlink(secret, path.join(dir, 'index.html'));
  expect((await fetch(`${base}/uploads/directory/`)).status).toBe(403);
});
test('cleanup records failed paths without rejecting the request handler', async () => {
  const filename = path.join(storageConfig.uploadsRoot, 'cleanup-test.png');
  const remove = jest.spyOn(fs, 'rm').mockRejectedValueOnce(Object.assign(new Error('fixture disk refusal'), { code: 'EACCES' }));
  try { await expect(cleanupUploads([{ path: filename }])).resolves.toEqual([filename]); }
  finally { remove.mockRestore(); }
});
test('a fabricated BigTIFF signature is not a valid raster upload', async () => {
  const file = path.join(root, 'fake.tif');
  await fs.writeFile(file, Buffer.from([0x49, 0x49, 0x2b, 0, 8, 0, 0, 0, 16, 0, 0, 0, 0, 0, 0, 0]));
  await expect(validateUploadContent(file, 'fake.tif')).rejects.toThrow();
});
test('a CFB signature without a workbook is not a valid XLS upload', async () => {
  const file = path.join(root, 'fake.xls');
  const content = Buffer.alloc(512); Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(content);
  await fs.writeFile(file, content);
  await expect(validateUploadContent(file, 'fake.xls')).rejects.toThrow();
});
test('a structured legacy workbook is accepted with the canonical Excel MIME', async () => {
  const file = path.join(root, 'workbook.xls');
  const container = CFB.utils.cfb_new();
  CFB.utils.cfb_add(container, 'Workbook', Buffer.from('09080400000605000a000000', 'hex'));
  await fs.writeFile(file, CFB.write(container, { type: 'buffer' }));
  expect(await validateUploadContent(file, 'workbook.xls')).toBe('application/vnd.ms-excel');
});
test('a real XLSX workbook remains accepted', async () => {
  const file = path.join(root, 'workbook.xlsx');
  const workbook = new ExcelJS.Workbook(); workbook.addWorksheet('Data').addRow(['measurement', 12]);
  await workbook.xlsx.writeFile(file);
  expect(await validateUploadContent(file, 'workbook.xlsx')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
});
test('a real TIFF remains accepted without requiring map coordinates', async () => {
  const file = path.join(root, 'image.tif');
  await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } }).tiff().toFile(file);
  expect(await validateUploadContent(file, 'image.tif')).toBe('image/tiff');
});
test('binary text and malformed JSON are rejected while valid text and GeoJSON remain supported', async () => {
  const file = path.join(root, 'text-content');
  await fs.writeFile(file, Buffer.from([0, 1, 2]));
  await expect(validateUploadContent(file, 'data.csv')).rejects.toThrow();
  await fs.writeFile(file, '{invalid');
  await expect(validateUploadContent(file, 'data.json')).rejects.toThrow();
  await fs.writeFile(file, 'time,value\n2026-01-01,12');
  expect(await validateUploadContent(file, 'data.csv')).toBe('text/csv');
  await fs.writeFile(file, '{"type":"Point","coordinates":[121.5,25]}');
  expect(await validateUploadContent(file, 'data.geojson')).toBe('application/geo+json');
});
test.each(['.mpg', '.mpeg'])('MPEG program streams retain the canonical video MIME for %s', async ext => {
  const file = path.join(root, `program${ext}`);
  const content = Buffer.alloc(512); Buffer.from('000001ba4400040004010189c3f8000001bb', 'hex').copy(content);
  await fs.writeFile(file, content);
  expect(await validateUploadContent(file, `program${ext}`)).toBe('video/mpeg');
});
test('ordinary and in-root symbolic paths remain valid', async () => {
  const target = path.join(storageConfig.uploadsRoot, 'normal.txt'); await fs.writeFile(target, 'fixture');
  const link = path.join(storageConfig.uploadsRoot, 'normal-link.txt'); await fs.symlink(target, link);
  expect(resolveStoragePath('uploads/normal.txt')).toBe(target);
  expect(resolveStoragePath('uploads/normal-link.txt')).toBe(link);
});
test('storage rejects links outside the configured root, including nonexistent child paths', async () => {
  const outside = path.join(root, 'outside'); await fs.mkdir(outside);
  await fs.symlink(outside, path.join(storageConfig.uploadsRoot, 'escape'));
  expect(resolveStoragePath('uploads/escape/new-file.png')).toBeNull();
});
test('monitoring reads cannot follow a symlink outside storage', async () => {
  const secret = path.join(root, 'test-only.json'); await fs.writeFile(secret, '{"fixture":true}');
  const link = path.join(storageConfig.uploadsRoot, 'monitoring/fixture/link.json');
  await fs.mkdir(path.dirname(link), { recursive: true }); await fs.symlink(secret, link);
  const result = await fetch(`${base}/monitoring?${new URLSearchParams({ path: 'uploads/monitoring/fixture/link.json' })}`);
  expect(result.status).toBe(403);
});
