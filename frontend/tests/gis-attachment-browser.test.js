import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { frontendRoot } from './load-source.js'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require(process.env.GEOPORT_PLAYWRIGHT_PATH || 'playwright')) } catch { /* Browser QA is opt-in when Playwright is not installed. */ }

test('mounted attachments: upload, persisted edit, native focus, actual canvas, gallery, mobile and anonymous isolation', { skip: !chromium, timeout: 120000 }, async t => {
  const output = await mkdtemp(join(tmpdir(), 'geoport-attachment-qa-'))
  const harness = `import { createApp, h, reactive } from 'vue';
    import Panel from '/src/components/project/GISAttachmentPanel.vue';
    window.state = reactive({ projectId:'project', layerId:'layer', featureId:null, readOnly:false, isDarkMode:false, shareToken:'' });
    window.events=[];
    window.mountPanel = () => { window.__attachmentApp?.unmount(); window.__attachmentApp=createApp({render:()=>h(Panel,{...window.state,ref:value=>window.panel=value,onBusy:value=>window.events.push(['busy',value]),onDirty:value=>window.events.push(['dirty',value])})});window.__attachmentApp.mount('#app') };
    window.mountPanel();`
  const server = await createServer({
    root: frontendRoot, configFile: false, envFile: false, logLevel: 'error', cacheDir: join(output, 'vite-cache'),
    define: { 'import.meta.env.VITE_API_URL': JSON.stringify('/api') },
    resolve: { alias: { '@': resolve(frontendRoot, 'src') } },
    server: { host: '127.0.0.1', port: 0 },
    plugins: [vue(), {
      name: 'attachment-test-harness',
      resolveId(id) { if (id === '/__attachment_harness.js') return id },
      load(id) { if (id === '/__attachment_harness.js') return harness },
      configureServer(vite) {
        vite.middlewares.use('/__attachment_test', async (_req, res) => {
          res.setHeader('Content-Type', 'text/html')
          res.end(await vite.transformIndexHtml('/__attachment_test', '<html><head><title>Attachment QA</title><style>body{margin:0;font-family:system-ui}#app{box-sizing:border-box;width:min(100%,320px);padding:12px}</style></head><body><div id="app"></div><script type="module" src="/__attachment_harness.js"></script></body></html>'))
        })
      }
    }]
  })
  let browser, page
  try {
    await server.listen()
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`
    browser = await chromium.launch({ headless: true, ...(process.env.GEOPORT_BROWSER_EXECUTABLE ? { executablePath: process.env.GEOPORT_BROWSER_EXECUTABLE } : {}) })
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
    await context.addCookies([{ name: 'account-cookie', value: 'never-public', url: origin }])
    page = await context.newPage()
    await page.addInitScript(() => localStorage.setItem('authToken', 'account-secret'))
    const errors = [], requests = [], patches = [], uploads = []
    page.on('pageerror', error => { errors.push(error.message); t.diagnostic(error.stack) })
    page.on('console', event => { if (event.type() === 'error') t.diagnostic(event.text()) })
    page.setDefaultTimeout(15000)
    const baseConfig = { xColumn: 'day', yColumns: ['height'], xType: 'datetime', timeFormat: 'YYYYMMDD', unit: 'mm' }
    let items = [
      { id: 'photo', kind: 'photo', name: '河岸現況', description: '上游側護岸', originalName: 'site.png', revision: 1 },
      { id: 'chart', kind: 'chart', name: '測站 A 位移', description: '原始觀測', originalName: 'monitor.csv', revision: 3, config: baseConfig },
      { id: 'numeric', kind: 'chart', name: '距離剖面', description: '', originalName: 'numeric.csv', revision: 1, config: { ...baseConfig, xType: 'number', unit: '' } }
    ]
    let revoked = false
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
    const fixtureBody = item => ({
      headers: ['day', 'height'], config: item.config, xType: item.config.xType,
      series: [{ name: 'height', data: (item.config.xType === 'number' ? [1, 2, 3, 4] : ['2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', '2026-12-03T00:00:00.000Z', '2026-12-04T00:00:00.000Z']).map((x, i) => ({ x, y: [3, null, 0, 4][i] })) }],
      warnings: ['1 missing numeric value retained as null'], rowCount: 4, plottedCount: 4
    })
    await page.route('**/api/**', async route => {
      const request = route.request()
      const url = new URL(request.url())
      requests.push({ url: request.url(), method: request.method(), headers: request.headers() })
      const json = (data, status = 200) => route.fulfill({ status, json: { success: status === 200, ...(status === 200 ? { data } : { message: '分享已失效' }) } })
      if (revoked && url.pathname.includes('shared-project')) return json(null, 404)
      if (request.method() === 'PATCH') {
        const payload = request.postDataJSON(); patches.push(payload)
        const item = items.find(item => url.pathname.endsWith(`/${item.id}`))
        assert.equal(payload.revision, item.revision)
        Object.assign(item, payload, { revision: item.revision + 1 })
        return json(item)
      }
      if (request.method() === 'POST') {
        const form = await new Response(request.postDataBuffer(), { headers: { 'Content-Type': request.headers()['content-type'] } }).formData()
        const uploaded = { kind: form.get('kind'), config: form.get('config') ? JSON.parse(form.get('config')) : null, original: await form.get('file').text() }
        uploads.push(uploaded)
        const item = { id: `uploaded-${uploads.length}`, name: form.get('name'), description: form.get('description'), originalName: form.get('file').name, revision: 1, kind: uploaded.kind, config: uploaded.config }
        items.push(item)
        return json(item)
      }
      if (request.method() === 'DELETE') {
        items = items.filter(item => !url.pathname.endsWith(`/${item.id}`))
        return json({})
      }
      if (url.pathname.endsWith('/chart')) return json(fixtureBody(items.find(item => url.pathname.includes(`/${item.id}/`))))
      if (url.pathname.endsWith('/file')) {
        const item = items.find(item => url.pathname.includes(`/${item.id}/`))
        return route.fulfill({ contentType: item.kind === 'photo' ? 'image/png' : 'text/csv', body: item.kind === 'photo' ? png : 'day,height\n20261201,3\n20261202,\n20261203,0' })
      }
      return json({ attachments: items })
    })
    await page.goto(`${origin}/__attachment_test`)
    await page.getByRole('button', { name: '開啟圖表：測站 A 位移', exact: true }).waitFor()
    const chartOpener = page.getByRole('button', { name: '開啟圖表：測站 A 位移', exact: true })
    await chartOpener.click()
    const canvas = page.locator('.chart-dialog canvas')
    await canvas.waitFor({ state: 'visible' })
    const pixels = await canvas.evaluate(canvas => {
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let painted = 0
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) painted++
      return { painted, width: canvas.width, height: canvas.height }
    })
    assert.ok(pixels.width > 500 && pixels.height > 200 && pixels.painted > 1000, JSON.stringify(pixels))
    const plotted = await page.locator('.attachment-panel').evaluate(element => element.__vueParentComponent.proxy.chartBody.series[0].data)
    assert.equal(plotted[1].y, null)
    assert.equal(plotted[2].y, 0)
    await page.screenshot({ path: join(output, 'chart-desktop.png') })
    await page.keyboard.press('Escape')
    assert.equal(await chartOpener.evaluate(element => element === document.activeElement), true)
    await page.getByRole('button', { name: '編輯附件：測站 A 位移', exact: true }).click()
    assert.equal(await page.getByLabel('日期格式', { exact: true }).inputValue(), 'YYYYMMDD')
    await page.getByLabel('敘述', { exact: true }).fill('重新登入後仍保留格式')
    await page.getByRole('button', { name: '儲存設定', exact: true }).click()
    await page.locator('.draft-dialog').waitFor({ state: 'detached' })
    assert.equal(patches[0].revision, 3)
    assert.deepEqual(patches[0].config, baseConfig)
    assert.equal(Object.hasOwn(patches[0], 'file'), false)
    await page.evaluate(() => window.mountPanel())
    await page.getByRole('button', { name: '編輯附件：測站 A 位移', exact: true }).click()
    assert.equal(await page.getByLabel('日期格式', { exact: true }).inputValue(), 'YYYYMMDD')
    page.once('dialog', dialog => dialog.dismiss())
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('.draft-dialog').evaluate(dialog => dialog.open), true)
    page.once('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: '取消編輯', exact: true }).click()

    await page.getByRole('button', { name: '新增 CSV 圖表', exact: true }).click()
    const original = 'day,height\n2,\n1,0\n3,4'
    await page.getByLabel('CSV 檔案', { exact: true }).setInputFiles({ name: 'new.csv', mimeType: 'text/csv', buffer: Buffer.from(original) })
    await page.locator('.csv-preview table').waitFor()
    assert.match(await page.locator('.csv-preview').textContent(), /—/)
    await page.getByLabel('X 軸類型', { exact: true }).selectOption('number')
    await page.getByLabel('標題', { exact: true }).fill('新增剖面')
    await page.getByRole('button', { name: '上傳附件', exact: true }).click()
    await page.getByRole('button', { name: '開啟圖表：新增剖面', exact: true }).waitFor()
    assert.equal(uploads[0].kind, 'chart')
    assert.equal(uploads[0].original, original)
    assert.equal(uploads[0].config.xType, 'number')
    assert.equal(uploads[0].config.unit, '')

    const originalRow = page.locator('.attachment-list > li').filter({ has: chartOpener })
    const downloadEvent = page.waitForEvent('download')
    await originalRow.getByRole('button', { name: '下載原始 CSV', exact: true }).click()
    const download = await downloadEvent
    assert.equal(download.suggestedFilename(), 'monitor.csv')
    assert.match(await readFile(await download.path(), 'utf8'), /20261202,\n20261203,0/)
    page.once('dialog', dialog => dialog.dismiss())
    await page.getByRole('button', { name: '移除附件：新增剖面', exact: true }).click()
    assert.equal(await page.getByRole('button', { name: '開啟圖表：新增剖面', exact: true }).count(), 1)
    page.once('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: '移除附件：新增剖面', exact: true }).click()
    await page.getByRole('button', { name: '開啟圖表：新增剖面', exact: true }).waitFor({ state: 'detached' })

    await page.getByRole('button', { name: '新增照片附件', exact: true }).click()
    await page.getByLabel('照片檔案', { exact: true }).setInputFiles({ name: 'downstream.png', mimeType: 'image/png', buffer: png })
    await page.getByLabel('標題', { exact: true }).fill('下游現況')
    await page.getByLabel('敘述', { exact: true }).fill('施工便道')
    await page.getByRole('button', { name: '上傳附件', exact: true }).click()
    await page.getByRole('button', { name: '開啟照片：下游現況', exact: true }).click()
    assert.equal(uploads[1].kind, 'photo')
    await page.getByRole('button', { name: '編輯照片敘述', exact: true }).click()
    assert.equal(await page.getByLabel('敘述', { exact: true }).inputValue(), '施工便道')
    await page.getByLabel('敘述', { exact: true }).fill('施工便道已封閉')
    await page.getByRole('button', { name: '儲存設定', exact: true }).click()
    await page.locator('.draft-dialog').waitFor({ state: 'detached' })
    assert.equal(Object.hasOwn(patches[1], 'config'), false)
    assert.equal(Object.hasOwn(patches[1], 'file'), false)

    await page.getByRole('button', { name: '開啟照片：河岸現況', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('.photo-preview img')?.naturalWidth > 0)
    assert.equal(await page.locator('.photo-preview .description').textContent(), '上游側護岸')
    await page.getByRole('button', { name: '關閉照片預覽', exact: true }).click()
    assert.equal(await page.evaluate(() => window.events.some(([name, value]) => name === 'busy' && value)), true)
    assert.equal(await page.evaluate(() => window.events.some(([name, value]) => name === 'dirty' && value)), true)
    await page.evaluate(() => { window.state.isDarkMode = true })
    await page.evaluate(() => window.panel.openFirst('chart'))
    await page.locator('.chart-dialog canvas').waitFor({ state: 'visible' })
    await page.screenshot({ path: join(output, 'chart-dark.png') })
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      assert.equal(await page.locator('.chart-dialog').evaluate(element => element.scrollWidth > element.clientWidth), false)
      await page.screenshot({ path: join(output, `chart-mobile-${width}.png`) })
    }
    await page.keyboard.press('Escape')
    await page.evaluate(() => { window.state.shareToken = 'share-secret'; window.state.readOnly = false; window.state.isDarkMode = false })
    await page.getByRole('button', { name: '開啟圖表：測站 A 位移', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '新增 CSV 圖表', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '下載原始 CSV', exact: true }).count(), 0)
    await page.getByRole('button', { name: '開啟圖表：測站 A 位移', exact: true }).click()
    await page.locator('.chart-dialog canvas').waitFor({ state: 'visible' })
    assert.equal(await page.getByRole('button', { name: '編輯圖表設定', exact: true }).count(), 0)
    await page.keyboard.press('Escape')
    const publicRequests = requests.filter(request => request.url.includes('/shared-project/'))
    assert.ok(publicRequests.length >= 3)
    for (const request of publicRequests) {
      assert.equal(request.method, 'GET')
      assert.equal(request.headers['x-share-token'], 'share-secret')
      assert.equal(request.headers.authorization, undefined)
      assert.equal(request.headers.cookie, undefined)
      assert.equal(request.url.includes('share-secret'), false)
      assert.equal(request.url.includes('/chart/file'), false)
    }
    revoked = true
    await page.getByRole('button', { name: '重新載入附件', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: '分享已失效' }).waitFor()
    assert.equal(await page.locator('.attachment-open').count(), 0)
    assert.deepEqual(errors, [])
    t.diagnostic(`Actual canvas: ${JSON.stringify(pixels)}; screenshots: ${output}`)
  } catch (error) {
    if (page) {
      t.diagnostic((await page.locator('body').innerText()).slice(0, 6000))
      await page.screenshot({ path: join(output, 'failure.png') }).catch(() => {})
      t.diagnostic(`Failure screenshot: ${output}/failure.png`)
    }
    throw error
  } finally {
    await browser?.close()
    await server.close()
  }
})
