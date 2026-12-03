import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.GEOPORT_PLAYWRIGHT_PATH || 'playwright');
const sharp = createRequire(new URL('../backend/package.json', import.meta.url))('sharp');
const fixture = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
assert.ok(fixture.testOnly && fixture.backendOrigin && fixture.projectId && fixture.username && fixture.password, 'Use the disposable GIS server fixture, never a real account');
const origin = 'http://127.0.0.1:5178';
const output = path.resolve('.Codex/artifacts/rustgis-lite');
const harness = path.resolve('frontend/public/__gis-lite-acceptance.html');
const children = [];
const errors = [];
const imageResponses = [];
const layerName = `Acceptance drawings ${process.pid}`;
const editedDescription = '已更新：坡面裂縫延伸至道路側，安排後續追蹤。';
const stop = async child => {
  if (child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  await exited;
};
async function ready(url) {
  for (let i = 0; i < 120; i++) {
    if (children.some(child => child.exitCode !== null)) throw new Error('An isolated test service stopped');
    if (await fetch(url).then(response => response.ok).catch(() => false)) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Test service did not start: ${url}`);
}
await fs.mkdir(output, { recursive: true });
await fs.writeFile(harness, '<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><title>Isolated GIS acceptance</title><body style="margin:0"><div id="gis-check" style="height:100dvh;display:flex"></div></body></html>');
let browser, page;
try {
  children.push(spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '5178', '--strictPort'], {
    cwd: path.resolve('frontend'), stdio: 'ignore', env: { ...process.env, VITE_API_URL: '/api', VITE_STATIC_URL: '', VITE_BACKEND_ORIGIN: fixture.backendOrigin,
      VITE_TITILER_URL: '/titiler', VITE_TITILER_ORIGIN: 'http://127.0.0.1:8082', VITE_TITILER_ASSET_ORIGIN: fixture.backendOrigin }
  }));
  children.push(spawn(process.env.TITILER_PYTHON || 'python3.11', ['-m', 'uvicorn', 'titiler_server:app', '--host', '127.0.0.1', '--port', '8082', '--no-access-log'], {
    cwd: path.resolve('backend'), stdio: 'ignore', env: { ...process.env, TITILER_ASSET_ORIGIN: fixture.backendOrigin }
  }));
  await ready(`${origin}/__gis-lite-acceptance.html`);
  await ready('http://127.0.0.1:8082/healthz');
  browser = await chromium.launch({ headless: true, ...(process.env.GEOPORT_BROWSER_EXECUTABLE && { executablePath: process.env.GEOPORT_BROWSER_EXECUTABLE }) });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', error => errors.push(error.message));
  const requests = [];
  const tiles = [];
  page.on('request', request => requests.push(new URL(request.url()).pathname));
  page.on('response', response => { if (response.url().includes('/cog/tiles/') && response.ok()) tiles.push(response.url()); });
  page.on('response', response => { const pathname = new URL(response.url()).pathname; if (pathname.startsWith('/uploads/') && pathname.endsWith('.png')) imageResponses.push({ pathname, status: response.status() }); });
  async function mount() {
    await page.goto(`${origin}/__gis-lite-acceptance.html`);
    await page.evaluate(async fixture => {
      const login = await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: fixture.username, password: fixture.password }) });
      const result = await login.json();
      if (!result.success || !result.token) throw new Error('Isolated login failed');
      localStorage.setItem('authToken', result.token);
      const [{ createApp, h }, { createRouter, createMemoryHistory, RouterView }, { default: Lite }] = await Promise.all([
        import('/node_modules/.vite/deps/vue.js'), import('/node_modules/.vite/deps/vue-router.js'), import('/src/components/project/RustGISLite.vue'), import('/src/assets/styles/main.css')
      ]);
      const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => h(Lite, { project: { projectId: fixture.projectId, name: 'Native GIS acceptance' } }) } }] });
      const app = createApp({ render: () => h(RouterView) });
      app.provide('canEdit', true);
      app.use(router);
      await router.push('/');
      await router.isReady();
      app.mount('#gis-check');
    }, { username: fixture.username, password: fixture.password, projectId: fixture.projectId });
    await page.locator('.gis-lite').waitFor();
    assert.equal(await page.getByRole('button', { name: '返回原地圖', exact: true }).count(), 0, 'The legacy map return entry is hidden by default');
    await idle();
    assert.equal(await page.locator('.gis-error').count(), 0, 'Initial metadata load works');
  }
  async function idle() { await page.locator('.gis-progress').waitFor({ state: 'hidden', timeout: 120000 }); }
  async function readLayer(id) {
    return page.evaluate(async ({ projectId, id }) => {
      const response = await fetch(`/api/gis/${projectId}/layers/${id}`, { headers: { Authorization: `Bearer ${localStorage.getItem('authToken')}` } });
      const data = await response.json();
      if (!response.ok) throw new Error(`Layer read failed: ${response.status}`);
      return data.data;
    }, { projectId: fixture.projectId, id });
  }
  async function save(feature = false) {
    await page.getByRole('button', { name: feature ? '儲存圖徵' : '確認變更', exact: true }).click();
    await idle();
    assert.equal(await page.locator('.gis-error').count(), 0, 'Native save succeeded');
    assert.equal(await page.getByRole('button', { name: '儲存選定圖層', exact: true }).isDisabled(), true);
  }
  async function clickMap(x, y) {
    const box = await page.locator('.gis-map').boundingBox();
    await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
  }
  await mount();
  assert.equal(requests.some(url => /\/gis\/[^/]+\/layers\//.test(url)), false, 'Initial workspace fetches no full layer data');
  assert.equal(await page.getByRole('button', { name: '匯入圖資', exact: true }).count(), 0, 'No separate competing upload entry');
  await page.getByRole('button', { name: '新增圖層', exact: true }).click();
  await page.screenshot({ path: path.join(output, 'new-layer-menu.png') });
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('button', { name: '空白圖層', exact: true }).count(), 0, 'Escape closes the creation menu');
  await page.getByRole('button', { name: '新增圖層', exact: true }).click();
  await page.getByRole('button', { name: '空白圖層', exact: true }).click();
  await idle();
  assert.equal(await page.getByText('匯出圖層', { exact: true }).count(), 0, 'Empty newly created layers do not show export controls');
  await page.screenshot({ path: path.join(output, 'blank-layer.png') });
  const mapBeforePending = await page.locator('.gis-map').boundingBox();
  await page.locator('#gis-layer-name').fill(layerName);
  await page.locator('#gis-layer-name').blur();
  assert.equal((await page.locator('.gis-map').boundingBox()).height, mapBeforePending.height, 'Pending confirmation must not resize the map beneath an active drawing');
  await page.locator('#gis-layer-color').fill('#b95142');
  await page.locator('#gis-layer-color').blur();
  const draftLayerId = await page.locator('.gis-lite').evaluate(element => element.__vueParentComponent.proxy.selectedId);
  assert.equal((await readLayer(draftLayerId)).geojson.features.length, 0);
  await page.getByRole('button', { name: '繪製多邊形', exact: true }).click();
  await clickMap(.4, .4);
  await page.getByRole('button', { name: '確認變更', exact: true }).click();
  assert.equal((await readLayer(draftLayerId)).revision, 1, 'An incomplete polygon cannot be confirmed or persisted');
  assert.equal(await page.locator('.gis-lite').evaluate(element => element.__vueParentComponent.proxy.tool), 'Polygon');
  // Exact geographic collinearity avoids screen-pixel rounding producing a tiny valid triangle.
  await page.locator('.gis-lite').evaluate(element => {
    const sketch = element.__vueParentComponent.proxy.map.pm.Draw.Polygon._layer;
    const first = sketch.getLatLngs()[0];
    sketch.setLatLngs([first, { lat: first.lat, lng: first.lng + 1 }, { lat: first.lat, lng: first.lng + 2 }]);
  });
  await page.getByRole('button', { name: '確認變更', exact: true }).click();
  assert.equal((await readLayer(draftLayerId)).revision, 1, 'A three-point collinear polygon must not save other pending layer changes');
  assert.equal(await page.locator('.gis-lite').evaluate(element => element.__vueParentComponent.proxy.tool), 'Polygon');
  await page.screenshot({ path: path.join(output, 'confirm-incomplete-sketch.png') });
  const draftRoute = `**/api/gis/${fixture.projectId}/layers/${draftLayerId}`;
  await page.route(draftRoute, route => route.abort('internetdisconnected'));
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '取消變更', exact: true }).click();
  await idle();
  assert.equal(await page.locator('.gis-lite').evaluate(element => {
    const vm = element.__vueParentComponent.proxy;
    return vm.tool === 'Polygon' && vm.map.pm.globalDrawModeEnabled() && vm.map.pm.Draw.Polygon._layer.getLatLngs().length >= 3;
  }), true, 'An offline cancellation preserves the real native unfinished sketch');
  await page.unroute(draftRoute);
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '取消變更', exact: true }).click();
  await idle();
  assert.equal(await page.locator('#gis-layer-name').inputValue(), '新圖層', 'Cancel restores server name, color and geometry, not only the current drawing');
  assert.equal(await page.locator('.gis-pending-changes').count(), 0);
  await page.locator('#gis-layer-name').fill(layerName);
  await page.locator('#gis-layer-name').blur();
  await page.locator('#gis-layer-color').fill('#b95142');
  await page.locator('#gis-layer-color').blur();
  await page.getByRole('button', { name: '繪製點', exact: true }).click();
  await clickMap(.45, .45);
  assert.equal((await readLayer(draftLayerId)).geojson.features.length, 0, 'A mapped point remains local until confirmation');
  await page.screenshot({ path: path.join(output, 'confirm-new-feature.png') });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.equal(await page.getByRole('button', { name: '確認變更', exact: true }).evaluate(button => {
      const box = button.getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight;
    }), true, 'Pending actions fit the mobile map');
    await page.screenshot({ path: path.join(output, `confirm-mobile-${width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('#gis-label').fill('Retained survey point');
  await page.locator('#gis-label').blur();
  await page.getByRole('button', { name: '繪製折線', exact: true }).click();
  await clickMap(.30, .60); await clickMap(.43, .65); await clickMap(.55, .60);
  await page.getByRole('button', { name: '完成編輯', exact: true }).click();
  await page.getByRole('button', { name: '繪製多邊形', exact: true }).click();
  await clickMap(.6, .3); await clickMap(.8, .3); await clickMap(.7, .5);
  await page.getByRole('button', { name: '完成編輯', exact: true }).click();
  await page.getByRole('button', { name: '新增註記', exact: true }).click();
  await clickMap(.35, .3);
  await page.locator('#gis-label').fill('Persisted annotation');
  await page.locator('#gis-label').blur();
  await page.getByRole('button', { name: '復原', exact: true }).click();
  await page.getByRole('button', { name: '重做', exact: true }).click();
  await save(true);
  const drawings = await page.evaluate(async ({ pid, name }) => (await (await fetch(`/api/gis/${pid}`, { headers: { Authorization: `Bearer ${localStorage.getItem('authToken')}` } })).json()).data.layers.find(layer => layer.name === name), { pid: fixture.projectId, name: layerName });
  assert.ok(drawings?.id, 'New layer persisted in PostgreSQL');
  const saved = await readLayer(drawings.id);
  assert.equal(saved.color, '#b95142', 'Layer color persists with the saved revision');
  assert.deepEqual(saved.geojson.features.map(feature => feature.geometry.type).sort(), ['LineString', 'Point', 'Point', 'Polygon']);
  const point = saved.geojson.features.find(feature => feature.properties.__geoport_label === 'Retained survey point');
  assert.ok(point?.properties.ProfileId);
  await page.getByRole('button', { name: '繪製點', exact: true }).click();
  await clickMap(.5, .5);
  assert.equal(await page.locator('#gis-feature option').count(), 6);
  assert.equal((await readLayer(drawings.id)).geojson.features.length, 4);
  page.once('dialog', dialog => dialog.dismiss());
  await page.getByRole('button', { name: '取消變更', exact: true }).click();
  assert.equal(await page.locator('#gis-feature option').count(), 6, 'Declining cancel keeps the draft');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '取消變更', exact: true }).click();
  await idle();
  assert.equal(await page.locator('#gis-feature option').count(), 5, 'Cancel removes only unsaved additions');
  const line = saved.geojson.features.find(feature => feature.geometry.type === 'LineString');
  assert.equal(await page.locator('#gis-feature option').evaluateAll(options => options.slice(1).every(option => /^\d{3,} \| /.test(option.textContent))), true, 'All feature options use the same ordinal-plus-label format');
  await page.locator('#gis-feature').selectOption(line.properties.ProfileId);
  await page.locator('#gis-label').fill('Retained line label');
  await page.locator('#gis-label').blur();
  await save(true);
  assert.equal((await readLayer(drawings.id)).geojson.features.find(feature => feature.properties.ProfileId === line.properties.ProfileId).properties.__geoport_label, 'Retained line label');
  await page.locator('#gis-feature').selectOption(point.properties.ProfileId);
  await page.getByRole('button', { name: '附加照片（需先儲存圖徵）', exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector('[aria-label="附加照片（需先儲存圖徵）"]').disabled);
  await page.getByLabel('選擇照片', { exact: true }).setInputFiles(fixture.fixtures.photo);
  await page.getByRole('dialog', { name: '新增照片', exact: true }).waitFor();
  await page.getByLabel('照片敘述', { exact: true }).fill('道路側坡面裂縫，需持續觀察變化。');
  await page.screenshot({ path: path.join(output, 'photo-upload-description.png') });
  await page.getByRole('button', { name: '上傳照片', exact: true }).click();
  await page.getByRole('dialog', { name: '新增照片', exact: true }).waitFor({ state: 'hidden' });
  await idle();
  await page.locator('.photo-list img').first().waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('.photo-list img')].every(image => image.complete && image.naturalWidth > 0));
  await page.getByLabel('選擇照片', { exact: true }).setInputFiles(fixture.fixtures.photo);
  await page.getByRole('dialog', { name: '新增照片', exact: true }).waitFor();
  await page.getByLabel('照片敘述', { exact: true }).fill('崩塌區全景，記錄目前裸露坡面與周邊道路。');
  await page.getByRole('button', { name: '上傳照片', exact: true }).click();
  await page.getByRole('dialog', { name: '新增照片', exact: true }).waitFor({ state: 'hidden' });
  await page.locator('.photo-list .photo-thumbnail').first().click();
  await page.getByRole('dialog', { name: '照片預覽', exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('dialog img')?.naturalWidth > 0);
  assert.equal(await page.locator('dialog .description').innerText(), '崩塌區全景，記錄目前裸露坡面與周邊道路。');
  await page.getByRole('button', { name: '編輯照片敘述', exact: true }).click();
  await page.getByRole('dialog', { name: '編輯照片敘述', exact: true }).waitFor();
  await page.getByLabel('照片敘述', { exact: true }).fill(editedDescription);
  await page.getByRole('button', { name: '儲存照片敘述', exact: true }).click();
  await page.getByRole('dialog', { name: '編輯照片敘述', exact: true }).waitFor({ state: 'hidden' });
  await page.getByRole('dialog', { name: '照片預覽', exact: true }).waitFor();
  assert.equal(await page.locator('dialog .description').innerText(), editedDescription);
  await page.getByRole('button', { name: '下一張照片', exact: true }).click();
  assert.equal(await page.locator('dialog .description').innerText(), '道路側坡面裂縫，需持續觀察變化。');
  await page.keyboard.press('ArrowLeft');
  await page.locator('dialog img').waitFor({ state: 'visible' });
  await page.screenshot({ path: path.join(output, 'photo-preview.png') });
  await page.keyboard.press('Escape');
  await page.getByRole('dialog', { name: '照片預覽', exact: true }).waitFor({ state: 'hidden' });
  await mount();
  await page.getByRole('button', { name: layerName, exact: true }).click();
  await idle();
  await page.locator('#gis-feature').selectOption(point.properties.ProfileId);
  await page.locator('.photo-list img').first().waitFor();
  await page.waitForFunction(() => document.querySelector('.photo-list img')?.naturalWidth > 0);
  await page.waitForTimeout(400);
  await page.locator('.gis-point').first().hover();
  await page.locator('.gis-hover-preview img').waitFor();
  await page.waitForFunction(() => document.querySelector('.gis-hover-preview img')?.naturalWidth > 0);
  assert.equal(await page.getByRole('dialog', { name: '照片預覽', exact: true }).count(), 0, 'Hover does not open the large viewer');
  assert.equal(await page.locator('.gis-hover-preview p').innerText(), editedDescription);
  const describedHeight = (await page.locator('.gis-hover-preview').boundingBox()).height;
  const popupPixels = await sharp(await page.locator('.gis-hover-preview').screenshot({ path: path.join(output, 'map-photo-popup-detail.png') })).ensureAlpha().raw().toBuffer();
  let photoPixels = 0;
  for (let i = 0; i < popupPixels.length; i += 4) if (popupPixels[i] > 30 && popupPixels[i] < 100 && popupPixels[i + 1] > 130 && popupPixels[i + 1] < 190 && popupPixels[i + 2] > 120 && popupPixels[i + 2] < 180) photoPixels++;
  assert.ok(photoPixels > 1000, 'Map feature popup visibly contains the associated photo');
  await page.screenshot({ path: path.join(output, 'map-photo-popup.png') });
  await page.locator('.gis-point').first().click();
  await page.getByRole('dialog', { name: '照片預覽', exact: true }).waitFor();
  assert.equal(await page.locator('.gis-hover-preview').count(), 0, 'Click opens the large viewer directly, not a second small popup');
  assert.equal(await page.locator('dialog .description').innerText(), editedDescription);
  await page.locator('dialog img').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('dialog img')?.naturalWidth > 0);
  await page.getByRole('button', { name: '編輯照片敘述', exact: true }).click();
  await page.getByRole('dialog', { name: '編輯照片敘述', exact: true }).waitFor();
  await page.getByLabel('照片敘述', { exact: true }).fill('');
  await page.getByRole('button', { name: '儲存照片敘述', exact: true }).click();
  await page.getByRole('dialog', { name: '編輯照片敘述', exact: true }).waitFor({ state: 'hidden' });
  await page.getByRole('dialog', { name: '照片預覽', exact: true }).waitFor();
  assert.equal(await page.locator('dialog .description').count(), 0);
  await page.getByRole('button', { name: '關閉照片預覽', exact: true }).click();
  await page.getByRole('dialog', { name: '照片預覽', exact: true }).waitFor({ state: 'hidden' });
  await page.locator('.gis-point').first().hover();
  await page.locator('.gis-hover-preview img').waitFor();
  const compactHeight = (await page.locator('.gis-hover-preview').boundingBox()).height;
  assert.ok(compactHeight < describedHeight - 12, 'Hover preview shrinks when there is no description');
  assert.equal(await page.locator('.gis-hover-preview p').count(), 0);
  await page.locator('.gis-hover-preview').screenshot({ path: path.join(output, 'hover-without-description.png') });
  await page.locator('.gis-point').first().click();
  await page.getByRole('dialog', { name: '照片預覽', exact: true }).waitFor();
  await page.getByRole('button', { name: '編輯照片敘述', exact: true }).click();
  await page.getByRole('dialog', { name: '編輯照片敘述', exact: true }).waitFor();
  await page.getByLabel('照片敘述', { exact: true }).fill(editedDescription);
  await page.getByRole('button', { name: '儲存照片敘述', exact: true }).click();
  await page.getByRole('dialog', { name: '編輯照片敘述', exact: true }).waitFor({ state: 'hidden' });
  await page.getByRole('dialog', { name: '照片預覽', exact: true }).waitFor();
  await page.getByRole('button', { name: '關閉照片預覽', exact: true }).click();
  await page.setViewportSize({ width: 320, height: 844 });
  await page.locator('.photo-list .photo-thumbnail').first().click();
  await page.getByRole('dialog', { name: '照片預覽', exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('dialog img')?.naturalWidth > 0);
  assert.equal(await page.getByRole('dialog', { name: '照片預覽', exact: true }).evaluate(dialog => {
    const box = dialog.getBoundingClientRect();
    return box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
  }), true, 'Photo preview fits a mobile screen');
  await page.screenshot({ path: path.join(output, 'photo-preview-mobile.png') });
  await page.getByRole('button', { name: '關閉照片預覽', exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: '縮放至圖層', exact: true }).click();
  await page.getByRole('button', { name: '編輯選定圖徵', exact: true }).click();
  await page.locator('#gis-layer-color').fill('#c43f55');
  await page.locator('#gis-layer-color').blur();
  assert.equal(await page.locator('.gis-lite').evaluate(element => element.__vueParentComponent.proxy.tool), 'edit', 'Changing color does not exit geometry editing');
  const marker = page.locator('.gis-point').first();
  const box = await marker.boundingBox();
  await page.mouse.move(box.x + 8, box.y + 8); await page.mouse.down();
  await page.mouse.move(box.x + 35, box.y + 25, { steps: 10 }); await page.mouse.up();
  await page.getByRole('button', { name: '完成編輯', exact: true }).click();
  await save(true);
  const edited = await readLayer(drawings.id);
  assert.equal(edited.color, '#c43f55');
  const editedPoint = edited.geojson.features.find(feature => feature.properties.ProfileId === point.properties.ProfileId);
  assert.notDeepEqual(editedPoint.geometry.coordinates, point.geometry.coordinates, 'Saved geometry can be edited after re-login');
  const annotation = edited.geojson.features.find(feature => feature.properties.__geoport_annotation);
  await page.locator('#gis-feature').selectOption(annotation.properties.ProfileId);
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '刪除此圖徵', exact: true }).click();
  assert.equal((await readLayer(drawings.id)).geojson.features.length, 4, 'Single-feature deletion is only a draft before confirmation');
  await save();
  const removed = await readLayer(drawings.id);
  assert.equal(removed.geojson.features.length, 3);
  assert.equal(removed.geojson.features.some(feature => feature.properties.ProfileId === annotation.properties.ProfileId), false);
  assert.equal(removed.geojson.features.some(feature => feature.properties.ProfileId === point.properties.ProfileId), true);
  await page.getByRole('button', { name: '復原', exact: true }).click();
  await save();
  assert.equal((await readLayer(drawings.id)).geojson.features.length, 4, 'Confirmed single-feature removal remains undoable');
  await page.locator('#gis-feature').selectOption(point.properties.ProfileId);
  await page.locator('.photo-list img').first().waitFor();
  for (const format of ['geojson', 'kml', 'shp']) {
    await page.getByText('匯出圖層', { exact: true }).click();
    if (format === 'geojson') await page.screenshot({ path: path.join(output, 'export-menu.png') });
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: { geojson: 'GeoJSON', kml: 'KML', shp: 'SHP (ZIP)' }[format], exact: true }).click();
    const received = await download;
    const filename = path.join(output, received.suggestedFilename());
    await received.saveAs(filename);
    assert.ok((await fs.stat(filename)).size > 10);
    await idle();
  }
  for (const name of ['geojson', 'kml', 'shp', 'tiff']) {
    await page.getByRole('button', { name: '新增圖層', exact: true }).click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: '從檔案建立', exact: true }).click();
    await (await chooser).setFiles(fixture.fixtures[name]);
    await idle();
    assert.equal(await page.locator('.gis-error').count(), 0, `${name} native import succeeded`);
  }
  await page.waitForFunction(() => [...document.querySelectorAll('.cog-tile-layer img')].some(image => image.complete && image.naturalWidth > 1), null, { timeout: 30000 });
  assert.ok(tiles.length > 0, 'Orthophoto is rendered through actual TiTiler tiles');
  assert.equal(requests.some(url => /\/uploads\/.*\.tiff?$/i.test(url)), false, 'Browser never downloads the complete TIFF');
  const bitmap = await sharp(await page.locator('.gis-map').screenshot()).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let colored = 0;
  for (let i = 0; i < bitmap.data.length; i += 4) if (bitmap.data[i] < 140 && bitmap.data[i + 1] > 100 && bitmap.data[i + 1] < 210 && bitmap.data[i + 2] > 170) colored++;
  assert.ok(colored > 200, 'Synthetic orthophoto has visible colored pixels');
  await page.screenshot({ path: path.join(output, 'desktop.png') });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'Mobile layout stays within screen');
    await page.screenshot({ path: path.join(output, `mobile-${width}.png`) });
    await page.getByRole('button', { name: '新增圖層', exact: true }).click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'Creation menu stays within mobile screen');
    await page.screenshot({ path: path.join(output, `new-layer-mobile-${width}.png`) });
    await page.keyboard.press('Escape');
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, output, geometries: 4, nativeFormats: 4, photoReloaded: true, editedAfterRelogin: true, tileCount: tiles.length, coloredPixels: colored }));
} catch (error) {
  if (page) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
  console.error(JSON.stringify({ failure: error.message, errors, imageResponses, state: page ? await page.locator('.gis-lite').evaluate(element => {
    const vm = element.__vueParentComponent?.proxy;
    return vm ? { canWork: vm.canWork, tool: vm.tool, hoverEpoch: vm.hoverEpoch, hover: vm.hoverPhoto, draft: Boolean(vm.photoDraft), preview: Boolean(vm.previewPhoto), photoBusy: vm.photoBusy, photoCount: vm.photos.length } : null;
  }).catch(() => null) : null, images: page ? await page.locator('.photo-list img').evaluateAll(images => images.map(image => ({ path: new URL(image.src).pathname, complete: image.complete, width: image.naturalWidth }))) : [] }));
  throw error;
} finally {
  await browser?.close();
  for (const child of children) await stop(child);
  await fs.rm(harness, { force: true });
}
