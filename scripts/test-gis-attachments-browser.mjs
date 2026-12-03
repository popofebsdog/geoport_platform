import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

// Reuse the disposable PostgreSQL/native server, including its 30-minute watchdog.
const repo = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.GEOPORT_PLAYWRIGHT_PATH || 'playwright');
const output = path.join(repo, '.Codex/artifacts/gis-attachments');
const checks = [], errors = [];
const passed = name => { checks.push(name); console.log(`PASS ${name}`); };
let server, vite, browser, page, fixture, token;
let interrupted = false;
const interrupt = () => { interrupted = true; void browser?.close(); server?.kill('SIGTERM'); };
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);

async function startFixture() {
  server = spawn(process.execPath, [path.join(repo, 'scripts/test-rustgis-lite-server.mjs'), '--serve'], {
    cwd: repo, stdio: ['ignore', 'pipe', 'ignore']
  });
  const handoff = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('Disposable database startup timed out')), 180000);
    server.once('error', () => { clearTimeout(timer); reject(new Error('Disposable server could not start')); });
    server.once('exit', () => { clearTimeout(timer); reject(new Error('Disposable server stopped before readiness')); });
    server.stdout.on('data', chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      try { const value = JSON.parse(buffer.trim()); clearTimeout(timer); resolve(value); }
      catch { clearTimeout(timer); reject(new Error('Invalid disposable server handoff')); }
    });
  });
  assert.match(handoff.fixtureFile, /^\/tmp\/geoport-gis-accept-[^/]+\/fixture\.json$/);
  assert.equal((await fs.stat(handoff.fixtureFile)).mode & 0o077, 0, 'Credentials remain owner-only');
  fixture = JSON.parse(await fs.readFile(handoff.fixtureFile, 'utf8'));
  assert.ok(fixture.testOnly && fixture.username && fixture.password);
  assert.match(fixture.backendOrigin, /^http:\/\/127\.0\.0\.1:\d+$/);
}

async function request(suffix, { method = 'GET', body, auth = true, expected = 200 } = {}) {
  const response = await fetch(fixture.backendOrigin + suffix, {
    method, signal: AbortSignal.timeout(120000), headers: {
      ...(auth && token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' })
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  assert.equal(response.status, expected, `${method} ${suffix}: unexpected HTTP status`);
  return response.json();
}

async function startFrontend() {
  process.chdir(path.join(repo, 'frontend'));
  process.env.VITE_API_URL = '/api';
  process.env.VITE_STATIC_URL = '';
  const { createServer } = await import(new URL('../frontend/node_modules/vite/dist/node/index.js', import.meta.url));
  const { default: vue } = await import(new URL('../frontend/node_modules/@vitejs/plugin-vue/dist/index.mjs', import.meta.url));
  vite = await createServer({
    configFile: false, root: path.join(repo, 'frontend'), logLevel: 'silent',
    cacheDir: path.join(fixture.fixtureRoot, 'vite-cache'),
    optimizeDeps: { include: ['vue', 'vue-router'] },
    resolve: { alias: { '@': path.join(repo, 'frontend/src') } },
    plugins: [vue(), { name: 'isolated-attachment-harness',
      resolveId(id) { if (id === '/__gis-attachments-runtime.js') return id; },
      load(id) { if (id === '/__gis-attachments-runtime.js') return "export { createApp, h } from 'vue'; export { createRouter, createMemoryHistory, RouterView } from 'vue-router';"; },
      configureServer(instance) {
      instance.middlewares.use('/__gis-attachments-acceptance.html', (_req, res) => {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end('<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><title>GIS attachment acceptance</title><body style="margin:0"><div id="gis-check" style="height:100dvh;display:flex"></div></body></html>');
      });
    } }],
    server: { host: '127.0.0.1', port: 5179, strictPort: true, open: false,
      // The reused fixture allowlist predates 5179; this same-origin proxy is its HTTP client.
      proxy: Object.fromEntries(['/api', '/uploads'].map(prefix => [prefix, { target: fixture.backendOrigin, changeOrigin: true,
        configure(proxy) { proxy.on('proxyReq', req => req.removeHeader('origin')); } }])) }
  });
  await vite.listen();
}

async function idle() {
  await page.locator('.gis-progress').waitFor({ state: 'hidden', timeout: 120000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.attachment-panel')].every(el => el.getAttribute('aria-busy') !== 'true'));
  assert.equal(await page.locator('.gis-error, .attachment-panel > [role=alert]').count(), 0, 'Workspace and attachments loaded without errors');
}

async function mount() {
  await page.goto('http://127.0.0.1:5179/__gis-attachments-acceptance.html');
  await page.evaluate(async account => {
    localStorage.clear();
    const login = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: account.username, password: account.password }) });
    const result = await login.json();
    if (!result.success || !result.token) throw new Error(`Disposable login failed (HTTP ${login.status})`);
    localStorage.setItem('authToken', result.token);
    const [{ createApp, h, createRouter, createMemoryHistory, RouterView }, { default: Lite }] = await Promise.all([
      import('/__gis-attachments-runtime.js'),
      import('/src/components/project/RustGISLite.vue'), import('/src/assets/styles/main.css')
    ]);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => h(Lite, { project: { projectId: account.projectId, name: 'Attachment field survey' } }) } }] });
    const app = createApp({ render: () => h(RouterView) });
    app.provide('canEdit', true); app.use(router);
    await router.push('/'); await router.isReady(); app.mount('#gis-check');
  }, { username: fixture.username, password: fixture.password, projectId: fixture.projectId });
  await page.locator('.gis-lite').waitFor();
  await idle();
}

const layerPanel = () => page.locator('.attachment-panel').nth(0);
const featurePanel = () => page.locator('.feature-details .attachment-panel');
async function save() {
  await page.getByRole('button', { name: '確認變更', exact: true }).click();
  await idle();
  assert.equal(await page.getByRole('button', { name: '儲存選定圖層', exact: true }).isDisabled(), true);
}
async function fitDialog(dialog) {
  assert.equal(await dialog.evaluate(el => {
    const box = el.getBoundingClientRect();
    return box.left >= 0 && box.top >= 0 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1;
  }), true, 'Dialog fits the viewport');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'No horizontal page overflow');
}
async function sharedFeatureEvent(layerId, featureId, event) {
  await page.locator('.shared-gis').evaluate((el, { layerId, featureId, event }) => {
    const vm = el.__vueParentComponent.proxy;
    let found = false;
    vm.displays[layerId].eachLayer(layer => {
      const properties = layer.feature?.properties;
      if (String(properties?.__geoport_uid ?? properties?.ProfileId) === featureId) {
        found = true; layer.fire(event, { latlng: layer.getLatLng?.() || layer.getBounds().getCenter() });
      }
    });
    if (!found) throw new Error('Saved public feature not found');
  }, { layerId, featureId, event });
}
async function sharedHover(layerId, featureId, description) {
  await page.waitForFunction(() => { const map = document.querySelector('.shared-gis').__vueParentComponent.proxy.map; return !map._animatingZoom && !map._panAnim?._inProgress; });
  await page.waitForTimeout(350);
  const before = await page.locator('.shared-gis').evaluate(el => JSON.stringify(el.__vueParentComponent.proxy.selected));
  await sharedFeatureEvent(layerId, featureId, 'mouseover');
  const preview = page.locator('.shared-gis-hover-preview');
  await preview.waitFor();
  await page.waitForFunction(() => document.querySelector('.shared-gis-hover-preview img')?.naturalWidth > 0);
  assert.equal(await preview.locator('.shared-hover-caption p').textContent(), description);
  assert.equal(await page.locator('.shared-gis').evaluate(el => JSON.stringify(el.__vueParentComponent.proxy.selected)), before, 'Hover never changes the selected feature');
  assert.equal(await page.getByRole('dialog', { name: '照片預覽', exact: true }).count(), 0);
  assert.equal(await page.locator('.leaflet-tooltip').filter({ hasText: '未命名圖徵' }).count(), 0);
  assert.equal(await preview.evaluate(el => {
    const box = el.getBoundingClientRect(), map = el.closest('.shared-gis-canvas').getBoundingClientRect();
    return box.left >= Math.max(0, map.left) && box.right <= Math.min(innerWidth, map.right) + 1 && box.top >= Math.max(0, map.top) && box.bottom <= Math.min(innerHeight, map.bottom) + 1;
  }), true, 'Public hover image and caption fit map and viewport');
  return preview.locator('img').getAttribute('src');
}
async function coordinate(type, crs, text, label) {
  await page.getByRole('button', { name: '輸入座標', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '輸入座標', exact: true });
  await dialog.getByRole('combobox', { name: /^圖徵類型/ }).selectOption(type);
  await dialog.getByRole('combobox', { name: /^座標系統/ }).selectOption(crs);
  await dialog.getByLabel('圖徵名稱', { exact: true }).fill(label);
  await dialog.getByLabel('貼上座標', { exact: true }).check();
  await dialog.getByLabel('CSV 或 Tab 座標', { exact: true }).fill(text);
  await fitDialog(dialog);
  await dialog.getByRole('button', { name: '加入圖徵', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await save();
}
async function addAttachment(panel, kind, name, csv) {
  await panel.getByRole('button', { name: kind === 'chart' ? '新增 CSV 圖表' : '新增照片附件', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新增附件', exact: true });
  await dialog.locator('input[type=file]').setInputFiles(kind === 'chart'
    ? { name: 'gnss-5000.csv', mimeType: 'text/csv', buffer: csv } : fixture.fixtures.photo);
  await dialog.getByLabel('標題', { exact: true }).fill(name);
  await dialog.getByLabel('敘述', { exact: true }).fill(`${name} survey evidence`);
  if (kind === 'chart') {
    await dialog.getByRole('combobox', { name: /^X 軸欄位/ }).selectOption('Time');
    await dialog.getByRole('combobox', { name: /^X 軸類型/ }).selectOption('datetime');
    await dialog.getByLabel('單位', { exact: true }).fill('mm');
    for (const checkbox of await dialog.locator('input[type=checkbox]').all()) {
      await checkbox.setChecked(['East', 'North'].includes(await checkbox.inputValue()));
    }
    assert.equal(await dialog.getByRole('columnheader').count(), 3, 'Preview contains only selected columns');
  }
  await fitDialog(dialog);
  const uploaded = page.waitForResponse(res => new URL(res.url()).pathname.endsWith('/attachments') && res.request().method() === 'POST');
  await dialog.getByRole('button', { name: '上傳附件', exact: true }).click();
  const response = await uploaded;
  const result = await response.json();
  assert.equal(response.status(), 201, `${name} upload must succeed: ${result.message || 'unexpected response'}`);
  await dialog.waitFor({ state: 'hidden' });
  await panel.getByRole('button', { name: `${kind === 'chart' ? '開啟圖表' : '開啟照片'}：${name}`, exact: true }).waitFor();
  await idle();
  console.log(`STEP uploaded ${name}`);
}
async function openChart(panel, name, screenshot) {
  await panel.getByRole('button', { name: `開啟圖表：${name}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '附件圖表', exact: true });
  await dialog.locator('canvas').waitFor();
  await fitDialog(dialog);
  const pixels = await dialog.locator('canvas').evaluate(canvas => {
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let colored = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 3] && Math.max(...data.slice(i, i + 3)) - Math.min(...data.slice(i, i + 3)) > 50) colored++;
    return { width: canvas.width, height: canvas.height, colored };
  });
  assert.ok(pixels.width > 150 && pixels.height > 150 && pixels.colored > 100, 'Actual Chart.js canvas contains colored series pixels');
  await page.screenshot({ path: path.join(output, screenshot) });
  return dialog;
}

try {
  await fs.mkdir(output, { recursive: true });
  await startFixture();
  const login = await request('/api/auth/login', { method: 'POST', auth: false, body: { username: fixture.username, password: fixture.password } });
  assert.ok(login.token); token = login.token;
  const root = `/api/gis/${fixture.projectId}`;
  assert.equal((await request(root)).data.engine.available, true);
  await startFrontend();
  console.log('STEP isolated backend ready; frontend 5179 ready');
  browser = await chromium.launch({ headless: true, executablePath: process.env.GEOPORT_BROWSER_EXECUTABLE || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  // The acceptance dataset and imagery are local; background basemaps are not test dependencies.
  await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  page = await context.newPage();
  page.setDefaultTimeout(45000);
  page.on('pageerror', error => errors.push(error.message));
  await mount();
  console.log('STEP authenticated GIS workspace mounted');
  await page.getByRole('button', { name: '新增圖層', exact: true }).click();
  await page.getByRole('button', { name: '空白圖層', exact: true }).click();
  await idle();
  const name = `Attachment acceptance ${process.pid}`;
  await page.locator('#gis-layer-name').fill(name); await page.locator('#gis-layer-name').blur(); await save();
  const layerId = (await request(root)).data.layers.find(layer => layer.name === name).id;
  const layerRoot = `${root}/layers/${layerId}`;
  const readLayer = async () => (await request(layerRoot)).data;
  await coordinate('Point', 'EPSG:3826', 'X,Y\n250000,2700000', 'TWD97 survey point');
  await coordinate('LineString', 'EPSG:4326', '121,24.4\n121.001,24.401', 'Survey line');
  await page.setViewportSize({ width: 320, height: 844 });
  await coordinate('Polygon', 'EPSG:3826', '250000,2700000\n250100,2700000\n250100,2700100', 'Survey polygon');
  await page.setViewportSize({ width: 1440, height: 1000 });
  const saved = await readLayer();
  assert.deepEqual(saved.geojson.features.map(feature => feature.geometry.type), ['Point', 'LineString', 'Polygon']);
  const point = saved.geojson.features[0];
  assert.ok(Math.abs(point.geometry.coordinates[0] - 121) < 0.001 && Math.abs(point.geometry.coordinates[1] - 24.4061114) < 0.001);
  const featureId = String(point.properties.__geoport_uid ?? point.properties.ProfileId);
  passed('native coordinate point/line/polygon entry, TWD97 conversion and explicit save');

  await page.getByRole('button', { name: '縮放至圖層', exact: true }).click();
  const beforeMeasure = await readLayer();
  for (const [button, vertices, unit] of [
    ['量測距離', [[.3, .4], [.6, .6]], 'm'], ['量測面積', [[.3, .3], [.6, .3], [.6, .6]], 'm²']
  ]) {
    await page.getByRole('button', { name: button, exact: true }).click();
    const box = await page.locator('.gis-map').boundingBox();
    for (const [x, y] of vertices) await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
    const response = page.waitForResponse(res => res.url().endsWith('/tools/measure') && res.request().method() === 'POST');
    await page.getByRole('button', { name: '完成編輯', exact: true }).click();
    const result = await (await response).json();
    assert.equal(result.success, true);
    assert.equal(result.data.kind, unit === 'm' ? 'distance' : 'area');
    assert.ok(result.data[unit === 'm' ? 'metres' : 'squareMetres'] > 0);
    await page.locator('.measurement-result strong').waitFor();
    assert.ok((await page.locator('.measurement-result').innerText()).includes(unit));
    await page.screenshot({ path: path.join(output, unit === 'm' ? 'measurement-distance.png' : 'measurement-area.png') });
    await page.getByRole('button', { name: '清除量測', exact: true }).click();
    assert.deepEqual(await readLayer(), beforeMeasure, 'Temporary measurement does not mutate the saved layer');
  }
  passed('real UI/native distance and area measurement without layer mutation');
  await page.locator('#gis-feature').selectOption(featureId); await idle();
  const csv = Buffer.from('Time,East,North,PrivateNote\n' + Array.from({ length: 5000 }, (_, i) => [
    i === 4999 ? 'ambiguous-date' : new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    i === 1 ? '' : (Math.sin(i / 40) * 12 + i / 100).toFixed(3), (Math.cos(i / 30) * 9).toFixed(3), 'internal-only'
  ].join(',')).join('\n') + '\n');
  for (const [panel, scope] of [[layerPanel(), 'Layer'], [featurePanel(), 'Feature']]) {
    await addAttachment(panel, 'photo', `${scope} photo`);
    await addAttachment(panel, 'chart', `${scope} GNSS`, csv);
    await openChart(panel, `${scope} GNSS`, `${scope.toLowerCase()}-chart-desktop.png`);
    await page.getByRole('button', { name: '關閉圖表', exact: true }).click();
  }
  const list = async (key = null) => (await request(`${layerRoot}/attachments${key === null ? '' : `?featureId=${encodeURIComponent(key)}`}`)).data.attachments;
  const layerItems = await list(), featureItems = await list(featureId);
  assert.equal(layerItems.length, 2); assert.equal(featureItems.length, 2);
  assert.ok(layerItems.every(item => item.featureId === null));
  assert.ok(featureItems.every(item => item.featureId === featureId));
  const layerChart = layerItems.find(item => item.kind === 'chart'), featureChart = featureItems.find(item => item.kind === 'chart');
  const layerPhoto = layerItems.find(item => item.kind === 'photo'), featurePhoto = featureItems.find(item => item.kind === 'photo');
  for (const chart of [layerChart, featureChart]) {
    const body = (await request(`${layerRoot}/attachments/${chart.id}/chart`)).data;
    assert.equal(body.rowCount, 5000); assert.equal(body.plottedCount, 4999);
    assert.deepEqual(body.series.map(series => series.name), ['East', 'North']);
    assert.equal(body.series[0].data[1].y, null, 'Missing numeric sample is not silently converted to zero');
    assert.equal(body.warnings.length, 2);
  }
  passed('layer and stable-feature photos/charts, actual 5000-row CSV on native-saved layers and missing-value warnings');

  await mount();
  await page.getByRole('button', { name, exact: true }).click(); await idle();
  await page.locator('#gis-feature').selectOption(featureId); await idle();
  for (const [panel, title] of [[layerPanel(), 'Layer photo'], [featurePanel(), 'Feature photo']]) {
    await panel.getByRole('button', { name: `開啟照片：${title}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '照片預覽', exact: true });
    await dialog.waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('dialog img')].some(image => image.complete && image.naturalWidth > 0));
    await fitDialog(dialog);
    await page.screenshot({ path: path.join(output, `${title.startsWith('Layer') ? 'layer' : 'feature'}-photo.png`) });
    await page.getByRole('button', { name: '關閉照片預覽', exact: true }).click();
  }
  await page.getByRole('button', { name: '選取', exact: true }).click();
  await page.locator('.gis-point').first().click();
  await page.getByRole('dialog', { name: '照片預覽', exact: true }).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('dialog img')].some(image => image.complete && image.naturalWidth > 0));
  await page.screenshot({ path: path.join(output, 'mapped-feature-attachment.png') });
  await page.getByRole('button', { name: '關閉照片預覽', exact: true }).click();
  await featurePanel().getByRole('button', { name: '編輯附件：Feature GNSS', exact: true }).click();
  const edit = page.getByRole('dialog', { name: '編輯附件', exact: true });
  await edit.getByLabel('單位', { exact: true }).fill('cm');
  await edit.getByLabel('敘述', { exact: true }).fill('Edited unit after re-login');
  await edit.getByRole('button', { name: '儲存設定', exact: true }).click(); await edit.waitFor({ state: 'hidden' }); await idle();
  assert.equal((await list(featureId)).find(item => item.id === featureChart.id).config.unit, 'cm');
  const download = page.waitForEvent('download');
  await featurePanel().getByRole('button', { name: '下載原始 CSV', exact: true }).click();
  const downloaded = await download;
  assert.deepEqual(await fs.readFile(await downloaded.path()), csv, 'Editing settings leaves the original CSV byte-for-byte unchanged');
  await mount(); await page.getByRole('button', { name, exact: true }).click(); await idle();
  await page.locator('#gis-feature').selectOption(featureId); await idle();
  await openChart(featurePanel(), 'Feature GNSS', 'feature-chart-relogin.png');
  await page.getByRole('button', { name: '關閉圖表', exact: true }).click();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await openChart(featurePanel(), 'Feature GNSS', `feature-chart-mobile-${width}.png`);
    await page.getByRole('button', { name: '關閉圖表', exact: true }).click();
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  passed('fresh login persistence, rendered photos/charts, editable unit and immutable CSV download, mobile 390/320');

  const publication = `/api/project-publications/disaster/${fixture.projectId}`;
  const share = (await request(`${publication}/shares`, { method: 'POST', body: {}, expected: 201 })).data;
  assert.ok(share.token && share.id);
  const guest = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await guest.addCookies([{ name: 'acceptance-sentinel', value: 'must-not-be-sent', url: 'http://127.0.0.1:5179' }]);
  await guest.addInitScript(() => {
    window.acceptanceRevoked = [];
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = url => { window.acceptanceRevoked.push(url); revoke(url); };
  });
  await guest.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  const privatePage = page;
  page = await guest.newPage(); page.setDefaultTimeout(45000);
  page.on('pageerror', error => errors.push(error.message));
  const publicRequests = [];
  page.on('request', req => { if (new URL(req.url()).pathname.startsWith('/api/')) publicRequests.push(req); });
  await page.goto(`http://127.0.0.1:5179/shared-project#${share.token}`);
  await page.locator('.shared-gis-map').waitFor();
  await page.getByRole('button', { name: `縮放至 ${name}`, exact: true }).waitFor();
  const row = page.locator('.shared-gis-layer').filter({ has: page.getByRole('button', { name: `縮放至 ${name}`, exact: true }) });
  await row.getByRole('button', { name: '照片與圖表', exact: true }).click();
  await openChart(row.locator('.attachment-panel'), 'Layer GNSS', 'public-layer-chart.png');
  await page.getByRole('button', { name: '關閉圖表', exact: true }).click();
  await page.getByRole('button', { name: `縮放至 ${name}`, exact: true }).click();
  const hoverDescription = 'Feature photo survey evidence';
  const featureBeforeHover = await list(featureId);
  const hoverUrl = await sharedHover(layerId, featureId, hoverDescription);
  await page.screenshot({ path: path.join(output, 'public-modern-hover.png') });
  await sharedFeatureEvent(layerId, featureId, 'mouseout');
  await page.locator('.shared-gis-hover-preview').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(url => window.acceptanceRevoked.includes(url), hoverUrl), true, 'Mouseout revokes the anonymous hover blob');
  await sharedFeatureEvent(layerId, featureId, 'mouseover');
  await sharedFeatureEvent(layerId, featureId, 'mouseout');
  await page.waitForTimeout(350);
  assert.equal(await page.locator('.shared-gis-hover-preview').count(), 0, 'Leaving before 220ms cannot produce a late preview');
  await sharedHover(layerId, featureId, hoverDescription);
  await row.getByRole('checkbox').uncheck();
  await page.locator('.shared-gis-hover-preview').waitFor({ state: 'hidden' });
  await row.getByRole('checkbox').check();
  await page.waitForFunction(id => Boolean(document.querySelector('.shared-gis').__vueParentComponent.proxy.displays[id]) && !document.querySelector('.shared-gis').__vueParentComponent.proxy.pending[id], layerId);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator('.shared-gis-map').scrollIntoViewIfNeeded();
    await page.getByRole('button', { name: `縮放至 ${name}`, exact: true }).click();
    await page.locator('.shared-gis-map').scrollIntoViewIfNeeded();
    await sharedHover(layerId, featureId, hoverDescription);
    await page.screenshot({ path: path.join(output, `public-modern-hover-mobile-${width}.png`) });
    await sharedFeatureEvent(layerId, featureId, 'mouseout');
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await sharedHover(layerId, featureId, hoverDescription);
  await page.locator('.shared-gis').evaluate((el, { layerId, featureId }) => {
    el.__vueParentComponent.proxy.displays[layerId].eachLayer(layer => {
      const properties = layer.feature?.properties;
      if (String(properties?.__geoport_uid ?? properties?.ProfileId) === featureId) layer.fire('click');
    });
  }, { layerId, featureId });
  await page.getByRole('dialog', { name: '照片預覽', exact: true }).waitFor();
  assert.equal(await page.locator('.shared-gis-hover-preview').count(), 0, 'Click replaces hover with the existing large gallery');
  await page.waitForFunction(() => [...document.querySelectorAll('dialog img')].some(image => image.complete && image.naturalWidth > 0));
  await page.screenshot({ path: path.join(output, 'public-mapped-feature-attachment.png') });
  await page.getByRole('button', { name: '關閉照片預覽', exact: true }).click();
  assert.deepEqual(await list(featureId), featureBeforeHover, 'Anonymous hover and gallery do not mutate attachment records');
  passed('anonymous modern-photo hover, description, no unnamed tooltip, delayed mouseout cleanup, toggle, mobile bounds and direct gallery');
  await openChart(page.locator('.shared-gis-details .attachment-panel'), 'Feature GNSS', 'public-feature-chart.png');
  assert.equal(await page.getByRole('button', { name: '編輯圖表設定', exact: true }).count(), 0);
  await page.getByRole('button', { name: '關閉圖表', exact: true }).click();
  await page.locator('.shared-gis-details .attachment-panel').getByRole('button', { name: '開啟照片：Feature photo', exact: true }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('dialog img')].some(image => image.complete && image.naturalWidth > 0));
  assert.equal(await page.getByRole('button', { name: '編輯照片敘述', exact: true }).count(), 0);
  await page.screenshot({ path: path.join(output, 'public-feature-photo.png') });
  await page.getByRole('button', { name: '關閉照片預覽', exact: true }).click();
  assert.equal(await page.locator('input[type=file]').count(), 0);
  assert.equal(await page.getByRole('button', { name: '下載原始 CSV', exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('authToken')), null);
  for (const req of publicRequests) {
    assert.equal(req.method(), 'GET'); assert.equal(req.headers().authorization, undefined);
    assert.equal(req.headers().cookie, undefined); assert.equal(req.url().includes(share.token), false);
  }
  const publicRoot = `http://127.0.0.1:5179/api/shared-project/gis/layers/${layerId}/attachments`;
  const guestRead = suffix => guest.request.get(publicRoot + suffix, { headers: { 'X-Share-Token': share.token } });
  const publicBody = await (await guestRead(`/${featureChart.id}/chart`)).json();
  assert.equal(publicBody.data.config.unit, 'cm');
  assert.deepEqual(publicBody.data.headers, ['Time', 'East', 'North']);
  assert.equal(JSON.stringify(publicBody).includes('internal-only'), false);
  assert.equal((await guestRead(`/${featureChart.id}/file`)).status(), 404);
  assert.equal((await guestRead(`/${featurePhoto.id}/file`)).status(), 200);
  for (const method of ['post', 'patch', 'delete']) {
    assert.equal((await guest.request[method](`${publicRoot}/${featureChart.id}`, { headers: { 'X-Share-Token': share.token }, data: {} })).status(), 405);
  }
  await page.setViewportSize({ width: 320, height: 844 });
  await openChart(page.locator('.shared-gis-details .attachment-panel'), 'Feature GNSS', 'public-feature-chart-mobile-320.png');
  await page.getByRole('button', { name: '關閉圖表', exact: true }).click();
  await request(`${publication}/shares/${share.id}`, { method: 'DELETE' });
  for (const suffix of ['', `/${featureChart.id}/chart`, `/${featurePhoto.id}/file`]) assert.equal((await guestRead(suffix)).status(), 404);
  await page.getByRole('button', { name: '重新整理', exact: true }).click();
  await page.locator('.shared-project-state[role=alert]').waitFor();
  assert.equal(await page.locator('.shared-gis-map').count(), 0);
  await page.screenshot({ path: path.join(output, 'public-revoked.png') });
  await guest.close(); page = privatePage;
  passed('anonymous layer/feature charts/photos, selected columns only, raw CSV and mutations denied, immediate revoke');

  for (const [panel, title] of [[layerPanel(), 'Layer photo'], [featurePanel(), 'Feature GNSS']]) {
    page.once('dialog', dialog => dialog.accept());
    await panel.getByRole('button', { name: `移除附件：${title}`, exact: true }).click();
    await panel.getByRole('button', { name: `移除附件：${title}`, exact: true }).waitFor({ state: 'hidden' });
    await idle();
  }
  assert.deepEqual((await list()).map(item => item.id), [layerChart.id]);
  assert.deepEqual((await list(featureId)).map(item => item.id), [featurePhoto.id]);
  await request(`${layerRoot}/attachments/${layerPhoto.id}/file`, { expected: 404 });
  await request(`${layerRoot}/attachments/${featureChart.id}/chart`, { expected: 404 });
  await mount(); await page.getByRole('button', { name, exact: true }).click(); await idle();
  await page.locator('#gis-feature').selectOption(featureId); await idle();
  assert.equal(await layerPanel().getByRole('button', { name: '開啟照片：Layer photo', exact: true }).count(), 0);
  assert.equal(await featurePanel().getByRole('button', { name: '開啟圖表：Feature GNSS', exact: true }).count(), 0);
  assert.deepEqual((await readLayer()).geojson, saved.geojson);
  const workspace = (await request(root)).data;
  assert.equal(workspace.layers.some(layer => [layerPhoto.id, featurePhoto.id, layerChart.id, featureChart.id].includes(layer.id)), false, 'Attachments never appear as GIS layers');
  await page.screenshot({ path: path.join(output, 'desktop-after-delete.png') });
  assert.deepEqual(errors, []);
  passed('scoped deletion persists after login, counterpart attachments and native geometry retained');
  await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ passed: true, checks, rows: 5000, errors }, null, 2));
  await fs.rm(path.join(output, 'failure.png'), { force: true });
  console.log(JSON.stringify({ passed: true, checks: checks.length, rows: 5000, output }));
} catch (error) {
  await page?.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
  // Do not dump fixtures, request headers, storage, or token-bearing URLs on failure.
  const hover = await page?.locator('.shared-gis').evaluate(el => {
    const vm = el.__vueParentComponent.proxy;
    return { pendingTimer: !!vm.hoverTimer, aborted: vm.hoverController?.signal.aborted, hasPhoto: !!vm.hoverPhoto, selected: !!vm.selected, moving: !!vm.map?._animatingZoom };
  }).catch(() => null);
  console.error(JSON.stringify({ passed: false, failure: error.message.split('\nCall log:')[0], checks, errors, hover }));
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await vite?.close().catch(() => {});
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit');
    server.kill('SIGTERM');
    const timeout = setTimeout(() => server.kill('SIGKILL'), 45000);
    await exited; clearTimeout(timeout);
  }
  if (fixture) assert.equal(await fs.stat(fixture.fixtureRoot).then(() => true, () => false), false, 'Disposable database, uploads and private fixture cleaned');
  process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
  if (interrupted) process.exitCode = 1;
  console.log('CLEANUP browser, frontend 5179, backend, PostgreSQL and private fixtures stopped');
}
