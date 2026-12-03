import { jest, test, expect, beforeEach, afterAll } from '@jest/globals';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import sharp from 'sharp';
import { randomUUID } from 'node:crypto';
import { Op } from 'sequelize';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-attachments-'));
const env = { ...process.env };
process.env.UPLOADS_ROOT = path.join(root, 'uploads');
process.env.DATA_ROOT = path.join(root, 'data');
const pid = '11111111-1111-4111-8111-111111111111';
const layerId = '22222222-2222-4222-8222-222222222222';
const other = '33333333-3333-4333-8333-333333333333';
const rows = new Map(), locks = [];
let deletedProject = false, failCommit = false, featureKeys;
const contains = (value, subset) => subset && typeof subset === 'object'
  ? value != null && Object.entries(subset).every(([key, child]) => contains(value[key], child)) : value === subset;
const matches = (row, where) => (!where[Op.or] || where[Op.or].some(branch => matches(row, branch))) &&
  Object.entries(where).every(([key, value]) => value && typeof value === 'object' && Op.contains in value
    ? contains(row[key], value[Op.contains]) : (row[key] ?? null) === value);
const makeRow = values => Object.assign({ deletedAt: null, createdAt: '2026-12-03T00:00:00Z' }, values, {
  update: jest.fn(async function(values) { Object.assign(this, values); return this; }),
  destroy: jest.fn(async function() { this.deletedAt = new Date(); })
});
const DataFile = {
  findOne: jest.fn(async options => {
    if (options.lock) locks.push(options.where.fileId);
    return [...rows.values()].find(row => matches(row, options.where));
  }),
  findAll: jest.fn(async ({ where, limit }) => [...rows.values()].filter(row => matches(row, where)).slice(0, limit)),
  create: jest.fn(async values => { const row = makeRow(values); rows.set(row.fileId, row); return row; })
};
const assertProject = jest.fn(async (id, transaction) => {
  if (transaction) locks.push('project');
  if (id !== pid || deletedProject) throw Object.assign(new Error('secret project failure'), { status: 404 });
});
const getLayer = jest.fn(async () => ({ kind: 'vector', geojson: { type: 'FeatureCollection', features: featureKeys.map(key => ({
  type: 'Feature', properties: { ProfileId: 'duplicate-photo-key', __geoport_uid: key }, geometry: null
})) } }));
const sequelize = { transaction: jest.fn(async callback => {
  const saved = new Map([...rows].map(([key, row]) => [key, makeRow({ ...row, metadata: structuredClone(row.metadata) })]));
  try {
    const result = await callback({ LOCK: { UPDATE: 'UPDATE' } });
    if (failCommit) throw new Error('/private/commit secret');
    return result;
  } catch (error) { rows.clear(); for (const [key, row] of saved) rows.set(key, row); throw error; }
}) };
jest.unstable_mockModule('dotenv', () => ({ default: { config() {} } }));
jest.unstable_mockModule('../src/config/database.js', () => ({ sequelize }));
jest.unstable_mockModule('../src/models/DataFile.js', () => ({ DataFile }));
jest.unstable_mockModule('../src/services/gisWorkspaceService.js', () => ({ assertProject, getLayer }));
const service = await import('../src/services/gisAttachmentService.js').catch(() => ({}));
const { readCSV } = await import('../src/services/csvService.js');
const route = await import('../src/routes/gisAttachments.js').catch(() => ({}));
const app = express();
app.use(express.json());
app.use('/:projectId/layers/:id/attachments', (req, res, next) => {
  if (!req.get('authorization')) return res.sendStatus(401);
  req.user = { userId: other, role: req.get('authorization') }; next();
}, route.default || express.Router());
const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}/${pid}/layers/${layerId}/attachments`;
const config = { xColumn: 'date', yColumns: ['value'], xType: 'datetime', timeFormat: 'YYYY-MM-DD', unit: 'mm' };
const source = async (content = 'date,value,private\n2026-12-03,1,SECRET\n2026-12-04,,HIDDEN\n2026-12-05,nope,OTHER\n', name = 'survey.csv') => {
  const filename = path.join(root, `source-${Math.random()}`);
  await fs.writeFile(filename, content);
  return { path: filename, originalname: name, size: (await fs.stat(filename)).size };
};
const create = async (payload = {}, file) => service.createAttachment(pid, layerId, file || await source(), {
  kind: 'chart', name: 'Survey', description: 'Original measurements', config, ...payload
}, other);
beforeEach(async () => {
  jest.clearAllMocks(); rows.clear(); locks.length = 0; deletedProject = false; failCommit = false;
  featureKeys = ['editor-a', 'editor-b'];
  await fs.mkdir(process.env.UPLOADS_ROOT, { recursive: true });
  await fs.mkdir(process.env.DATA_ROOT, { recursive: true });
  rows.set(layerId, makeRow({ fileId: layerId, projectId: pid, fileType: 'vector', fileExtension: '.geojson',
    storagePath: 'uploads/layer.geojson', metadata: {} }));
});
afterAll(async () => {
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  process.env = env; await fs.rm(root, { recursive: true, force: true });
});

test('attachment service and router implement the contract', () => {
  expect(typeof service.createAttachment).toBe('function'); expect(typeof route.default).toBe('function');
});
test('CSV optional limits preserve legacy behavior and reject excess rows, columns, bytes and invalid UTF8', async () => {
  const file = await source('a,b\n1,2\n3,4\n');
  expect((await readCSV(file.path)).rows).toHaveLength(2);
  for (const options of [{ maxRows: 1 }, { maxColumns: 1 }, { maxBytes: 4 }]) {
    await expect(readCSV(file.path, [], false, options)).rejects.toMatchObject({ status: 413 });
  }
  const invalid = await source(Buffer.from([0x61, 0x0a, 0xff]));
  await expect(readCSV(invalid.path, [], false, { strict: true })).rejects.toMatchObject({ status: 422 });
});
test.each(['a,b\n"unterminated,2', 'a,b\n1"2,3', 'a,b\n"x"junk,2', 'a,b\n1,\u0000'])('strict CSV rejects malformed text %j', async text => {
  const file = await source(text);
  await expect(readCSV(file.path, [], false, { strict: true })).rejects.toMatchObject({ status: 422 });
});
test('CSV quoted commas, multiline values, BOM and CRLF are retained', async () => {
  const file = await source('\uFEFFa,b\r\n"one, two","a\r\nb"\r\n"a""b",4\r\n');
  expect((await readCSV(file.path, [], false, { strict: true, maxColumns: 2 })).rows).toEqual([
    { a: 'one, two', b: 'a\r\nb' }, { a: 'a"b', b: '4' }
  ]);
});
test.each(['date,value\n', 'date,value\n\n  ,  \n'])('empty CSV charts with only headers/blank rows are rejected', async content => {
  await expect(create({}, await source(content))).rejects.toMatchObject({ status: 422 });
  expect(DataFile.create).not.toHaveBeenCalled();
});
test('layer CSV stores immutable originals, selected chart data, null missing values, and Taipei dates', async () => {
  const file = await source(); const original = await fs.readFile(file.path);
  const item = await create({}, file);
  expect(item).toMatchObject({ kind: 'chart', revision: 1, featureId: null, headers: ['date', 'value', 'private'], rowCount: 3 });
  expect(JSON.stringify(item)).not.toMatch(/storagePath|uploads|uploader|SECRET/);
  const stored = rows.get(item.id);
  expect(stored).toMatchObject({ parentFileId: layerId, fileType: 'csv', isPublic: false, metadata: { gisAttachment: { kind: 'csv', revision: 1, featureId: null, config } } });
  const chart = await service.getAttachmentChart(pid, layerId, item.id);
  expect(chart.series).toEqual([{ name: 'value', data: [{ x: '2026-12-02T16:00:00.000Z', y: 1 },
    { x: '2026-12-03T16:00:00.000Z', y: null }, { x: '2026-12-04T16:00:00.000Z', y: null }] }]);
  expect(chart).toMatchObject({ rowCount: 3, plottedCount: 3, xType: 'datetime' });
  expect(chart.warnings.length).toBeGreaterThan(0);
  expect(chart.warnings.join(' ')).toMatch(/空值|數值/);
  const asset = await service.getAttachmentFile(pid, layerId, item.id);
  expect(await fs.readFile(asset.path)).toEqual(original);
  expect(await fs.readFile(file.path)).toEqual(original);
});
test('attachments distinguish stable editor UIDs despite shared photo keys and reject array/photo identities', async () => {
  const a = await create({ featureId: 'editor-a' }); const b = await create({ featureId: 'editor-b' });
  await create();
  expect((await service.listAttachments(pid, layerId, 'editor-a')).attachments.map(item => item.id)).toEqual([a.id]);
  expect((await service.listAttachments(pid, layerId, 'editor-b')).attachments.map(item => item.id)).toEqual([b.id]);
  expect((await service.listAttachments(pid, layerId)).attachments).toHaveLength(1);
  for (const featureId of ['0', 'duplicate-photo-key', '../escape', {}, '']) {
    await expect(create({ featureId })).rejects.toMatchObject({ status: expect.any(Number) });
  }
});
test.each([null, 'editor-a'])('list cap applies to target %s, not 500 other feature attachments', async target => {
  const current = await create({ featureId: target }); const template = rows.get(current.id);
  for (let index = 0; index < 500; index++) {
    const key = `other-editor-${index}`; featureKeys.push(key);
    const fileId = randomUUID();
    rows.set(fileId, makeRow({ ...template, fileId, metadata: { gisAttachment: { ...template.metadata.gisAttachment, featureId: key } } }));
  }
  const suffix = target === null ? '' : `?featureId=${target}`;
  const response = await fetch(base + suffix, { headers: { authorization: 'viewer' } });
  expect(response.status).toBe(200);
  expect((await response.json()).data.attachments.map(item => item.id)).toEqual([current.id]);
  const query = DataFile.findAll.mock.calls.at(-1)[0];
  expect(query.limit).toBe(501);
  expect(query.where[Op.or]).toEqual(['csv', 'image'].map(kind => ({ fileType: kind,
    metadata: { [Op.contains]: { gisAttachment: { featureId: target, kind } } } })));
});
test('target cap ignores invalid kinds/type mismatches, permits 500 and rejects 501 valid attachments', async () => {
  const current = await create({ featureId: 'editor-a' }); const template = rows.get(current.id);
  const seed = (count, fields) => {
    const ids = [];
    for (let index = 0; index < count; index++) {
      const fileId = randomUUID(); ids.push(fileId); rows.set(fileId, makeRow({ ...template, fileId, ...fields }));
    }
    return ids;
  };
  seed(500, { fileType: 'image' });
  seed(500, { metadata: { gisAttachment: { ...template.metadata.gisAttachment, kind: 'other' } } });
  seed(499, {});
  expect((await service.listAttachments(pid, layerId, 'editor-a')).attachments).toHaveLength(500);
  seed(1, {});
  await expect(service.listAttachments(pid, layerId, 'editor-a')).rejects.toMatchObject({ status: 413 });
  expect((await service.listAttachments(pid, layerId)).attachments).toEqual([]);
});
test('config PATCH is revision checked, parent-first locked and never rewrites original bytes', async () => {
  const item = await create(); const asset = await service.getAttachmentFile(pid, layerId, item.id);
  const original = await fs.readFile(asset.path); locks.length = 0;
  const updated = await service.updateAttachment(pid, layerId, item.id, { revision: 1, name: 'Renamed', config: { ...config, unit: 'cm' } });
  expect(updated).toMatchObject({ name: 'Renamed', revision: 2, config: { unit: 'cm' } });
  expect(locks).toEqual(['project', layerId, item.id]);
  await expect(service.updateAttachment(pid, layerId, item.id, { revision: 1, name: 'Stale' })).rejects.toMatchObject({ status: 409 });
  expect(await fs.readFile(asset.path)).toEqual(original);
  await expect(service.updateAttachment(pid, layerId, item.id, { revision: 2, featureId: 'editor-a' })).rejects.toMatchObject({ status: 400 });
});
test('deleted projects, deleted parents, removed features and cross-project references fail closed', async () => {
  const item = await create({ featureId: 'editor-a' });
  await expect(service.getAttachmentChart(other, layerId, item.id)).rejects.toMatchObject({ status: 404 });
  featureKeys = ['editor-b'];
  await expect(service.getAttachmentChart(pid, layerId, item.id)).rejects.toMatchObject({ status: 404 });
  featureKeys = ['editor-a']; rows.get(layerId).deletedAt = new Date();
  await expect(service.getAttachmentFile(pid, layerId, item.id)).rejects.toMatchObject({ status: 404 });
  rows.get(layerId).deletedAt = null; deletedProject = true;
  await expect(service.listAttachments(pid, layerId)).rejects.toMatchObject({ status: 404 });
});
test('delete is soft, parent-first locked, and retains original for recovery', async () => {
  const item = await create(); const asset = await service.getAttachmentFile(pid, layerId, item.id); locks.length = 0;
  await service.deleteAttachment(pid, layerId, item.id);
  expect(locks).toEqual(['project', layerId, item.id]);
  expect(await fs.stat(asset.path)).toBeTruthy();
  await expect(service.getAttachmentFile(pid, layerId, item.id)).rejects.toMatchObject({ status: 404 });
});
test('commit failure cleans only the new owned directory', async () => {
  const good = await create(); const asset = await service.getAttachmentFile(pid, layerId, good.id);
  const folder = path.dirname(path.dirname(asset.path)); const before = await fs.readdir(folder);
  failCommit = true;
  await expect(create()).rejects.toThrow('commit');
  expect(await fs.readdir(folder)).toEqual(before); expect(await fs.stat(asset.path)).toBeTruthy();
});
test.each(['../escape.csv', 'folder\\x.csv', '.hidden.csv', 'x%20.csv', 'x.svg', 'bad\n.csv'])('rejects unsafe or unsupported filenames %s', async name => {
  await expect(create({}, await source('a,b\n1,2', name))).rejects.toMatchObject({ status: expect.any(Number) });
});
test.each([
  { xColumn: 'missing' }, { yColumns: ['date'] }, { yColumns: ['value', 'value'] }, { yColumns: Array(7).fill('value') },
  { xType: 'unknown' }, { timeFormat: 'MM/DD/YYYY' }, { unit: 'x'.repeat(101) }
])('rejects invalid chart configuration %j', async change => {
  await expect(create({ config: { ...config, ...change } })).rejects.toMatchObject({ status: 400 });
});
test.each(['12/03/2026', '2026-02-30', '2026-13-01', '2026-01-01 25:00:00'])('ambiguous or impossible datetime %s is omitted, never normalized silently', async date => {
  const item = await create({ config: { ...config, timeFormat: 'auto' } }, await source(`date,value\n${date},2\n`));
  const chart = await service.getAttachmentChart(pid, layerId, item.id);
  expect(chart.plottedCount).toBe(0); expect(chart.warnings.length).toBeGreaterThan(0);
});
test('image content is validated using the existing decoder, not its supplied mime', async () => {
  const file = await source(await sharp({ create: { width: 2, height: 2, channels: 3, background: '#00ff00' } }).png().toBuffer(), 'photo.png');
  const item = await create({ kind: 'photo', config: undefined }, file);
  expect(item).toMatchObject({ kind: 'photo', mimeType: 'image/png', featureId: null });
  await expect(create({ kind: 'photo', config: undefined }, await source('<svg/>', 'fake.png'))).rejects.toMatchObject({ status: 422 });
  await expect(service.getAttachmentChart(pid, layerId, item.id)).rejects.toMatchObject({ status: 404 });
});
test('CSV size and source symlinks are rejected before parsing', async () => {
  const file = await source(); const link = path.join(root, 'source-link'); await fs.symlink(file.path, link);
  await expect(create({}, { ...file, path: link })).rejects.toMatchObject({ status: 400 });
  const large = await source(); await fs.truncate(large.path, 10 * 1024 * 1024 + 1);
  await expect(create({}, large)).rejects.toMatchObject({ status: 413 });
});
test('router rejects anonymous/read-only mutations, accepts disk multipart, and sanitizes errors', async () => {
  expect((await fetch(base)).status).toBe(401);
  expect((await fetch(base, { method: 'POST', headers: { authorization: 'viewer' } })).status).toBe(403);
  const form = new FormData(); form.append('file', new Blob(['date,value\n2026-12-03,7']), 'sample.csv');
  form.append('kind', 'chart'); form.append('name', 'Upload'); form.append('config', JSON.stringify(config));
  const response = await fetch(base, { method: 'POST', headers: { authorization: 'editor' }, body: form });
  expect(response.status).toBe(201); const item = (await response.json()).data;
  const chart = await fetch(`${base}/${item.id}/chart`, { headers: { authorization: 'viewer' } });
  expect(chart.status).toBe(200); expect((await chart.json()).data.rowCount).toBe(1);
  failCommit = true;
  const failed = await fetch(`${base}/${item.id}`, { method: 'PATCH', headers: { authorization: 'editor', 'content-type': 'application/json' }, body: JSON.stringify({ revision: 1, name: 'Failure' }) });
  expect(failed.status).toBe(500); expect(await failed.text()).not.toMatch(/secret|private|stack/);
});
const featureChartForm = () => {
  const form = new FormData();
  form.append('file', new Blob(['date,value\n2026-12-03,7\n']), 'feature.csv');
  for (const [key, value] of Object.entries({ kind: 'chart', name: 'Feature chart', description: 'Survey readings',
    featureId: 'editor-a', config: JSON.stringify(config) })) form.append(key, value);
  return form;
};
test('HTTP feature chart upload accepts file plus all five multipart fields', async () => {
  const response = await fetch(base, { method: 'POST', headers: { authorization: 'editor' }, body: featureChartForm() });
  expect(response.status).toBe(201);
  expect((await response.json()).data).toMatchObject({ kind: 'chart', featureId: 'editor-a', name: 'Feature chart',
    description: 'Survey readings', config, rowCount: 1 });
  expect(DataFile.create).toHaveBeenCalledTimes(1);
});
test.each(['field', 'file', 'oversized-field'])('HTTP feature chart upload still rejects an extra %s', async extra => {
  const form = featureChartForm();
  if (extra === 'field') form.append('unexpected', 'blocked');
  if (extra === 'file') form.append('file', new Blob(['date,value\n2026-12-03,8\n']), 'second.csv');
  if (extra === 'oversized-field') form.set('description', 'x'.repeat(16385));
  const response = await fetch(base, { method: 'POST', headers: { authorization: 'editor' }, body: form });
  expect(response.status).toBe(400); expect(DataFile.create).not.toHaveBeenCalled();
});
test('attachment router returns localized safe messages', async () => {
  const invalid = await fetch(`${base}/not-a-uuid/chart`, { headers: { authorization: 'viewer' } });
  expect(invalid.status).toBe(400); expect((await invalid.json()).message).toMatch(/附件/);
  const missing = await fetch(`${base}/${other}/file`, { headers: { authorization: 'viewer' } });
  expect(missing.status).toBe(404); expect((await missing.json()).message).toMatch(/附件|圖層/);
});
