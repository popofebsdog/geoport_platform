import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const repo = path.resolve('.');
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.GEOPORT_PLAYWRIGHT_PATH || 'playwright');
const output = path.join(repo, '.Codex/artifacts/gis-assistant');
await fs.mkdir(output, { recursive: true });
const modelRequests = [];
const mock = http.createServer(async (req, res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
  modelRequests.push({ path: req.url, body });
  let result;
  if (req.url === '/api/tags') result = { models: [{ name: 'fixture-local', size: 1000 }] };
  else if (req.url === '/api/show') result = { capabilities: ['completion', 'tools'] };
  else {
    const context = JSON.parse(body.messages[0].content.split('目前專案資料：')[1]);
    const id = context.selectedLayerId || context.layers[0].id;
    if (body.messages.some(message => message.content?.includes('取消測試'))) await new Promise(resolve => setTimeout(resolve, 2000));
    const last = body.messages.at(-1);
    const fn = last.role !== 'tool' ? { name: 'inspect_layer', arguments: { layerId: id } }
      : last.tool_name === 'inspect_layer' ? { name: 'column_statistics', arguments: { layerId: id, field: 'value' } } : null;
    result = { done: true, message: { role: 'assistant', content: fn ? '' : `圖層平均值為 ${JSON.parse(last.content).mean}。<img src=x onerror=alert(1)>`,
      ...(fn ? { tool_calls: [{ function: fn }] } : {}) } };
  }
  if (!res.destroyed) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(result)); }
});
mock.listen(0, '127.0.0.1'); await once(mock, 'listening');
let fixtureProcess, fixture, vite, browser;
const checks = [];
const pass = name => { checks.push(name); console.log(`PASS ${name}`); };
try {
  fixtureProcess = spawn(process.execPath, ['scripts/test-rustgis-lite-server.mjs', '--serve'], {
    cwd: repo, env: { ...process.env, GIS_AI_ENABLED: 'true', GIS_AI_OLLAMA_PORT: String(mock.address().port) }, stdio: ['ignore', 'pipe', 'pipe']
  });
  fixtureProcess.stderr.on('data', data => process.stderr.write(data));
  const handoff = await new Promise((resolve, reject) => {
    let text = ''; const timer = setTimeout(() => reject(new Error('Fixture startup timeout')), 120000);
    fixtureProcess.once('exit', code => { clearTimeout(timer); reject(new Error(`Fixture exit ${code}`)); });
    fixtureProcess.stdout.on('data', chunk => { text += chunk; const line = text.split('\n').find(line => line.startsWith('{"fixtureFile"')); if (line) { clearTimeout(timer); resolve(JSON.parse(line)); } });
  });
  fixture = JSON.parse(await fs.readFile(handoff.fixtureFile, 'utf8'));
  assert.equal(fixture.testOnly, true);
  const login = async account => {
    const response = await fetch(`${fixture.backendOrigin}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(account) });
    assert.equal(response.status, 200); return (await response.json()).token;
  };
  const admin = await login({ username: fixture.username, password: fixture.password }), viewer = await login(fixture.viewer);
  const api = async (suffix, token = admin, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(fixture.backendOrigin + '/api' + suffix, { method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.ok(response.ok, `${method} ${suffix}: ${response.status}`); return (await response.json()).data;
  };
  const layer = await api(`/gis/${fixture.projectId}/layers`, admin, { name: 'AI 唯讀測站', geojson: { type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { value: 1, ProfileId: 'station', password: 'do-not-send-this-secret' }, geometry: { type: 'Point', coordinates: [121, 24] } }
  ] } });
  const other = await api('/projects', admin, { name: '另一個測試專案', description: 'Disposable AI navigation fixture', startDate: '2026-01-01', endDate: '2026-01-02', status: 'active' });
  const share = await api(`/project-publications/disaster/${fixture.projectId}/shares`, admin, {});
  const saved = await api(`/project-publications/disaster/${fixture.projectId}`);
  const hashes = async () => {
    const records = [];
    async function walk(dir) {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const filename = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(filename);
        else if (entry.isFile()) records.push([filename, createHash('sha256').update(await fs.readFile(filename)).digest('hex')]);
      }
    }
    await walk(fixture.uploadsRoot); await walk(fixture.dataRoot); return records.sort();
  };
  const beforeFiles = await hashes();
  const { createServer } = await import('../frontend/node_modules/vite/dist/node/index.js');
  const { default: vue } = await import('../frontend/node_modules/@vitejs/plugin-vue/dist/index.mjs');
  process.chdir(path.join(repo, 'frontend'));
  process.env.VITE_API_URL = '/api'; process.env.VITE_STATIC_URL = ''; process.env.VITE_GIS_AI_ENABLED = 'true';
  vite = await createServer({ configFile: false, root: path.join(repo, 'frontend'), logLevel: 'silent', cacheDir: path.join(fixture.fixtureRoot, 'vite-cache'),
    optimizeDeps: { include: ['vue', 'vue-router'] }, resolve: { alias: { '@': path.join(repo, 'frontend/src') } },
    plugins: [vue(), { name: 'assistant-harness', resolveId(id) { if (id === '/__ai-runtime.js') return id; },
      load(id) { if (id === '/__ai-runtime.js') return "export {createApp,h,reactive} from 'vue';export {createRouter,createMemoryHistory,RouterView} from 'vue-router';"; },
      configureServer(server) { server.middlewares.use('/__ai.html', (_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><body style="margin:0"><div id="check" style="height:100dvh;display:flex"></div></body></html>'); }); } }],
    server: { host: '127.0.0.1', port: 5179, strictPort: true, proxy: { '/api': { target: fixture.backendOrigin, changeOrigin: true, configure(proxy) { proxy.on('proxyReq', req => req.removeHeader('origin')); } } } }
  }); await vite.listen();
  const origin = 'http://127.0.0.1:5179';
  browser = await chromium.launch({ headless: true, ...(process.env.GEOPORT_BROWSER_EXECUTABLE ? { executablePath: process.env.GEOPORT_BROWSER_EXECUTABLE } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [], aiRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => { if (req.url().includes('/gis-assistant/')) aiRequests.push(req); });
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  await page.goto(`${origin}/__ai.html`);
  await page.evaluate(async ({ token, projectId }) => {
    localStorage.setItem('authToken', token);
    const [{ createApp, h, reactive, createRouter, createMemoryHistory, RouterView }, { default: Lite }] = await Promise.all([
      import('/__ai-runtime.js'), import('/src/components/project/RustGISLite.vue'), import('/src/assets/styles/main.css')
    ]);
    const state = reactive({ project: { projectId, name: 'AI 助理唯讀測試' }, dark: false }); window.aiState = state;
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => h(Lite, { project: state.project, isDarkMode: state.dark }) } }] });
    const app = createApp({ render: () => h(RouterView) }); app.provide('canEdit', false); app.use(router);
    await router.push('/'); await router.isReady(); app.mount('#check');
  }, { token: viewer, projectId: fixture.projectId });
  await page.locator('.gis-map').waitFor();
  const launch = page.getByRole('button', { name: 'AI 助理', exact: true }); await launch.waitFor();
  await page.waitForFunction(() => !document.querySelector('.assistant-tab').disabled);
  await page.getByRole('button', { name: 'AI 唯讀測站', exact: true }).click();
  await page.waitForFunction(id => document.querySelector('.gis-lite').__vueParentComponent.proxy.selectedId === id, layer.id);
  await page.locator('.gis-progress').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !document.querySelector('.gis-lite').__vueParentComponent.proxy.layers.some(layer => layer.loading));
  await page.waitForTimeout(300);
  assert.equal(aiRequests.length, 0, 'No AI calls before user opens');
  const bounds = await page.locator('.gis-map').boundingBox();
  await launch.click();
  const dialog = page.getByRole('dialog', { name: 'AI 助理', exact: true }); await dialog.waitFor();
  await page.waitForFunction(() => document.querySelector('.connection-dot.connected'));
  assert.deepEqual(await page.locator('.gis-map').boundingBox(), bounds, 'Opening assistant never resizes the map');
  assert.equal(await dialog.evaluate(el => el.matches(':modal')), false);
  await page.getByRole('textbox', { name: '詢問目前專案' }).fill('請查平均值');
  await dialog.getByRole('button', { name: '傳送' }).click();
  await page.locator('.message.assistant').waitFor({ timeout: 30000 }).catch(async error => {
    await page.screenshot({ path: path.join(output, 'chat-failure.png') });
    console.error(await dialog.textContent()); throw error;
  });
  assert.match(await page.locator('.message.assistant p').textContent(), /平均值為 1/);
  assert.equal(await page.locator('.message img').count(), 0, 'Model HTML stays literal text');
  assert.equal((await dialog.textContent()).includes('資料來源'), true);
  assert.equal(modelRequests.some(req => JSON.stringify(req.body).includes('do-not-send-this-secret')), false);
  await page.screenshot({ path: path.join(output, 'desktop-light.png') });
  pass('viewer private chat, native schema/statistics, source trace, escaped text, fixed map layout');
  await page.getByRole('textbox', { name: '詢問目前專案' }).fill('取消測試');
  await dialog.getByRole('button', { name: '傳送' }).click();
  await dialog.getByRole('button', { name: '停止', exact: true }).waitFor();
  await dialog.getByRole('button', { name: '收起 AI 助理' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await launch.evaluate(el => document.activeElement === el), true);
  await page.waitForTimeout(2300); await launch.click();
  assert.equal(await page.locator('.message.assistant').count(), 1, 'Canceled reply never reappears');
  for (const dark of [false, true]) {
    await page.evaluate(dark => { window.aiState.dark = dark; }, dark);
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await dialog.evaluate(el => { const b = el.getBoundingClientRect(); return b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight; }), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await page.screenshot({ path: path.join(output, `${dark ? 'dark' : 'light'}-${width}.png`) });
    }
  }
  pass('cancel/late answer protection, focus restoration, dark/light desktop and 390/320 mobile');
  await dialog.getByRole('button', { name: '清除對話' }).click();
  assert.equal(await page.locator('.message').count(), 0);
  await page.getByRole('textbox', { name: '詢問目前專案' }).fill('取消測試並切換專案');
  await dialog.getByRole('button', { name: '傳送' }).click();
  await dialog.getByRole('button', { name: '停止', exact: true }).waitFor();
  await page.evaluate(projectId => { window.aiState.project = { projectId, name: '另一個測試專案' }; }, other.projectId);
  await page.waitForFunction(id => document.querySelector('.gis-lite').__vueParentComponent.proxy.activeProjectId === id, other.projectId);
  await page.waitForTimeout(2300);
  if (!await dialog.isVisible()) await launch.click();
  await dialog.waitFor();
  assert.equal(await dialog.locator('.heading span').textContent(), '另一個測試專案');
  assert.equal(await page.locator('.message').count(), 0, 'Project change clears previous questions and late answers');
  pass('pending project switch aborts old chat and isolates new project context');
  const guest = await browser.newPage(); await guest.goto(`${origin}/shared-project#${share.token}`);
  await guest.locator('.shared-gis-map').waitFor();
  assert.equal(await guest.getByRole('button', { name: 'AI 助理', exact: true }).count(), 0);
  const denied = await guest.request.post(`${origin}/api/gis-assistant/${fixture.projectId}/chat`, { headers: { 'X-Share-Token': share.token }, data: { messages: [{ role: 'user', content: '查詢' }] } });
  assert.equal(denied.status(), 403);
  const anonymous = await guest.request.get(`${origin}/api/gis-assistant/${fixture.projectId}`); assert.equal(anonymous.status(), 401);
  const after = await api(`/project-publications/disaster/${fixture.projectId}`);
  assert.equal(JSON.stringify({ layers: after.gisLayers, media: after.media }), JSON.stringify({ layers: saved.gisLayers, media: saved.media }));
  assert.deepEqual(await hashes(), beforeFiles);
  assert.deepEqual(errors, []);
  assert.ok(aiRequests.every(req => req.headers().authorization?.startsWith('Bearer ')));
  pass('public UI/API closed, account-only calls, saved project and all source-file hashes unchanged');
  await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ success: true, checks, modelChatCalls: modelRequests.filter(req => req.path === '/api/chat').length }, null, 2));
} finally {
  await browser?.close(); await vite?.close();
  await new Promise(resolve => { mock.close(resolve); mock.closeAllConnections(); });
  if (fixtureProcess && fixtureProcess.exitCode === null) { const ended = once(fixtureProcess, 'exit'); fixtureProcess.kill('SIGTERM'); await ended; }
}
