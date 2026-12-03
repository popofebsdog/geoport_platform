import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Run directly: this script owns every service and never accepts a real fixture/account.
const repo = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(repo, '.Codex/artifacts/warning-management');
const requireBackend = createRequire(path.join(repo, 'backend/package.json'));
const requireFrontend = createRequire(path.join(repo, 'frontend/package.json'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const checks = [];
let phase = 'preflight';
function pass(name) { checks.push(name); process.stdout.write(`PASS ${name}\n`); }
async function until(check, message, timeout = 45000) {
  const end = Date.now() + timeout;
  do { const value = await check(); if (value) return value; await delay(200); } while (Date.now() < end);
  throw new Error(message);
}
async function unused(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  await new Promise(resolve => server.close(resolve));
}
async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  // The fixture has its own 10s worker/25s PostgreSQL cleanup deadline.
  const kill = setTimeout(() => child.kill('SIGKILL'), 45000);
  try { await exited; } finally { clearTimeout(kill); }
}
function snapshot(child) {
  return new Promise((resolve, reject) => {
    const requestId = randomUUID();
    const listener = message => {
      if (message.requestId !== requestId) return;
      clearTimeout(timer); child.off('message', listener);
      if (message.error) reject(new Error('Private database snapshot unavailable')); else resolve({ legacy: message.snapshot, monitoring: message.monitoring });
    };
    const timer = setTimeout(() => { child.off('message', listener); reject(new Error('Database snapshot timed out')); }, 10000);
    child.on('message', listener); child.send({ action: 'warning-snapshot', requestId });
  });
}
function upstreamFixture() {
  const state = { mode: 'high', requests: 0, unexpected: 0, frozenEpoch: null };
  const event = new Date(Math.floor((Date.now() - 86400000) / 1000) * 1000);
  const micro = new Date(Date.now() - 120000);
  const compactDate = date => [date.getFullYear(), ...[date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()].map(n => String(n).padStart(2, '0'))].join('');
  const directory = `${compactDate(event)}.00`;
  const samples = Array.from({ length: 24000 }, (_, i) => {
    const values = [Math.sin(i / 17) * 35, Math.cos(i / 31) * 12, Math.sin(i / 7) * 5].map(n => n.toFixed(6));
    return { line: `${(i / 200).toFixed(3)} ${values.join(' ')}`, time: i / 200, absAcceleration: Math.max(...values.map(n => Math.abs(Number(n)))) };
  });
  const headerTime = event.toISOString().replace(/-/g, '/').replace('T', '-').replace('Z', '');
  const waveform = `# StationCode: PRIVATE\n# StartTime: ${headerTime}\n# SampleRate(Hz): 200\n# RecordLength(sec): 120\n#DataSequence:\n${samples.map(row => row.line).join('\n')}\n`;
  assert.ok(Buffer.byteLength(waveform) < 1048576, 'Native CWA input fits the upstream HTTP bound');
  Object.assign(state, { eventTime: event.toISOString(), expectedWave: samples.map(({ time, absAcceleration }) => ({ time, absAcceleration })) });
  const server = http.createServer((req, res) => {
    // Fixed legacy adapter paths only, never a GeoPort API replacement.
    const pathname = req.url;
    res.setHeader('Content-Type', 'text/plain');
    if (pathname === '/GeoSlop/a_flag.json') {
      state.requests++; res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify([{ StationCode: 'PRIVATE', Measurements: [{ Value: 0, TimeStamp: micro.toISOString() }] }])); return;
    }
    if (/^\/GeoSlop\/catalog\/\d{8}\.csv$/.test(pathname)) {
      state.requests++;
      const rows = [0, 1, 2].map(i => `${i + 1},${new Date(micro.getTime() - i * 60000).toISOString()},+ 81,${['TYPE I', 'TYPE III', 'TYPE II'][i]}`);
      res.end('No,DateTime(UTC+0),Time(sec),Type\n' + rows.join('\n') + '\n'); return;
    }
    if (pathname === '/pgapgv/') { state.requests++; res.end(`<a href="${directory}/">${directory}/</a>`); return; }
    if (/^\/pgapgv\/\d{14}\.\d{2}\/(DH3A\.cwa\.txt|tmp\.legend)$/.test(pathname)) {
      state.requests++;
      if (!pathname.startsWith(`/pgapgv/${directory}/`)) { res.writeHead(404); res.end(); return; }
      res.end(pathname.endsWith('tmp.legend') ? 'L 12p,Helvetica CB PGA 35.0 gal\nL 12p,Helvetica CB PGV 0.6 cm/s\n' : waveform); return;
    }
    if (!/^\/rain\/\d{4}-\d{2}-\d{2}\.txt$/.test(req.url)) {
      state.unexpected++; res.writeHead(404); res.end(); return;
    }
    state.requests++;
    res.setHeader('Content-Type', 'text/plain');
    if (state.mode === 'error') { res.writeHead(503); res.end('Fixture upstream unavailable'); return; }
    const header = 'time[hr] volt[mV] RSSI[dBm] rain[mm] crain[mm] JulianDay datetime epoch flag\n';
    if (state.mode === 'empty') { res.end(header); return; }
    const end = state.mode === 'stale' ? state.frozenEpoch : Math.floor(Date.now() / 1000) - 1;
    const rain = state.mode === 'normal' ? 1 : 60;
    const rows = [end - 3600, end].map((epoch, index) =>
      `${index} 10000 -63 ${index ? rain : 0} ${10 + index * rain} 321 ${new Date(epoch * 1000).toISOString()} ${epoch} 1`);
    res.end(header + rows.join('\n') + '\n');
  });
  return { state, server };
}

async function main() {
  assert.equal(process.argv.length, 2, 'This test creates its own disposable environment; no arguments allowed');
  process.umask(0o077);
  await fs.mkdir(output, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(output, 'result.json'), JSON.stringify({ passed: null, phase: 'running' }), { mode: 0o600 });
  assert.ok(await fs.stat(path.join(repo, 'backend/database/warning-management-schema.js')).catch(() => null), 'Warning schema implementation is not ready');
  await unused(5181); await unused(8082);
  const { chromium } = createRequire(import.meta.url)(process.env.GEOPORT_PLAYWRIGHT_PATH ||
    '/Users/lanyanlin/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
  const sharp = requireBackend('sharp');
  const { state: feed, server: upstream } = upstreamFixture();
  let fixtureProcess, titiler, vite, browser, fixture, page;
  const errors = [], assetFailures = [], rasterPixels = {}, historicalCharts = {};
  // Do not inherit application .env values into the private database fixture.
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'RUSTGIS_CLI_PATH'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
  let cleanupPromise;
  const cleanup = () => cleanupPromise ||= (async () => {
    const results = await Promise.allSettled([browser?.close(), vite?.close(), stop(titiler), stop(fixtureProcess)]);
    upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
    if (fixture) assert.equal(await fs.stat(fixture.fixtureRoot).then(() => true).catch(() => false), false, 'Disposable fixture was removed');
    assert.equal(results.some(result => result.status === 'rejected'), false, 'Temporary service cleanup failed');
  })();
  const interrupt = () => { cleanup().finally(() => process.exit(130)); };
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  try {
    phase = 'isolated fixture startup';
    upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
    const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
    fixtureProcess = spawn(process.execPath, [path.join(repo, 'scripts/test-rustgis-lite-server.mjs'), '--serve'], {
      cwd: repo, env: { ...env, WARNING_MANAGEMENT_TEST_SCHEMA: '1', WARNING_API_ALLOWED_ORIGINS: upstreamOrigin,
        WARNING_API_ALLOWED_NETWORKS: '127.0.0.1/32' }, stdio: ['ignore', 'pipe', 'ignore', 'ipc']
    });
    fixture = await new Promise((resolve, reject) => {
      let handoff = '';
      const timer = setTimeout(() => reject(new Error('Disposable schema/backend startup timed out')), 150000);
      fixtureProcess.once('error', () => { clearTimeout(timer); reject(new Error('Disposable fixture could not start')); });
      fixtureProcess.once('exit', () => { clearTimeout(timer); reject(new Error('Disposable schema/backend fixture exited before ready')); });
      fixtureProcess.stdout.on('data', async chunk => {
        handoff += chunk;
        if (!handoff.includes('\n')) return;
        clearTimeout(timer);
        try {
          const info = JSON.parse(handoff.trim());
          assert.match(info.fixtureFile, /^\/tmp\/geoport-gis-accept-[^/]+\/fixture\.json$/);
          resolve(JSON.parse(await fs.readFile(info.fixtureFile, 'utf8')));
        } catch { reject(new Error('Invalid private fixture handoff')); }
      });
    });
    assert.equal(fixture.testOnly, true); assert.ok(fixture.editor && fixture.viewer);
    assert.equal(new URL(fixture.backendOrigin).hostname, '127.0.0.1');
    const fixtureRoot = await fs.realpath(fixture.fixtureRoot);
    assert.match(fixtureRoot, /^\/(?:private\/)?tmp\/geoport-gis-accept-[^/]+$/);
    titiler = spawn(process.env.TITILER_PYTHON || 'python3.11', ['-m', 'uvicorn', 'titiler_server:app', '--host', '127.0.0.1', '--port', '8082', '--no-access-log'], {
      cwd: path.join(repo, 'backend'), stdio: 'ignore', env: { ...env, TITILER_ASSET_ORIGIN: fixture.backendOrigin }
    });
    let tileFailed = false;
    titiler.on('error', () => { tileFailed = true; });
    await until(() => {
      if (tileFailed || titiler.exitCode !== null) throw new Error('Private TiTiler could not start');
      return fetch('http://127.0.0.1:8082/healthz').then(r => r.ok).catch(() => false);
    }, 'Private TiTiler did not start');
    const { createServer } = await import(pathToFileURL(requireFrontend.resolve('vite')));
    const { default: vue } = await import(pathToFileURL(requireFrontend.resolve('@vitejs/plugin-vue')));
    const origin = 'http://127.0.0.1:5181';
    // Tailwind resolves its existing config/content relative to the frontend working directory.
    process.chdir(path.join(repo, 'frontend'));
    vite = await createServer({ configFile: false, envFile: false, root: path.join(repo, 'frontend'),
      cacheDir: path.join(fixtureRoot, 'vite-cache'), logLevel: 'silent',
      define: { 'import.meta.env.VITE_API_URL': JSON.stringify('/api'), 'import.meta.env.VITE_WARNING_MANAGEMENT_ENABLED': JSON.stringify('true') },
      resolve: { alias: { '@': path.join(repo, 'frontend/src') } },
      plugins: [vue(), { name: 'private-warning-harness',
        resolveId(id) { if (['/__warning-components.mjs', '/__warning-page.mjs', '/__warning-map.mjs'].includes(id)) return '\0' + id; },
        load(id) {
          if (id === '\0/__warning-components.mjs') return `export * from 'vue'; export {default as Panel} from '/src/components/warning/RegionManagePanel.vue'; import '/src/assets/styles/main.css';`;
          if (id === '\0/__warning-page.mjs') return `export * from 'vue'; export {default as EarlyWarning} from '/src/views/EarlyWarning.vue'; import '/src/assets/styles/main.css';`;
          if (id === '\0/__warning-map.mjs') return `export {default as L} from 'leaflet'; export {WarningLayerDisplay} from '/src/services/warningLayerDisplay.js'; import 'leaflet/dist/leaflet.css';`;
        },
        configureServer(server) {
        server.middlewares.use('/__warning-acceptance', (_req, res) => {
          res.setHeader('Content-Type', 'text/html');
          res.end('<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0"><div id="acceptance"></div><script type="module" src="/@vite/client"></script></body></html>');
        });
      } }], server: { host: '127.0.0.1', port: 5181, strictPort: true,
        proxy: { '/api': { target: fixture.backendOrigin, changeOrigin: true,
          configure(proxy) { proxy.on('proxyReq', req => req.removeHeader('origin')); } } } }
    });
    await vite.listen();
    await vite.transformRequest('/src/assets/styles/main.css');
    await vite.transformRequest('/src/components/warning/RegionManagePanel.vue');
    browser = await chromium.launch({ headless: true, executablePath: process.env.GEOPORT_BROWSER_EXECUTABLE || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
    const contexts = {};
    for (const [role, credentials] of Object.entries({ admin: { username: fixture.username, password: fixture.password }, editor: fixture.editor, viewer: fixture.viewer })) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
      const login = await context.request.post(`${origin}/api/auth/login`, { data: credentials });
      assert.equal(login.status(), 200, `${role} actual login`);
      const account = await login.json(); assert.ok(account.token && account.user);
      contexts[role] = { context, account };
    }
    async function api(role, pathname, { method = 'GET', body, form } = {}, expected = 200) {
      const actor = contexts[role];
      const response = await actor.context.request.fetch(origin + pathname, { method,
        headers: { authorization: `Bearer ${actor.account.token}` }, ...(form ? { multipart: form } : body !== undefined ? { data: body } : {}) });
      assert.equal(response.status(), expected, `${method} ${pathname.replace(/[a-f0-9-]{36}/g, ':id')}: expected ${expected}, got ${response.status()}`);
      if (expected >= 400) return;
      const result = await response.json(); assert.equal(result.success, true); return result.data;
    }
    const createRegion = async label => {
      const code = `wm-${randomUUID()}`;
      const result = await api('admin', '/api/warning-regions/create-project', { method: 'POST', body: {
        regionName: label, regionCode: code, latitude: 25, longitude: 121.5, apiConfig: {} } });
      return { id: result.region.region_id, code, name: label };
    };
    const region = await createRegion('隔離警戒驗收地區');
    const other = await createRegion('隔離區域乙');
    const archive = await createRegion('歷史圖表回歸地區');
    const root = `/api/warning-management/regions/${region.id}`;
    const otherRoot = `/api/warning-management/regions/${other.id}`;
    const fileForm = async (filename, fields = {}, field = 'files[]') => ({ ...fields,
      [field]: { name: path.basename(filename), mimeType: 'application/octet-stream', buffer: await fs.readFile(filename) } });
    phase = 'legacy preservation baseline';
    await api('admin', `/api/warning-regions/${region.code}/data`, { method: 'POST', body: {
      dataType: 'legacy-acceptance', dataContent: { manual: true, value: 123 }, dataTimestamp: '2020-01-01T00:00:00Z' } });
    await api('admin', `/api/warning-regions/${region.code}/alert-lights`, { method: 'POST', body: { longitude: 121.5, latitude: 25, roadSection: 'Fixture', mileage: '1K' } });
    const legacy = await api('admin', `/api/warning-regions/${region.code}/layers`, { method: 'POST',
      form: await fileForm(fixture.fixtures.geojson, { region_id: region.id, layer_type: 'road', layer_name: '舊道路保留' }, 'file') }, 201);
    const before = sha(JSON.stringify((await snapshot(fixtureProcess)).legacy));
    const legacyPath = path.resolve(fixtureRoot, legacy.storage_path);
    assert.ok(legacyPath.startsWith(fixtureRoot + path.sep));
    const legacyHash = sha(await fs.readFile(legacyPath));
    pass('private PostgreSQL, real role sessions and seeded legacy baseline');

    phase = 'settings permissions and versions';
    assert.equal((await contexts.viewer.context.request.get(origin + root + '/settings')).status(), 401);
    let settings = await api('viewer', root + '/settings');
    assert.equal(settings.published, null); assert.equal(settings.publishedVersion, 0);
    const config = structuredClone(settings.draft);
    Object.assign(config.rules.rainfall, { enabled: true, metric: 'accumulated', windowHours: 1, yellow: 20, red: 40 });
    Object.assign(config.sources.rainfall, { enabled: true, endpoint: upstreamOrigin, pollSeconds: 30, staleSeconds: 30,
      stationCode: 'PRIVATE', stationName: '驗收測站', latitude: 25, longitude: 121.5 });
    await api('viewer', root + '/settings', { method: 'PUT', body: { revision: settings.revision, config } }, 403);
    settings = await api('editor', root + '/settings', { method: 'PUT', body: { revision: settings.revision, config, reason: 'Acceptance draft' } });
    assert.equal(settings.published, null); assert.equal(feed.requests, 0, 'Saving a draft never probes upstream');
    for (const action of ['publish', 'rollback']) await api('editor', root + '/' + action, { method: 'POST', body: {
      revision: settings.revision, version: 1, reason: 'Denied' } }, 403);
    await api('admin', root + '/settings', { method: 'PUT', body: { revision: 0, config } }, 409);
    assert.equal((await api('viewer', otherRoot + '/settings')).revision, 0);
    const ssrf = { ...config.sources.rainfall, endpoint: 'http://169.254.169.254' };
    await api('editor', root + '/sources/rainfall/test', { method: 'POST', body: { source: ssrf } }, 400);
    assert.equal(feed.requests, 0, 'Rejected SSRF never reaches approved upstream');
    const probe = await api('editor', root + '/sources/rainfall/test', { method: 'POST', body: { source: config.sources.rainfall } });
    assert.equal(probe.dataStatus, 'ok');
    assert.equal((await api('viewer', root + '/monitoring')).sources.rainfall.evaluation.level, 'unknown');
    const sourceOnly = structuredClone(config);
    Object.assign(sourceOnly.rules.rainfall, { enabled: false, yellow: null, red: null });
    settings = await api('editor', root + '/settings', { method: 'PUT', body: { revision: settings.revision, config: sourceOnly, reason: 'Source before approved rules' } });
    settings = await api('admin', root + '/publish', { method: 'POST', body: { revision: settings.revision, reason: 'Fixture publication 1' } });
    assert.equal(settings.publishedVersion, 1);
    const version1 = await api('viewer', root + '/versions/1');
    phase = 'source-only background collection';
    assert.equal(browser.contexts().flatMap(c => c.pages()).length, 0);
    const sourceHealth = await until(async () => {
      const value = await api('viewer', root + '/monitoring');
      return value.settingsVersion === 1 && value.sources.rainfall.dataStatus === 'ok' && value.sources.rainfall.lastSuccessAt && value;
    }, 'Published source with disabled rules did not acquire healthy observations');
    assert.equal(sourceHealth.sources.rainfall.evaluation.level, 'unknown');
    assert.equal(sourceHealth.sources.rainfall.evaluation.dataStatus, 'disabled');
    const sourceOnlyRuns = (await snapshot(fixtureProcess)).monitoring.runs;
    assert.ok(sourceOnlyRuns.some(run => run.regionId === region.id && run.settingsVersion === 1 && run.status === 'ok' && run.evaluation.level === 'unknown'));
    const beforeRulesTrial = await api('editor', root + '/trial', { method: 'POST', body: { revision: settings.revision, config } });
    assert.ok(beforeRulesTrial.results.some(row => row.evaluation.level === 'high'), 'New rules use observations collected before rule approval');
    assert.equal((await api('viewer', root + '/settings')).published.rules.rainfall.enabled, false, 'Trial never approves rules');
    pass('published sources collect healthy history with disabled rules; later threshold trial reuses that history');
    phase = 'settings permissions and versions';
    settings = await api('editor', root + '/settings', { method: 'PUT', body: { revision: settings.revision, config, reason: 'Approve explicit fixture thresholds' } });
    settings = await api('admin', root + '/publish', { method: 'POST', body: { revision: settings.revision, reason: 'Fixture threshold publication 2' } });
    assert.equal(settings.publishedVersion, 2);
    const alternate = structuredClone(config); alternate.rules.rainfall.red = 100;
    alternate.sources.rainfall.stationCode = 'ALTERNATE'; alternate.sources.rainfall.stationName = '替代測站草稿';
    settings = await api('editor', root + '/settings', { method: 'PUT', body: { revision: settings.revision, config: alternate, reason: 'Draft alternative' } });
    assert.deepEqual(settings.published, config);
    settings = await api('admin', root + '/publish', { method: 'POST', body: { revision: settings.revision, reason: 'Fixture publication 3' } });
    settings = await api('admin', root + '/rollback', { method: 'POST', body: { revision: settings.revision, version: 2, reason: 'Restore rule and source v2' } });
    assert.equal(settings.publishedVersion, 4); assert.deepEqual(settings.published, config);
    assert.deepEqual(await api('viewer', root + '/versions/1'), version1);
    assert.deepEqual((await api('viewer', root + '/versions')).versions.map(v => v.version), [4, 3, 2, 1]);
    pass('401/403, draft isolation, stale 409, region isolation, SSRF denial and append-only rule/source rollback');

    phase = 'background monitoring without any page';
    assert.equal(browser.contexts().flatMap(c => c.pages()).length, 0);
    let monitoring = await until(async () => {
      const value = await api('viewer', root + '/monitoring');
      return value.settingsVersion === 4 && value.sources.rainfall.dataStatus === 'ok' && value.sources.rainfall.evaluation.level === 'high' && value;
    }, 'Background acquisition did not persist high warning with no page open');
    const lastGood = monitoring.sources.rainfall;
    feed.frozenEpoch = Math.floor(new Date(lastGood.observedAt).getTime() / 1000);
    assert.ok(lastGood.observedAt && lastGood.lastSuccessAt && lastGood.lastAttemptAt);
    assert.notEqual(lastGood.observedAt, lastGood.lastAttemptAt);
    const trial = await api('editor', root + '/trial', { method: 'POST', body: { revision: settings.revision, config } });
    assert.equal(trial.preview, true); assert.ok(trial.results.length > 0, 'Historical trial uses actual persisted monitoring runs');
    let history = (await snapshot(fixtureProcess)).monitoring.runs;
    assert.ok(history.some(run => run.regionId === region.id && run.settingsVersion === 4 && run.evaluation.level === 'high'));
    for (const mode of ['stale', 'empty', 'error']) {
      feed.mode = mode;
      const count = history.length;
      history = await until(async () => {
        const rows = (await snapshot(fixtureProcess)).monitoring.runs;
        return rows.length > count && rows;
      }, `Background ${mode} did not persist a degraded observation`, 40000);
      const run = history.at(-1);
      assert.equal(run.regionId, region.id); assert.equal(run.settingsVersion, 4);
      assert.equal(run.status, { stale: 'stale', empty: 'invalid', error: 'error' }[mode]);
      monitoring = await api('viewer', root + '/monitoring');
      assert.notEqual(monitoring.sources.rainfall.evaluation.level, 'normal', `${mode} must not become green`);
      assert.equal(monitoring.sources.rainfall.lastSuccessAt, lastGood.lastSuccessAt);
      assert.deepEqual(monitoring.sources.rainfall.data, lastGood.data, 'Failed/stale collection retains valid data');
      if (mode === 'error') assert.equal(monitoring.sources.rainfall.dataStatus, 'error');
    }
    assert.equal((await api('viewer', otherRoot + '/monitoring')).sources.rainfall.evaluation.level, 'unknown');
    pass('page-independent collection, persisted trial, distinct observation/fetch time and stale/empty/error never green');

    phase = 'native managed layers and immutable originals';
    await api('viewer', root + '/layers', { method: 'POST', body: {} }, 403);
    const imported = [];
    for (const format of ['geojson', 'kml', 'zip', 'tiff']) {
      let layer = await api('editor', root + '/layers', { method: 'POST',
        form: await fileForm(fixture.fixtures[format], { name: `驗收 ${format}`, purpose: 'road' }) }, 201);
      assert.equal(layer.active, false); assert.equal(layer.publishedVersion, 0);
      const preview = await api('editor', `${root}/layers/${layer.id}/data?draft=true`);
      assert.equal(preview.kind, format === 'tiff' ? 'raster' : 'vector');
      if (format !== 'tiff') assert.ok(preview.geojson.features.length > 0);
      await api('editor', `${root}/layers/${layer.id}/publish`, { method: 'POST', body: { revision: layer.revision, reason: 'Denied' } }, 403);
      layer = await api('admin', `${root}/layers/${layer.id}/publish`, { method: 'POST', body: { revision: layer.revision, reason: 'Native fixture publish' } });
      assert.equal(layer.active, true); imported.push(layer);
      const download = await contexts.viewer.context.request.get(`${origin}${root}/layers/${layer.id}/download`, { headers: { authorization: `Bearer ${contexts.viewer.account.token}` } });
      assert.equal(download.status(), 200);
      assert.equal(sha(await download.body()), sha(await fs.readFile(fixture.fixtures[format])));
    }
    let vector = imported[0];
    const oldOriginal = sha(await fs.readFile(fixture.fixtures.geojson));
    vector = await api('editor', `${root}/layers/${vector.id}/versions`, { method: 'POST', form: await fileForm(fixture.fixtures.kml, { revision: String(vector.revision) }) }, 201);
    vector = await api('admin', `${root}/layers/${vector.id}/publish`, { method: 'POST', body: { revision: vector.revision, reason: 'Native KML new version' } });
    vector = await api('admin', `${root}/layers/${vector.id}/rollback`, { method: 'POST', body: { revision: vector.revision, version: 1, reason: 'Restore exact original bytes' } });
    assert.equal(vector.publishedVersion, 3);
    await api('editor', `${root}/layers/${vector.id}`, { method: 'PATCH', body: { revision: 1, name: 'Stale write denied' } }, 409);
    await api('viewer', `${root}/layers/${vector.id}`, { method: 'PATCH', body: { revision: vector.revision, name: 'Denied' } }, 403);
    const original = await contexts.viewer.context.request.get(`${origin}${root}/layers/${vector.id}/download`, { headers: { authorization: `Bearer ${contexts.viewer.account.token}` } });
    assert.equal(sha(await original.body()), oldOriginal);
    assert.equal((await api('viewer', `${root}/layers/${vector.id}/versions`)).versions.length, 3);
    await api('viewer', `${otherRoot}/layers/${vector.id}/data`, {}, 404);
    const list = await api('viewer', root + '/layers');
    assert.equal(list.layers.filter(layer => layer.active && layer.purpose === 'road').length, 5, 'All same-purpose managed and legacy layers coexist');
    const replacement = await api('editor', root + '/layers', { method: 'POST', form: { name: '舊圖資替換草稿', purpose: 'road', legacyLayerId: legacy.layer_id } }, 201);
    let replaced = await api('admin', `${root}/layers/${replacement.id}/publish`, { method: 'POST', body: { revision: replacement.revision, reason: 'Link without changing legacy row' } });
    assert.equal((await api('viewer', root + '/layers')).layers.find(l => l.id === `legacy:${legacy.layer_id}`).active, false);
    replaced = await api('editor', `${root}/layers/${replaced.id}`, { method: 'DELETE', body: { revision: replaced.revision } });
    assert.equal((await api('viewer', root + '/layers')).layers.find(l => l.id === `legacy:${legacy.layer_id}`).active, true);
    replaced = await api('admin', `${root}/layers/${replaced.id}/publish`, { method: 'POST', body: { revision: replaced.revision, reason: 'Restore disabled managed layer' } });
    assert.equal(replaced.active, true); assert.equal(replaced.publishedVersion, 2);
    assert.equal((await api('viewer', root + '/layers')).layers.find(l => l.id === `legacy:${legacy.layer_id}`).active, false);
    await api('editor', `${root}/layers/${replaced.id}`, { method: 'DELETE', body: { revision: replaced.revision } });
    assert.equal(sha(await fs.readFile(legacyPath)), legacyHash);
    pass('native GeoJSON/KML/SHP-ZIP/TIFF preview/publish, multi-layer coexistence and byte-exact version rollback');

    phase = 'real Vue manager and browser persistence';
    async function mount(role, target = region, dark = false) {
      page = await contexts[role].context.newPage();
      page.on('pageerror', error => errors.push(error.message));
      page.on('response', response => {
        const pathname = new URL(response.url()).pathname;
        if (response.status() >= 400 && !pathname.startsWith('/api/')) assetFailures.push({ status: response.status(), pathname });
      });
      await page.goto(origin + '/__warning-acceptance');
      await page.evaluate(async ({ account, target, dark }) => {
        localStorage.setItem('authToken', account.token); localStorage.setItem('authUser', JSON.stringify(account.user));
        const key = `rainfall_thresholds_${target.id}`;
        if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ yellow: 987, red: 999 }));
        const { createApp, h, reactive, computed, Panel } = await import('/__warning-components.mjs');
        const state = reactive({ target, dark, open: true }); window.warningQA = state;
        const app = createApp({ render: () => state.open ? h(Panel, { regionId: state.target.id, regionCode: state.target.code, regionName: state.target.name,
          isDarkMode: state.dark, onClose: () => { state.open = false; } }) : null });
        app.provide('canEdit', account.user.role !== 'viewer'); app.provide('currentUser', account.user);
        app.provide('isDarkMode', computed(() => state.dark)); app.mount('#acceptance');
      }, { account: contexts[role].account, target, dark });
      await page.getByRole('dialog').waitFor();
      await page.getByRole('button', { name: '重新載入設定', exact: true }).waitFor({ state: role === 'viewer' ? 'hidden' : 'visible' });
      await until(() => page.getByText(/草稿修訂/).count(), 'Manager settings failed to load');
      assert.equal(await page.getByRole('alert').count(), 0);
      return page;
    }
    await mount('editor');
    assert.equal(await page.getByRole('button', { name: '發佈', exact: true }).count(), 0);
    const yellow = page.getByLabel('雨量黃色門檻（mm）', { exact: true });
    assert.equal(await yellow.inputValue(), '20', 'Server draft wins over local thresholds');
    await page.getByRole('button', { name: '帶入瀏覽器雨量草稿', exact: true }).click();
    assert.equal(await yellow.inputValue(), '987');
    assert.equal(await page.evaluate(id => localStorage.getItem(`rainfall_thresholds_${id}`), region.id), JSON.stringify({ yellow: 987, red: 999 }));
    await yellow.fill('31');
    await page.getByLabel('變更原因', { exact: true }).fill('Browser conflict keeps form');
    const concurrent = await api('admin', root + '/settings');
    await api('admin', root + '/settings', { method: 'PUT', body: { revision: concurrent.revision, config: concurrent.draft, reason: 'Concurrent fixture edit' } });
    await page.getByRole('button', { name: '儲存草稿', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: '版本衝突' }).waitFor();
    assert.equal(await yellow.inputValue(), '31');
    await page.screenshot({ path: path.join(output, 'conflict-preserved.png') });
    page.once('dialog', dialog => dialog.dismiss());
    await page.getByRole('button', { name: '關閉地區警戒管理', exact: true }).click();
    assert.equal(await page.getByRole('dialog').isVisible(), true, 'Discard guard retains unsaved form');
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: '重新載入設定', exact: true }).click();
    await until(async () => await yellow.inputValue() === '20', 'Server draft did not reload');
    await yellow.fill('21'); await page.getByLabel('變更原因', { exact: true }).fill('Saved from real browser');
    await page.getByRole('button', { name: '儲存草稿', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '草稿已儲存' }).waitFor();
    await page.close(); await mount('admin');
    assert.equal(await page.getByLabel('雨量黃色門檻（mm）', { exact: true }).inputValue(), '21');
    assert.equal((await api('viewer', root + '/settings')).published.rules.rainfall.yellow, 20);
    await page.getByRole('button', { name: '歷史試算', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '歷史試算完成' }).waitFor();
    await page.getByLabel('變更原因', { exact: true }).fill('Browser admin publication');
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: '發佈', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '設定已正式發佈' }).waitFor();
    await page.evaluate(() => { window.warningQA.dark = true; });
    await page.screenshot({ path: path.join(output, 'desktop-dark.png') });
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      for (const tab of ['警戒規則', 'API介接', '常駐圖資']) {
        await page.getByRole('tab', { name: tab, exact: true }).click();
        await page.locator('.wm-body').evaluate(el => { el.scrollTop = 0; });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'No mobile document overflow');
        assert.equal(await page.getByRole('dialog').evaluate(el => el.scrollWidth > el.clientWidth + 1), false, 'No mobile manager overflow');
        await page.screenshot({ path: path.join(output, `mobile-${width}-${['警戒規則', 'API介接', '常駐圖資'].indexOf(tab)}.png`) });
      }
    }
    await page.close(); await mount('viewer');
    assert.equal(await page.getByRole('button', { name: '儲存草稿', exact: true }).count(), 0);
    assert.equal(await page.getByLabel('雨量黃色門檻（mm）', { exact: true }).isDisabled(), true);
    await page.screenshot({ path: path.join(output, 'readonly.png') });
    await page.close();
    pass('real Vue parent, editor save/admin publish, cross-session reopen, 409 form preservation, discard guard, localStorage and readonly mobile/dark');

    phase = 'actual raster tiles and canvas pixels';
    const raster = imported.find(layer => layer.kind === 'raster'); assert.ok(raster);
    const data = await api('viewer', `${root}/layers/${raster.id}/data`);
    page = await contexts.viewer.context.newPage();
    await page.goto(origin + '/__warning-acceptance');
    await page.evaluate(async ({ data, account, region, layers }) => {
      localStorage.setItem('authToken', account.token); localStorage.setItem('authUser', JSON.stringify(account.user));
      const { L, WarningLayerDisplay } = await import('/__warning-map.mjs');
      document.querySelector('#acceptance').style.cssText = 'width:100%;height:100dvh';
      const map = L.map('acceptance', { zoomControl: false }).fitBounds([[data.bounds[1], data.bounds[0]], [data.bounds[3], data.bounds[2]]]);
      window.warningTileErrors = [];
      const display = new WarningLayerDisplay(map, { onError: message => window.warningTileErrors.push(message) });
      display.update(region.id, layers); window.warningDisplay = display; window.warningMap = map;
    }, { data, account: contexts.viewer.account, region, layers: (await api('viewer', root + '/layers')).layers });
    await page.waitForFunction(() => window.warningDisplay.groups.size === 5 && [...window.warningDisplay.groups.values()].every(entry => entry.loaded), null, { timeout: 60000 });
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
      await page.evaluate(bounds => { window.warningMap.invalidateSize(); window.warningMap.fitBounds([[bounds[1], bounds[0]], [bounds[3], bounds[2]]]); }, data.bounds);
      await page.waitForFunction(() => [...document.querySelectorAll('.leaflet-tile-pane img')].some(image => {
        if (!image.complete || !image.naturalWidth) return false;
        const canvas = document.createElement('canvas'); canvas.width = 256; canvas.height = 256;
        canvas.getContext('2d').drawImage(image, 0, 0);
        const bytes = canvas.getContext('2d').getImageData(0, 0, 256, 256).data;
        for (let i = 0; i < bytes.length; i += 4) if (bytes[i] === 70 && bytes[i + 1] === 160 && bytes[i + 2] === 220 && bytes[i + 3] > 0) return true;
        return false;
      }), null, { timeout: 30000 });
      // A loaded tile may still be fading in or belong to the previous zoom level.
      rasterPixels[width] = await until(async () => {
        const image = await sharp(await page.screenshot()).ensureAlpha().raw().toBuffer();
        let colored = 0;
        for (let i = 0; i < image.length; i += 4) if (image[i] === 70 && image[i + 1] === 160 && image[i + 2] === 220) colored++;
        return colored > 200 && colored;
      }, 'Native TIFF has no visible fixture-colored pixels', 30000);
      await page.screenshot({ path: path.join(output, `raster-${width}.png`) });
    }
    assert.deepEqual(await page.evaluate(() => window.warningTileErrors), []);
    pass('actual guarded TiTiler PNG requests, Leaflet canvas rendering and desktop/mobile pixel checks');
    await page.close();
    phase = 'integrated EarlyWarning and ChartDataPanel';
    page = await contexts.admin.context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    // Do not contact public basemap providers or old source hosts during acceptance.
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin + '/__warning-acceptance');
    await page.evaluate(async account => {
      localStorage.setItem('authToken', account.token); localStorage.setItem('authUser', JSON.stringify(account.user));
      const { createApp, h, ref, EarlyWarning } = await import('/__warning-page.mjs');
      const dark = ref(true); window.warningDark = dark;
      document.querySelector('#acceptance').style.cssText = 'height:100dvh;display:flex;flex-direction:column';
      const app = createApp({ render: () => h(EarlyWarning) });
      app.provide('isDarkMode', dark); app.provide('canEdit', true); app.provide('currentUser', account.user); app.mount('#acceptance');
    }, contexts.admin.account);
    await page.getByRole('button', { name: region.name, exact: true }).click();
    await page.waitForFunction(id => document.querySelector('.ew-root')?.__vueParentComponent?.proxy?.selectedRegionId === id, region.id);
    await page.waitForFunction(() => document.querySelector('.chart-data-panel')?.__vueParentComponent?.proxy?.managedSettings?.publishedVersion > 0);
    const status = await page.locator('.ew-root').evaluate(el => {
      const vm = el.__vueParentComponent.proxy;
      return { risk: vm.overallRiskLevel, layers: vm.managedLayerList.filter(l => l.active).length, statuses: vm.monitorStatusSummary };
    });
    assert.notEqual(status.risk, 'normal'); assert.equal(status.layers, 5);
    assert.ok(status.statuses.some(item => item.key === 'rainfall' && item.level !== 'normal'));
    await page.screenshot({ path: path.join(output, 'early-warning-desktop-dark.png') });
    await page.getByRole('button', { name: /管理$/, exact: false }).click();
    await page.getByRole('dialog', { name: '地區警戒管理', exact: true }).waitFor();
    assert.equal(await page.getByLabel('雨量黃色門檻（mm）', { exact: true }).inputValue(), '21');
    await page.screenshot({ path: path.join(output, 'early-warning-manager.png') });
    await page.getByRole('button', { name: '關閉地區警戒管理', exact: true }).click();
    await page.getByRole('button', { name: other.name, exact: true }).click();
    await page.waitForFunction(id => document.querySelector('.ew-root')?.__vueParentComponent?.proxy?.selectedRegionId === id &&
      document.querySelector('.chart-data-panel')?.__vueParentComponent?.proxy?.managedSettings?.publishedVersion === 0, other.id);
    assert.equal(await page.locator('.ew-root').evaluate(el => el.__vueParentComponent.proxy.overallRiskLevel), 'unknown');
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'EarlyWarning mobile stays within viewport');
      await page.screenshot({ path: path.join(output, `early-warning-mobile-${width}.png`) });
    }
    pass('integrated EarlyWarning parent opens manager, central chart state and region switches never inherit green');
    phase = 'stale microseismic and 24000-sample strong-motion charts';
    const archiveRoot = `/api/warning-management/regions/${archive.id}`;
    let archiveSettings = await api('admin', archiveRoot + '/settings');
    const archiveConfig = structuredClone(archiveSettings.draft);
    for (const kind of ['microseismic', 'earthquake']) {
      Object.assign(archiveConfig.sources[kind], { enabled: true, endpoint: upstreamOrigin, pollSeconds: 30, staleSeconds: 30 });
      archiveConfig.rules[kind].enabled = true;
    }
    Object.assign(archiveConfig.rules.microseismic, { warningTypes: ['TYPE I'], alertTypes: ['TYPE III'] });
    Object.assign(archiveConfig.rules.earthquake, { yellow: 20, red: 40 });
    archiveSettings = await api('editor', archiveRoot + '/settings', { method: 'PUT', body: { revision: 0, config: archiveConfig, reason: 'Native historical feed regression' } });
    for (const kind of ['microseismic', 'earthquake']) for (const enabled of [false, true]) {
      const probe = await api('editor', `${archiveRoot}/sources/${kind}/test`, { method: 'POST', body: { source: { ...archiveConfig.sources[kind], enabled } } });
      assert.equal(probe.success, true, 'A reachable valid archive is a successful connection probe');
      assert.equal(probe.dataStatus, 'stale'); assert.match(probe.message, /歷史|逾時|過期/);
    }
    assert.equal((await snapshot(fixtureProcess)).monitoring.runs.filter(run => run.regionId === archive.id).length, 0, 'Connection tests never save monitoring history');
    await api('admin', archiveRoot + '/publish', { method: 'POST', body: { revision: archiveSettings.revision, reason: 'Publish stale archive fixture' } });
    const historical = await until(async () => {
      const value = await api('viewer', archiveRoot + '/monitoring');
      return ['microseismic', 'earthquake'].every(kind => value.sources[kind].chartStatus === 'historical') && value;
    }, 'Background worker did not retain valid stale charts');
    for (const kind of ['microseismic', 'earthquake']) {
      assert.equal(historical.sources[kind].dataStatus, 'stale');
      assert.equal(historical.sources[kind].evaluation.level, 'unknown');
    }
    assert.equal(historical.sources.earthquake.data.observedAt, feed.eventTime, 'Slash-format CWA StartTime is UTC');
    const wave = historical.sources.earthquake.data.parsed.timeSeries;
    assert.equal(wave.length, 24000);
    assert.equal(sha(JSON.stringify(wave.map(({ time, absAcceleration }) => ({ time, absAcceleration })))), sha(JSON.stringify(feed.expectedWave)), 'All waveform times and absolute accelerations survive normalization');
    const runs = (await snapshot(fixtureProcess)).monitoring.runs.filter(run => run.regionId === archive.id);
    const stored = runs.find(run => run.kind === 'earthquake'); assert.ok(stored);
    historicalCharts.normalizedBytes = Buffer.byteLength(JSON.stringify(stored.payload));
    assert.ok(historicalCharts.normalizedBytes <= 1048576, 'All 24000 samples fit the persisted observation bound');
    assert.equal(stored.payload.payload.parsed.timeSeries.length, 24000);
    assert.equal(runs.find(run => run.kind === 'microseismic')?.status, 'stale');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByRole('button', { name: archive.name, exact: true }).click();
    await page.waitForFunction(() => ['.microseismic-chart', '.strong-motion-chart'].every(selector =>
      document.querySelector(selector)?.__vueParentComponent?.proxy?.chart?.data.datasets.some(dataset => dataset.data.length > 0)), null, { timeout: 30000 });
    for (const width of [1440, 320]) for (const dark of [false, true]) {
      await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
      await page.evaluate(value => { window.warningDark.value = value; }, dark);
      const key = `${width}-${dark ? 'dark' : 'light'}`;
      historicalCharts[key] = {};
      for (const selector of ['.microseismic-chart', '.strong-motion-chart']) {
        const chart = page.locator(selector); await chart.scrollIntoViewIfNeeded();
        await chart.locator('.monitoring-notice').waitFor();
        assert.match(await chart.locator('.monitoring-notice').textContent(), /過期|歷史/);
        const notice = await chart.locator('.monitoring-notice').evaluate(el => {
          const rgba = value => value.match(/[\d.]+/g).map(Number);
          const ancestors = [];
          for (let node = el; node; node = node.parentElement) ancestors.unshift(node);
          let background = [255, 255, 255];
          for (const node of ancestors) {
            const [r, g, b, alpha = 1] = rgba(getComputedStyle(node).backgroundColor);
            background = [r, g, b].map((channel, i) => channel * alpha + background[i] * (1 - alpha));
          }
          const color = getComputedStyle(el).color;
          const luminance = rgb => rgb.slice(0, 3).map(channel => {
            const value = channel / 255;
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
          }).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
          const foreground = luminance(rgba(color)), behind = luminance(background);
          return { color, background: background.map(Math.round), contrast: (Math.max(foreground, behind) + 0.05) / (Math.min(foreground, behind) + 0.05) };
        });
        assert.equal(notice.color, dark ? 'rgb(203, 213, 225)' : 'rgb(71, 85, 105)', 'Historical notice uses the explicit theme color');
        assert.ok(notice.contrast >= 4.5, 'Historical notice has readable contrast against its composited background');
        historicalCharts[key][`${selector}-notice`] = notice;
        await until(async () => {
          const pixels = await chart.locator('canvas').evaluate(canvas => {
            const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
            let colored = 0;
            for (let i = 0; i < data.length; i += 4) if (data[i + 3] && Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]) > 50) colored++;
            return colored;
          });
          historicalCharts[key][selector] = pixels; return pixels > 20;
        }, 'Historical chart canvas is blank');
        const state = await chart.evaluate(el => {
          const vm = el.__vueParentComponent.proxy;
          return { status: vm.dataState.status, points: vm.chart.data.datasets.reduce((total, dataset) => total + dataset.data.length, 0) };
        });
        assert.equal(state.status, 'historical'); assert.ok(state.points > 0);
        if (selector === '.strong-motion-chart') assert.equal(state.points, 120, 'Chart peak sampling covers all 120 waveform seconds');
        await chart.screenshot({ path: path.join(output, `historical-${selector.slice(1)}-${key}.png`) });
      }
      assert.equal(await page.locator('.ew-root').evaluate(el => el.__vueParentComponent.proxy.overallRiskLevel), 'unknown', 'Historical graphs cannot imply normal live risk');
    }
    pass('native stale micro/strong history, 24000 bounded persisted samples, independent probes and real light/dark desktop/mobile chart canvases');
    assert.equal(sha(JSON.stringify((await snapshot(fixtureProcess)).legacy)), before, 'All legacy database rows remain byte-equivalent');
    assert.equal(sha(await fs.readFile(legacyPath)), legacyHash);
    assert.deepEqual(errors, [], 'No component runtime errors');
    assert.equal(feed.unexpected, 0, 'Only fixed legacy adapter paths requested');
    pass('legacy region/layer/history/manual-light rows and original files unchanged');
    phase = 'temporary service cleanup';
    await cleanup();
    pass('all owned services stopped and private database/uploads/cache removed');
    await fs.rm(path.join(output, 'failure.png'), { force: true });
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify({ passed: true, checks, upstreamRequests: feed.requests, rasterPixels, historicalCharts }, null, 2), { mode: 0o600 });
  } catch (error) {
    await page?.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify({ passed: false, phase, checks,
      // Never serialize API bodies, account data, process logs or private paths.
      reason: String(error.message).replace(/Bearer\s+\S+/gi, '[redacted]').replace(/\/(?:Users|tmp|private)\/\S+/g, '[private path]'),
      assetFailures: assetFailures.map(item => ({ ...item, pathname: item.pathname.replace(/\/(?:Users|tmp|private)\/\S+/g, '[private path]') })) }, null, 2), { mode: 0o600 });
    throw new Error(`Warning acceptance failed during ${phase}; see private result.json`);
  } finally {
    process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
    await cleanup();
  }
}

main().then(() => process.stdout.write('WARNING acceptance complete; all temporary services disposed\n')).catch(error => {
  process.stderr.write(error.message.replace(/\/(?:Users|tmp|private)\/\S+/g, '[private path]') + '\n'); process.exitCode = 1;
});
