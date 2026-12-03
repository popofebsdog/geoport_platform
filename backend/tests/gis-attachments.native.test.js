import { test, expect, beforeAll, afterAll } from '@jest/globals';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

// Only the helper's socket-only disposable PostgreSQL cluster is used, never the developer DB.
const enabled = process.env.RUN_GIS_ATTACHMENTS_NATIVE === '1';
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
    const timer = setTimeout(() => reject(new Error('Isolated attachment helper startup timed out')), 60000);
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
  expect(fixture.testOnly).toBe(true); expect(fixture.fixtureRoot).toMatch(/^\/tmp\/geoport-gis-accept-/);
}, 65000);
afterAll(async () => {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited;
  }
  if (fixture) expect(await fs.stat(fixture.fixtureRoot).catch(() => null)).toBeNull();
});

check('real Sequelize/native attachment lifecycle, selected public charts/images, revocation and original preservation', async () => {
  const request = (pathname, options = {}) => fetch(ready.backendOrigin + pathname, { ...options, signal: AbortSignal.timeout(30000) });
  const login = async credentials => {
    const response = await request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials) });
    expect(response.status).toBe(200); return (await response.json()).token;
  };
  const token = await login({ username: fixture.username, password: fixture.password });
  const viewerToken = await login(fixture.viewer);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const viewer = { authorization: `Bearer ${viewerToken}`, 'content-type': 'application/json' };
  const prefix = `/api/gis/${fixture.projectId}`;
  const created = await request(`${prefix}/layers`, { method: 'POST', headers, body: JSON.stringify({ name: 'Attachment native fixture',
    geojson: { type: 'FeatureCollection', features: ['editor-a', 'editor-b'].map((key, index) => ({ type: 'Feature',
      properties: { ProfileId: 'shared-photo', __geoport_uid: key }, geometry: { type: 'Point', coordinates: [121 + index * 0.01, 24] } })) } }) });
  expect(created.status).toBe(201); const layer = (await created.json()).data;
  const original = Buffer.from('date,displacement,not-selected\n2026-12-03,2.5,PRIVATE-COLUMN\n2026-12-04,,SECRET\n');
  const config = { xColumn: 'date', yColumns: ['displacement'], xType: 'datetime', timeFormat: 'YYYY-MM-DD', unit: 'mm' };
  const base = `${prefix}/layers/${layer.id}/attachments`;
  const upload = async (kind, featureId) => {
    const form = new FormData();
    form.append('file', new Blob([kind === 'csv' ? original : await fs.readFile(fixture.fixtures.photo)]), kind === 'csv' ? 'survey.csv' : 'survey.png');
    form.append('kind', kind === 'csv' ? 'chart' : 'photo'); form.append('name', 'Native attachment');
    if (featureId) form.append('featureId', featureId);
    if (kind === 'csv') form.append('config', JSON.stringify(config));
    const response = await request(base, { method: 'POST', headers: { authorization: headers.authorization }, body: form });
    expect(response.status).toBe(201); return (await response.json()).data;
  };
  const layerCSV = await upload('csv'); const a = await upload('csv', 'editor-a');
  const b = await upload('csv', 'editor-b'); const image = await upload('image', 'editor-a');
  expect(layerCSV).toMatchObject({ kind: 'chart', featureId: null, revision: 1, rowCount: 2 });
  const aList = await request(base + '?featureId=editor-a', { headers: viewer });
  expect((await aList.json()).data.attachments.map(item => item.id)).toEqual([a.id, image.id]);
  const bList = await request(base + '?featureId=editor-b', { headers: viewer });
  expect((await bList.json()).data.attachments.map(item => item.id)).toEqual([b.id]);
  const raw = await request(`${base}/${a.id}/file`, { headers: viewer });
  expect(raw.status).toBe(200); expect(Buffer.from(await raw.arrayBuffer())).toEqual(original);
  const patched = await request(`${base}/${a.id}`, { method: 'PATCH', headers, body: JSON.stringify({ revision: 1, name: 'Edited chart', config: { ...config, unit: 'cm' } }) });
  expect(patched.status).toBe(200); expect((await patched.json()).data.revision).toBe(2);
  expect((await request(`${base}/${a.id}`, { method: 'PATCH', headers, body: JSON.stringify({ revision: 1, name: 'Stale' }) })).status).toBe(409);
  expect((await request(`${base}/${a.id}`, { method: 'PATCH', headers: viewer, body: JSON.stringify({ revision: 2, name: 'Forbidden' }) })).status).toBe(403);
  const measure = await request(`${prefix}/tools/measure`, { method: 'POST', headers: viewer, body: JSON.stringify({
    kind: 'distance', points: [[121, 24], [121.01, 24]] }) });
  expect(measure.status).toBe(200); expect((await measure.json()).data.metres).toBeGreaterThan(0);
  expect((await request(`${prefix}/tools/coordinates`, { method: 'POST', headers: viewer, body: '{}' })).status).toBe(403);
  const shareResponse = await request(`/api/project-publications/disaster/${fixture.projectId}/shares`, { method: 'POST', headers });
  expect(shareResponse.status).toBe(201); const share = (await shareResponse.json()).data;
  const guest = { headers: { 'X-Share-Token': share.token } };
  const publicBase = `/api/shared-project/gis/layers/${layer.id}/attachments`;
  const publicList = await request(publicBase + '?featureId=editor-a', guest); expect(publicList.status).toBe(200);
  expect(JSON.stringify(await publicList.json())).not.toMatch(/not-selected|storagePath|storage_path|uploads\//);
  const chart = await request(`${publicBase}/${a.id}/chart`, guest); expect(chart.status).toBe(200);
  const chartData = (await chart.json()).data;
  expect(chartData.series[0].data).toEqual([{ x: '2026-12-02T16:00:00.000Z', y: 2.5 }, { x: '2026-12-03T16:00:00.000Z', y: null }]);
  expect(JSON.stringify(chartData)).not.toMatch(/PRIVATE-COLUMN|SECRET|not-selected/);
  expect((await request(`${publicBase}/${a.id}/file`, guest)).status).toBe(404);
  expect((await request(`/api/shared-project/assets/files/${a.id}`, guest)).status).toBe(404);
  const photo = await request(`${publicBase}/${image.id}/file`, guest); expect(photo.status).toBe(200);
  expect(Buffer.from(await photo.arrayBuffer())).toEqual(await fs.readFile(fixture.fixtures.photo));
  const snapshot = await request('/api/shared-project', guest); expect(snapshot.status).toBe(200);
  const snapshotData = (await snapshot.json()).data;
  expect(snapshotData.files.map(file => file.id)).not.toEqual(expect.arrayContaining([a.id, b.id, image.id, layerCSV.id]));
  for (const id of [a.id, b.id, image.id, layerCSV.id]) expect(snapshotData.files.some(file => file.id === id)).toBe(false);
  const relogin = await login({ username: fixture.username, password: fixture.password });
  const persisted = await request(base + '?featureId=editor-a', { headers: { authorization: `Bearer ${relogin}` } });
  expect((await persisted.json()).data.attachments[0]).toMatchObject({ id: a.id, revision: 2, name: 'Edited chart', config: { unit: 'cm' } });
  const unchanged = await request(`${base}/${a.id}/file`, { headers }); expect(Buffer.from(await unchanged.arrayBuffer())).toEqual(original);
  expect((await request(`/api/project-publications/disaster/${fixture.projectId}/shares/${share.id}`, { method: 'DELETE', headers })).status).toBe(200);
  for (const suffix of ['', `/${a.id}/chart`, `/${image.id}/file`]) expect((await request(publicBase + suffix, guest)).status).toBe(404);
  expect((await request(`${base}/${a.id}`, { method: 'DELETE', headers })).status).toBe(200);
  expect((await request(`${base}/${a.id}/chart`, { headers })).status).toBe(404);
  expect((await request(`${prefix}/layers/${layer.id}`, { method: 'DELETE', headers })).status).toBe(200);
  expect((await request(`${base}/${b.id}/file`, { headers })).status).toBe(404);
}, 90000);

check('real JSONB list filtering isolates one target from 500 other feature attachments before LIMIT', async () => {
  const request = (pathname, options = {}) => fetch(ready.backendOrigin + pathname, { ...options, signal: AbortSignal.timeout(30000) });
  const login = await request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: fixture.username, password: fixture.password }) });
  expect(login.status).toBe(200); const { token } = await login.json();
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const others = Array.from({ length: 500 }, (_, index) => `other-editor-${index}`);
  const features = ['current-editor', ...others].map((key, index) => ({ type: 'Feature',
    properties: { ProfileId: key, __geoport_uid: key }, geometry: { type: 'Point', coordinates: [121 + index * 0.000001, 24] } }));
  const created = await request(`/api/gis/${fixture.projectId}/layers`, { method: 'POST', headers,
    body: JSON.stringify({ name: 'Per-target list limit fixture', geojson: { type: 'FeatureCollection', features } }) });
  expect(created.status).toBe(201); const layer = (await created.json()).data;
  const base = `/api/gis/${fixture.projectId}/layers/${layer.id}/attachments`;
  const upload = async featureId => {
    const form = new FormData(); form.append('kind', 'chart');
    form.append('file', new Blob(['x,y\n1,2\n']), 'scope.csv');
    if (featureId !== null) form.append('featureId', featureId);
    const response = await request(base, { method: 'POST', headers: { authorization: headers.authorization }, body: form });
    expect(response.status).toBe(201); return (await response.json()).data;
  };
  // Leave room in the fixture pool for feature reads while parent locks serialize commits.
  let next = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (next < others.length) await upload(others[next++]);
  }));
  const current = await upload('current-editor'), layerChart = await upload(null);
  for (const [suffix, id] of [['?featureId=current-editor', current.id], ['', layerChart.id]]) {
    const response = await request(base + suffix, { headers }); expect(response.status).toBe(200);
    expect((await response.json()).data.attachments.map(item => item.id)).toEqual([id]);
  }
  const shared = await request(`/api/project-publications/disaster/${fixture.projectId}/shares`, { method: 'POST', headers });
  expect(shared.status).toBe(201); const share = (await shared.json()).data;
  const publicBase = `/api/shared-project/gis/layers/${layer.id}/attachments`;
  for (const [suffix, id] of [['?featureId=current-editor', current.id], ['', layerChart.id]]) {
    const response = await request(publicBase + suffix, { headers: { 'X-Share-Token': share.token } });
    expect(response.status).toBe(200);
    const items = (await response.json()).data.attachments;
    expect(items.map(item => item.id)).toEqual([id]); expect(items[0].kind).toBe('chart');
  }
}, 120000);
