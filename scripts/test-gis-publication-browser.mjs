import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.GEOPORT_PLAYWRIGHT_PATH || 'playwright');
assert.match(process.argv[2] || '', /^\/tmp\/geoport-gis-accept-[^/]+\/fixture\.json$/, 'Use only the disposable server handoff');
const fixture = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
assert.ok(fixture.testOnly && fixture.backendOrigin && fixture.projectId && fixture.username && fixture.password);
const origin = 'http://127.0.0.1:5178';
const output = path.resolve('.Codex/artifacts/gis-publication');
await fs.mkdir(output, { recursive: true });
const children = [];
let browser;
async function ready(url) {
  for (let i = 0; i < 120; i++) {
    if (await fetch(url).then(r => r.ok).catch(() => false)) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Isolated service did not start: ${url}`);
}
const account = await fetch(`${fixture.backendOrigin}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: fixture.username, password: fixture.password }) }).then(r => r.json());
assert.ok(account.token);
async function api(suffix, body, method = 'GET') {
  const response = await fetch(`${fixture.backendOrigin}/api/project-publications/disaster/${fixture.projectId}${suffix}`, {
    method, headers: { authorization: `Bearer ${account.token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {})
  });
  assert.ok(response.ok, `Publication ${suffix}: ${response.status}`);
  return response.headers.get('content-type')?.includes('application/json') ? (await response.json()).data : Buffer.from(await response.arrayBuffer());
}
try {
  children.push(spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '5178', '--strictPort'], {
    cwd: path.resolve('frontend'), stdio: 'ignore', env: { ...process.env, VITE_API_URL: '/api', VITE_STATIC_URL: '', VITE_BACKEND_ORIGIN: fixture.backendOrigin }
  }));
  children.push(spawn(process.env.TITILER_PYTHON || 'python3.11', ['-m', 'uvicorn', 'titiler_server:app', '--host', '127.0.0.1', '--port', '8082', '--no-access-log'], {
    cwd: path.resolve('backend'), stdio: 'ignore', env: { ...process.env, TITILER_ASSET_ORIGIN: fixture.backendOrigin }
  }));
  await ready(origin); await ready('http://127.0.0.1:8082/healthz');
  // The hover regression owns its zero-ID/photo fixtures in this disposable project only.
  const gisRoot = `${fixture.backendOrigin}/api/gis/${fixture.projectId}`;
  const native = async (suffix, body) => {
    const response = await fetch(gisRoot + suffix, { method: 'POST', headers: { authorization: `Bearer ${account.token}`, ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }) }, body: body instanceof FormData ? body : JSON.stringify(body) });
    assert.equal(response.status, 201, 'Disposable native fixture creation succeeds'); return (await response.json()).data;
  };
  const zero = await native('/layers', { name: `Acceptance drawings hover ${process.pid}`, geojson: { type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { ProfileId: 0 }, geometry: { type: 'Point', coordinates: [121.506, 25.006] } }
  ] } });
  for (const index of [1, 2]) {
    const body = new FormData();
    for (const [key, value] of Object.entries({ data_files_id: zero.id, feature_id: '0', upload_name: `Legacy photo ${index}`, upload_description: `Legacy zero-ID description ${index}`, feature_properties: JSON.stringify({ ProfileId: 0 }) })) body.append(key, value);
    body.append('file', new Blob([await fs.readFile(fixture.fixtures.photo)], { type: 'image/png' }), 'photo.png');
    const response = await fetch(`${fixture.backendOrigin}/api/data/feature/upload`, { method: 'POST', headers: { authorization: `Bearer ${account.token}` }, body });
    assert.equal(response.status, 200, 'Disposable legacy photo upload succeeds');
  }
  if (!(await api('')).gisLayers.some(layer => layer.kind === 'raster')) {
    const body = new FormData(); body.append('files', new Blob([await fs.readFile(fixture.fixtures.tiff)]), 'pixels.tif'); await native('/import', body);
  }
  const snapshot = await api('');
  assert.ok(snapshot.gisLayers?.some(layer => layer.kind === 'raster'));
  const drawing = snapshot.gisLayers.find(layer => layer.id === zero.id);
  assert.ok(drawing);
  const photos = snapshot.media.filter(media => media.collection === 'featurePhotos' && media.fileId === drawing.id);
  assert.ok(photos.length >= 2);
  assert.ok(photos.every(photo => String(photo.featureId) === '0'));
  const share = await api('/shares', {}, 'POST');
  assert.ok(share.token);
  browser = await chromium.launch({ headless: true, ...(process.env.GEOPORT_BROWSER_EXECUTABLE && { executablePath: process.env.GEOPORT_BROWSER_EXECUTABLE }) });
  const guest = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  await guest.addCookies([{ name: 'acceptance-sentinel', value: 'must-not-be-sent', url: origin }]);
  await guest.addInitScript(() => {
    window.acceptanceRevoked = [];
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = url => { window.acceptanceRevoked.push(url); revoke(url); };
  });
  await guest.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  const page = await guest.newPage();
  const errors = [], requests = [], tiles = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => { if (new URL(req.url()).pathname.startsWith('/api/')) requests.push(req); });
  page.on('response', res => { if (/\/gis\/layers\/.*\/tiles\//.test(res.url()) && res.ok()) tiles.push(res); });
  await page.goto(`${origin}/shared-project#${share.token}`);
  await page.locator('.shared-gis-map').waitFor();
  await page.waitForFunction(() => document.querySelector('.shared-gis')?.__vueParentComponent?.proxy && !Object.values(document.querySelector('.shared-gis').__vueParentComponent.proxy.pending).some(Boolean), null, { timeout: 120000 });
  assert.equal(await page.locator('.shared-gis-error').count(), 0);
  const raster = snapshot.gisLayers.find(layer => layer.kind === 'raster');
  await page.getByRole('button', { name: `縮放至 ${raster.name}`, exact: true }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.shared-gis-map .leaflet-tile-pane img')].some(image => image.src.startsWith('blob:') && image.complete && image.naturalWidth > 0), null, { timeout: 30000 });
  assert.ok(tiles.length, 'Public GeoTIFF served as scoped tiles');
  assert.equal(await page.locator('input[type=file], .gis-draw-tools, .publication-document').count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('authToken')), null);
  for (const request of requests) {
    assert.equal(request.method(), 'GET');
    assert.equal(request.headers().authorization, undefined);
    assert.equal(request.headers().cookie, undefined);
    assert.equal(request.url().includes(share.token), false);
  }
  await page.getByRole('button', { name: `縮放至 ${drawing.name}`, exact: true }).click();
  const featureEvent = async event => page.locator('.shared-gis').evaluate((el, { id, event }) => {
    el.__vueParentComponent.proxy.displays[id].eachLayer(layer => {
      if (String(layer.feature?.properties?.ProfileId) === '0') layer.fire(event, { latlng: layer.getLatLng() });
    });
  }, { id: drawing.id, event });
  const hover = async () => {
    await page.waitForFunction(() => { const map = document.querySelector('.shared-gis').__vueParentComponent.proxy.map; return !map._animatingZoom && !map._panAnim?._inProgress; });
    await page.waitForTimeout(350);
    const selected = await page.locator('.shared-gis').evaluate(el => JSON.stringify(el.__vueParentComponent.proxy.selected));
    await featureEvent('mouseover');
    await page.locator('.shared-gis-hover-preview').waitFor();
    await page.waitForFunction(() => document.querySelector('.shared-gis-hover-preview img')?.naturalWidth > 0);
    assert.equal(await page.locator('.shared-hover-caption p').textContent(), photos[0].description);
    assert.equal(await page.locator('.shared-hover-caption strong').textContent(), drawing.name);
    assert.match(await page.locator('.shared-hover-image span').textContent(), /2/);
    assert.equal(await page.locator('.leaflet-tooltip').filter({ hasText: '未命名圖徵' }).count(), 0);
    assert.equal(await page.locator('.shared-gis').evaluate(el => JSON.stringify(el.__vueParentComponent.proxy.selected)), selected);
    assert.equal(await page.getByRole('dialog', { name: '照片預覽', exact: true }).count(), 0);
    assert.equal(await page.locator('.shared-gis-hover-preview').evaluate(el => {
      const box = el.getBoundingClientRect(), map = el.closest('.shared-gis-canvas').getBoundingClientRect();
      return box.left >= Math.max(0, map.left) && box.right <= Math.min(innerWidth, map.right) + 1 && box.top >= Math.max(0, map.top) && box.bottom <= Math.min(innerHeight, map.bottom) + 1;
    }), true, 'Legacy zero-ID hover stays within map and viewport');
    return page.locator('.shared-gis-hover-preview img').getAttribute('src');
  };
  const hoverUrl = await hover();
  await page.screenshot({ path: path.join(output, 'public-legacy-zero-hover.png') });
  await featureEvent('mouseout');
  await page.locator('.shared-gis-hover-preview').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(url => window.acceptanceRevoked.includes(url), hoverUrl), true);
  const row = page.locator('.shared-gis-layer').filter({ has: page.getByRole('button', { name: `縮放至 ${drawing.name}`, exact: true }) });
  await hover(); await row.getByRole('checkbox').uncheck();
  await page.locator('.shared-gis-hover-preview').waitFor({ state: 'hidden' });
  await row.getByRole('checkbox').check();
  await page.waitForFunction(id => Boolean(document.querySelector('.shared-gis').__vueParentComponent.proxy.displays[id]) && !document.querySelector('.shared-gis').__vueParentComponent.proxy.pending[id], drawing.id);
  await hover();
  // Identify the saved feature with a photo through the real Leaflet instance, then fire its click.
  await page.locator('.shared-gis').evaluate((element, { id, featureId }) => {
    const vm = element.__vueParentComponent.proxy;
    vm.displays[id].eachLayer(layer => { if (String(layer.feature?.properties?.ProfileId) === String(featureId)) layer.fire('click'); });
  }, { id: drawing.id, featureId: photos[0].featureId });
  await page.getByRole('dialog', { name: '照片預覽', exact: true }).waitFor();
  assert.equal(await page.locator('.shared-gis-hover-preview').count(), 0);
  await page.waitForFunction(() => document.querySelector('dialog img')?.naturalWidth > 0);
  assert.ok(await page.locator('dialog .description').textContent());
  assert.equal(await page.getByRole('button', { name: '編輯照片敘述', exact: true }).count(), 0);
  await page.screenshot({ path: path.join(output, 'public-photo.png') });
  await page.getByRole('button', { name: '關閉照片預覽', exact: true }).click();
  await page.screenshot({ path: path.join(output, 'public-desktop.png') });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator('.shared-gis-map').scrollIntoViewIfNeeded();
    await hover();
    await page.screenshot({ path: path.join(output, `public-legacy-hover-mobile-${width}.png`) });
    await featureEvent('mouseout');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({ path: path.join(output, `public-mobile-${width}.png`) });
  }
  for (const request of requests) {
    assert.equal(request.method(), 'GET'); assert.equal(request.headers().authorization, undefined);
    assert.equal(request.headers().cookie, undefined); assert.equal(request.url().includes(share.token), false);
  }
  const afterPublic = await api('');
  assert.equal(JSON.stringify({ gisLayers: afterPublic.gisLayers, media: afterPublic.media }), JSON.stringify({ gisLayers: snapshot.gisLayers, media: snapshot.media }), 'Anonymous hover/gallery only read saved project data');
  const owned = await guest.request.get(`${origin}/api/shared-project/gis/layers/${drawing.id}`, { headers: { 'X-Share-Token': share.token } });
  assert.equal(owned.status(), 200);
  const forbidden = await guest.request.post(`${origin}/api/shared-project/gis/layers/${drawing.id}`, { headers: { 'X-Share-Token': share.token }, data: {} });
  assert.equal(forbidden.status(), 405);
  await api(`/shares/${share.id}`, undefined, 'DELETE');
  assert.equal((await guest.request.get(`${origin}/api/shared-project/gis/layers/${drawing.id}`, { headers: { 'X-Share-Token': share.token } })).status(), 404);
  await page.getByRole('button', { name: '重新整理', exact: true }).click();
  await page.locator('.shared-project-state[role=alert]').waitFor();
  assert.equal(await page.locator('.shared-gis-map').count(), 0);
  assert.deepEqual(errors, []);
  // Preview the actual saved report data with the normal publication component in a clean page.
  const reportPage = await browser.newPage({ viewport: { width: 1300, height: 1000 } });
  await reportPage.goto(`${origin}/login`);
  await reportPage.evaluate(async ({ token, pid }) => {
    localStorage.setItem('authToken', token);
    const [{ createApp, h, reactive }, { default: Actions }] = await Promise.all([import('/node_modules/.vite/deps/vue.js'), import('/src/components/project/ProjectPublicationActions.vue')]);
    document.querySelector('#app').replaceChildren();
    const root = document.createElement('div'); document.body.append(root);
    const state = reactive({ dark: false });
    window.publicationQA = state;
    createApp({ render: () => h(Actions, { kind: 'disaster', projectId: pid, projectName: '現地調查紀錄', allowShare: true, isDarkMode: state.dark }) }).mount(root);
  }, { token: account.token, pid: fixture.projectId });
  const action = reportPage.getByRole('button', { name: '產出事件調查報告', exact: true });
  const light = await action.evaluate(el => getComputedStyle(el).color);
  await reportPage.evaluate(() => { window.publicationQA.dark = true; });
  assert.notEqual(await action.evaluate(el => getComputedStyle(el).color), light);
  await reportPage.screenshot({ path: path.join(output, 'dark-actions.png') });
  await reportPage.evaluate(() => { window.publicationQA.dark = false; });
  await action.click();
  await reportPage.locator('.publication-document').waitFor();
  assert.ok(await reportPage.getByText('已儲存 GIS 圖徵', { exact: true }).count());
  await reportPage.locator('.publication-photos img').first().scrollIntoViewIfNeeded();
  await reportPage.waitForFunction(() => { const image = document.querySelector('.publication-photos img'); return image?.complete && image.naturalWidth > 0; });
  await reportPage.screenshot({ path: path.join(output, 'investigation-report.png') });
  for (const format of ['pdf', 'docx']) {
    const bytes = await api(`/report/${format}`);
    assert.ok(bytes.length > 1000);
    await fs.writeFile(path.join(output, `investigation.${format}`), bytes);
  }
  await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ passed: true, legacyZeroHover: true, descriptions: true, noCredentials: true, mobileBounds: [390, 320], publicRasterTiles: tiles.length, photos: photos.length, revocation: true, report: true }, null, 2));
  console.log(JSON.stringify({ passed: true, legacyZeroHover: true, publicRasterTiles: tiles.length, photos: photos.length, anonymousReadOnly: true, revocation: true, report: true, output }));
} finally {
  await browser?.close();
  for (const child of children) if (child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await exited; }
}
