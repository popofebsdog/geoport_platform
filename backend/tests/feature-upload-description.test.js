import { jest, beforeEach, afterAll, test, expect } from '@jest/globals';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-photo-description-'));
const originalEnv = process.env;
process.env = { ...originalEnv, UPLOADS_ROOT: path.join(root, 'uploads'), DATA_ROOT: path.join(root, 'data') };
const query = jest.fn();
jest.unstable_mockModule('dotenv', () => ({ default: { config() {} } }));
jest.unstable_mockModule('../src/config/database.js', () => ({ pool: { query }, sequelize: {} }));
jest.unstable_mockModule('../src/models/DataFile.js', () => ({ DataFile: {} }));
jest.unstable_mockModule('../src/models/Project.js', () => ({ Project: {} }));
jest.unstable_mockModule('../src/models/SpatialLayer.js', () => ({ SpatialLayer: {} }));
const { uploadToFeature } = await import('../src/controllers/dataController.js');
const uploadDir = path.join(process.env.UPLOADS_ROOT, 'features');
const fileId = '11111111-1111-4111-8111-111111111111';

beforeEach(async () => {
  query.mockReset();
  query.mockResolvedValueOnce({ rows: [{ file_id: fileId }] });
  query.mockImplementationOnce(async (_sql, values) => ({ rows: [{ upload_description: values[3] }] }));
  await fs.mkdir(uploadDir, { recursive: true });
});
afterAll(async () => {
  process.env = originalEnv;
  await fs.rm(root, { recursive: true, force: true });
});

async function upload(description) {
  const filename = path.join(uploadDir, 'new-photo.png');
  const retained = path.join(uploadDir, 'existing-photo.png');
  await fs.writeFile(filename, 'fixture photo');
  await fs.writeFile(retained, 'existing photo');
  const res = { statusCode: 200, status: jest.fn(function(status) { this.statusCode = status; return this; }), json: jest.fn() };
  const req = { body: { data_files_id: fileId, feature_id: 'stable-photo-id', upload_name: 'Survey photo',
    ...(description === undefined ? {} : { upload_description: description }) },
  file: { path: filename, filename: 'new-photo.png', originalname: 'photo.png', mimetype: 'image/png', size: 13 } };
  await uploadToFeature(req, res);
  return { res, filename, retained };
}

test.each([
  ['omitted', undefined], ['empty', ''], ['multiline Chinese', '現場邊坡照片\n保留原始敘述與換行'],
  ['exactly 4000 characters', '字'.repeat(4000)], ['surrounding spaces', '  Original description  ']
])('optional photo description accepts %s without changing the existing persistence contract', async (_name, description) => {
  const { res, filename } = await upload(description);
  expect(res.statusCode).toBe(200);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: { upload_description: description || null } }));
  expect(query).toHaveBeenCalledTimes(2);
  expect(query.mock.calls[1][1][3]).toBe(description || null);
  expect(await fs.readFile(filename, 'utf8')).toBe('fixture photo');
});

test.each([
  ['object', { text: 'not a string' }], ['array', ['not a string']], ['number', 12], ['boolean', true],
  ['null', null], ['4001 characters', '字'.repeat(4001)]
])('invalid photo description rejects %s with 400 and removes only the new file before database access', async (_name, description) => {
  const { res, filename, retained } = await upload(description);
  expect(res.statusCode).toBe(400);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, message: expect.stringContaining('4000') }));
  expect(query).not.toHaveBeenCalled();
  expect(await fs.stat(filename).catch(() => null)).toBeNull();
  expect(await fs.readFile(retained, 'utf8')).toBe('existing photo');
});
