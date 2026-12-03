import { jest, beforeEach, afterEach, afterAll, test, expect } from '@jest/globals';
import express from 'express';

const previousEnv = process.env;
process.env = { ...previousEnv, JWT_SECRET: 'isolated-feature-description-edit-test-secret' };
const uploadId = '11111111-1111-4111-8111-111111111111';
const fileId = '22222222-2222-4222-8222-222222222222';
const projectId = '33333333-3333-4333-8333-333333333333';
let photo, file, project;
const matches = (row, where) => row && Object.entries(where).every(([key, value]) => row[key] === value);
const FeatureUpload = { findOne: jest.fn() };
const DataFile = { findOne: jest.fn() };
const Project = { findOne: jest.fn() };
const transaction = { LOCK: { UPDATE: 'UPDATE' } };
const sequelize = { transaction: jest.fn(async callback => callback(transaction)) };
const users = Object.fromEntries(['admin', 'editor', 'viewer'].map((role, index) => [role, {
  user_id: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${index}`, username: `fixture-${role}`, role,
  password_hash: `fixture-${role}-password-hash`, is_active: true
}]));
jest.unstable_mockModule('dotenv', () => ({ default: { config() {} } }));
jest.unstable_mockModule('../src/config/database.js', () => ({ sequelize }));
jest.unstable_mockModule('../src/models/User.js', () => ({ User: { findByPk: async id => Object.values(users).find(user => user.user_id === id) } }));
jest.unstable_mockModule('../src/models/DataFile.js', () => ({ DataFile }));
jest.unstable_mockModule('../src/models/Project.js', () => ({ Project }));
jest.doMock('../src/models/FeatureUpload.js', () => ({}), { virtual: true });
jest.unstable_mockModule('../src/models/FeatureUpload.js', () => ({ FeatureUpload }), { virtual: true });
const noop = (_req, _res, next) => next();
jest.unstable_mockModule('../src/controllers/dataController.js', () => Object.fromEntries([
  'uploadData', 'getProjectData', 'getDataById', 'updateData', 'deleteData', 'downloadFile', 'getProjectGeoJSON',
  'getProjectGeoJSONList', 'getPotentialAnalysisIntervals', 'uploadToFeature', 'getFeatureUploads', 'deleteFeatureUpload', 'getProjectBaseMaps'
].map(name => [name, noop]).concat([['upload', { single: () => noop }], ['featureUpload', { single: () => noop }]])));
const controller = await import('../src/controllers/featureUploadController.js').catch(() => ({}));
const { signToken } = await import('../src/services/authTokenService.js');
const { default: dataRouter } = await import('../src/routes/data.js');
const app = express();
app.use(express.json());
app.use('/api/data', dataRouter);
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}/api/data/feature/`;
const patch = (body, role = 'editor', id = uploadId) => fetch(base + id, {
  method: 'PATCH', headers: { 'content-type': 'application/json', ...(role ? { authorization: `Bearer ${signToken(users[role])}` } : {}) },
  body: JSON.stringify(body)
});

beforeEach(() => {
  jest.clearAllMocks();
  photo = { upload_id: uploadId, data_files_id: fileId, feature_id: 'photo-feature', deleted_at: null,
    upload_description: 'Original', storage_path: 'uploads/features/unchanged.png', file_hash: 'original-checksum' };
  photo.update = jest.fn(async values => Object.assign(photo, values));
  file = { fileId, projectId, deletedAt: null };
  project = { projectId, deletedAt: null };
  FeatureUpload.findOne.mockReset().mockImplementation(async ({ where }) => matches(photo, where) ? photo : null);
  DataFile.findOne.mockReset().mockImplementation(async ({ where }) => matches(file, where) ? file : null);
  Project.findOne.mockReset().mockImplementation(async ({ where }) => matches(project, where) ? project : null);
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  process.env = previousEnv;
});

test('exports a dedicated description-only controller', () => {
  expect(typeof controller.updateFeatureUploadDescription).toBe('function');
});

test.each([{}, { upload_description: null }, { upload_description: {} }, { upload_description: [] },
  { upload_description: false }, { upload_description: 1 }, { upload_description: '字'.repeat(4001) }
])('PATCH rejects invalid/missing required description without database access: %j', async body => {
  const response = await patch(body);
  expect(response.status).toBe(400);
  expect((await response.json()).success).toBe(false);
  expect(FeatureUpload.findOne).not.toHaveBeenCalled();
  expect(sequelize.transaction).not.toHaveBeenCalled();
  expect(photo.update).not.toHaveBeenCalled();
});

test('PATCH validates upload UUID before database access', async () => {
  expect((await patch({ upload_description: 'Valid' }, 'editor', 'not-a-uuid')).status).toBe(400);
  expect(FeatureUpload.findOne).not.toHaveBeenCalled();
});

test('PATCH requires authentication and denies viewers', async () => {
  expect((await patch({ upload_description: 'Denied' }, null)).status).toBe(401);
  expect((await patch({ upload_description: 'Denied' }, 'viewer')).status).toBe(403);
  expect(FeatureUpload.findOne).not.toHaveBeenCalled();
  expect(photo.update).not.toHaveBeenCalled();
});

test.each(['admin', 'editor'])('%s PATCH updates only description through Sequelize under parent-first row locks', async role => {
  const description = '更新現場照片\n保留原圖與照片綁定';
  const response = await patch({ upload_description: description, data_files_id: 'ignored', feature_id: 'ignored', storage_path: 'ignored' }, role);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ success: true, data: { upload_id: uploadId, upload_description: description } });
  expect(photo.update).toHaveBeenCalledWith({ upload_description: description }, { transaction, fields: ['upload_description'] });
  expect(Project.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { projectId, deletedAt: null }, transaction, lock: 'UPDATE' }));
  expect(DataFile.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { fileId, projectId, deletedAt: null }, transaction, lock: 'UPDATE' }));
  expect(FeatureUpload.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ upload_id: uploadId, data_files_id: fileId, deleted_at: null }), transaction, lock: 'UPDATE' }));
  expect(Project.findOne.mock.invocationCallOrder[0]).toBeLessThan(DataFile.findOne.mock.invocationCallOrder[1]);
  expect(DataFile.findOne.mock.invocationCallOrder[1]).toBeLessThan(FeatureUpload.findOne.mock.invocationCallOrder[1]);
  expect(photo).toMatchObject({ data_files_id: fileId, feature_id: 'photo-feature', storage_path: 'uploads/features/unchanged.png', file_hash: 'original-checksum' });
});

test.each(['', '字'.repeat(4000)])('PATCH allows clearing and the exact 4000-character boundary', async description => {
  const response = await patch({ upload_description: description });
  expect(response.status).toBe(200);
  expect((await response.json()).data.upload_description).toBe(description);
});

test.each(['attachment-missing', 'attachment-deleted', 'file-missing', 'file-deleted', 'project-missing', 'project-deleted'])('PATCH rejects %s with 404 and does not update', async state => {
  if (state === 'attachment-missing') photo.upload_id = 'missing';
  if (state === 'attachment-deleted') photo.deleted_at = new Date();
  if (state === 'file-missing') file.fileId = 'missing';
  if (state === 'file-deleted') file.deletedAt = new Date();
  if (state === 'project-missing') project.projectId = 'missing';
  if (state === 'project-deleted') project.deletedAt = new Date();
  const response = await patch({ upload_description: 'No update' });
  expect(response.status).toBe(404);
  expect(photo.update).not.toHaveBeenCalled();
});

test('PATCH rechecks deletion at commit before updating the attachment', async () => {
  FeatureUpload.findOne.mockResolvedValueOnce(photo).mockResolvedValueOnce(null);
  expect((await patch({ upload_description: 'Raced' })).status).toBe(404);
  expect(photo.update).not.toHaveBeenCalled();
});

test('PATCH database errors do not expose private error details', async () => {
  photo.update.mockRejectedValueOnce(new Error('/private/database-secret'));
  const response = await patch({ upload_description: 'Failure' });
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain('/private');
});
