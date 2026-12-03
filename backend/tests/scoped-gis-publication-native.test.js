import { test, expect, beforeAll, afterAll } from '@jest/globals';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

// Opt-in real API/Sequelize check; the helper creates its own socket-only disposable cluster.
const enabled = process.env.RUN_SCOPED_GIS_PUBLICATION_NATIVE === '1';
const check = enabled ? test : test.skip;
const repo = fileURLToPath(new URL('../../', import.meta.url));
let child, fixture, ready, stderr = '';
beforeAll(async () => {
  if (!enabled) return;
  child = spawn(process.execPath, [path.join(repo, 'scripts/test-rustgis-lite-server.mjs'), '--serve'],
    { cwd: repo, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-6000); });
  ready = await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('Isolated publication helper startup timed out')), 60000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Isolated helper exited ${code}: ${stderr}`)); });
    child.stdout.on('data', bytes => {
      output += bytes;
      const line = output.split('\n').find(line => line.startsWith('{'));
      if (!line) return;
      try { const value = JSON.parse(line); clearTimeout(timer); resolve(value); }
      catch (error) { clearTimeout(timer); reject(error); }
    });
  });
  fixture = JSON.parse(await fs.readFile(ready.fixtureFile, 'utf8'));
  expect(fixture.testOnly).toBe(true);
  expect(fixture.fixtureRoot).toMatch(/^\/tmp\/geoport-gis-accept-/);
}, 65000);
afterAll(async () => {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited;
  }
  if (fixture) expect(await fs.stat(fixture.fixtureRoot).catch(() => null)).toBeNull();
});

check('real scoped snapshots query existing FeatureUpload columns, expose only normalized child data/images, and honor revocation', async () => {
  const request = (pathname, options = {}) => fetch(ready.backendOrigin + pathname, { ...options, signal: AbortSignal.timeout(30000) });
  const login = await request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: fixture.username, password: fixture.password }) });
  expect(login.status).toBe(200);
  const { token } = await login.json();
  const account = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const created = await request(`/api/gis/${fixture.projectId}/layers`, { method: 'POST', headers: account,
    body: JSON.stringify({ name: 'Publication ORM fixture', geojson: { type: 'FeatureCollection', features: [{ type: 'Feature',
      properties: { ProfileId: 'publication-photo', __geoport_label: 'Public feature label', password: 'must-not-share' },
      geometry: { type: 'Point', coordinates: [121, 24] } }] } }) });
  expect(created.status).toBe(201);
  const layer = (await created.json()).data;
  const form = new FormData();
  form.append('file', new Blob([await fs.readFile(fixture.fixtures.photo)], { type: 'image/png' }), 'fixture.png');
  for (const [key, value] of Object.entries({ data_files_id: layer.id, feature_id: 'publication-photo', upload_name: 'Public photo',
    upload_description: 'Description retained through scoped publication' })) form.append(key, value);
  const uploaded = await request('/api/data/feature/upload', { method: 'POST', headers: { authorization: account.authorization }, body: form });
  expect(uploaded.status).toBe(200);
  const photo = (await uploaded.json()).data;
  const shareResponse = await request(`/api/project-publications/disaster/${fixture.projectId}/shares`, { method: 'POST', headers: account });
  expect(shareResponse.status).toBe(201);
  const share = (await shareResponse.json()).data;
  const guest = { headers: { 'X-Share-Token': share.token } };
  const response = await request('/api/shared-project', guest);
  expect(response.status).toBe(200);
  const snapshot = (await response.json()).data;
  expect(snapshot.gisLayers).toContainEqual(expect.objectContaining({ id: layer.id, kind: 'vector', featureCount: 1 }));
  expect(snapshot.media).toContainEqual(expect.objectContaining({ id: photo.upload_id, collection: 'featurePhotos', fileId: layer.id,
    featureId: 'publication-photo', layerName: 'Publication ORM fixture', featureLabel: 'Public feature label',
    description: 'Description retained through scoped publication' }));
  expect(JSON.stringify(snapshot)).not.toMatch(/must-not-share|password_hash|storage_path|gisNativePath/);
  const vector = await request(`/api/shared-project/gis/layers/${layer.id}`, guest);
  expect(vector.status).toBe(200); expect((await vector.json()).data.geojson.features[0].properties.password).toBeUndefined();
  const image = await request(`/api/shared-project/assets/featurePhotos/${photo.upload_id}`, guest);
  expect(image.status).toBe(200); expect(image.headers.get('content-type')).toContain('image/png');
  await image.arrayBuffer();
  const revoked = await request(`/api/project-publications/disaster/${fixture.projectId}/shares/${share.id}`, { method: 'DELETE', headers: account });
  expect(revoked.status).toBe(200);
  for (const pathname of [`/api/shared-project/gis/layers/${layer.id}`, `/api/shared-project/assets/featurePhotos/${photo.upload_id}`]) {
    expect((await request(pathname, guest)).status).toBe(404);
  }
}, 60000);
