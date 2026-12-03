import { test, expect, afterAll } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import sharp from 'sharp';

// A disposable, socket-only PostgreSQL cluster; never use the application DB.
const socket = process.env.GEOPORT_UPLOAD_TEST_PG_SOCKET;
const integration = socket ? test : test.skip;
const originalEnv = process.env;
let server, root, sequelize, pool;
let createdDatabase = false;
const database = `geoport_upload_checks_${process.pid}`;
afterAll(async () => {
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  if (sequelize) await sequelize.close();
  if (pool) await pool.end();
  if (createdDatabase) spawnSync('dropdb', ['-h', socket, '-p', '55438', '-U', 'geoport_audit', database]);
  if (root) await fs.rm(root, { recursive: true, force: true });
  process.env = originalEnv;
});

integration('real PostgreSQL rolls back an earlier media insert and cleans both uploaded files', async () => {
  expect(socket.startsWith('/tmp/geoport-security-pg.')).toBe(true);
  const created = spawnSync('createdb', ['-h', socket, '-p', '55438', '-U', 'geoport_audit', database]);
  expect(created.status).toBe(0);
  createdDatabase = true;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-media-persistence-'));
  process.env = { ...process.env, NODE_ENV: 'test', DB_HOST: socket, DB_PORT: '55438',
    DB_NAME_TEST: database, DB_USER: 'geoport_audit', DB_PASSWORD: 'test-only', DB_SSL: 'false',
    UPLOADS_ROOT: path.join(root, 'uploads'), DATA_ROOT: path.join(root, 'data') };
  ({ sequelize, pool } = await import('../src/config/database.js'));
  const { PublicationMedia } = await import('../src/models/PublicationRecords.js');
  const { ensureLocalStorageRoots } = await import('../src/services/storageService.js');
  const { upload, uploadChildProjectMedia } = await import('../src/controllers/childProjectMediaController.js');
  await ensureLocalStorageRoots();
  // A post-insert hook makes the second row fail after both rows have really
  // reached PostgreSQL, exercising transaction rollback rather than a mock.
  await PublicationMedia.sync();
  const originalNames = [];
  PublicationMedia.addHook('afterCreate', 'test-second-row-refusal', row => {
    originalNames.push(row.original_name);
    if (row.original_name === 'second.png') throw new Error('isolated refusal after second insert');
  });
  const app = express();
  app.post('/:projectId', upload.array('file', 20), uploadChildProjectMedia);
  app.use((error, _req, res, _next) => res.status(error.status || 400).json({ success: false }));
  server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}/11111111-1111-4111-8111-111111111111`;
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } }).png().toBuffer();
  const send = async names => {
    const form = new FormData();
    for (const name of names) form.append('file', new Blob([png], { type: 'application/octet-stream' }), name);
    return fetch(endpoint, { method: 'POST', body: form });
  };
  expect((await send(['first.png', 'second.png'])).status).toBe(500);
  expect(originalNames).toEqual(['first.png', 'second.png']);
  expect(await PublicationMedia.count()).toBe(0);
  expect(await fs.readdir(path.join(root, 'uploads/data/child-project-media'))).toEqual([]);
  PublicationMedia.removeHook('afterCreate', 'test-second-row-refusal');
  const result = await send(['accepted.png']);
  expect(result.status).toBe(201);
  const [media] = (await result.json()).data;
  expect(media.mimeType).toBe('image/png');
  const saved = await PublicationMedia.findByPk(media.id);
  expect(saved.metadata.source).toBe('child_project');
  expect(await fs.readFile(path.join(root, saved.storage_path))).toEqual(png);
});
