import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { frontendRoot, loadSource } from './load-source.js'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require(process.env.GEOPORT_PLAYWRIGHT_PATH || 'playwright')) } catch { /* Uses the shared browser runtime when supplied. */ }

test('mounted warning management: roles, shared drafts, conflicts, native guards, trials, sources, multi-layers, uploads and mobile themes', { skip: !chromium, timeout: 180000 }, async t => {
  const output = await mkdtemp(join(tmpdir(), 'geoport-warning-qa-'))
  const { createDefaultWarningConfig } = await loadSource('src/services/warningManagementApi.js')
  const harness = `import {createApp,h,reactive,computed} from 'vue';
    import Panel from '/src/components/warning/RegionManagePanel.vue';
    window.state=reactive({regionId:'a',regionCode:'A',regionName:'長名稱地區防災管理測站',isDarkMode:false,role:'admin',canEdit:true});window.events=[];
    window.mountPanel=()=>{window.__warningApp?.unmount();localStorage.setItem('authUser',JSON.stringify({role:window.state.role}));window.__warningApp=createApp({render:()=>h(Panel,{regionId:window.state.regionId,regionCode:window.state.regionCode,regionName:window.state.regionName,isDarkMode:window.state.isDarkMode,ref:value=>window.panel=value,onClose:()=>window.events.push('close'),onSettingsUpdated:()=>window.events.push('settings-updated'),onLayersUpdated:()=>window.events.push('layers-updated')})});window.__warningApp.provide('canEdit',computed(()=>window.state.canEdit));window.__warningApp.provide('currentUser',computed(()=>({role:window.state.role})));window.__warningApp.mount('#app')};window.mountPanel();`
  const server = await createServer({ root: frontendRoot, configFile: false, envFile: false, logLevel: 'error', cacheDir: join(output, 'vite-cache'),
    define: { 'import.meta.env.VITE_API_URL': JSON.stringify('/api') }, resolve: { alias: { '@': resolve(frontendRoot, 'src') } }, server: { host: '127.0.0.1', port: 0 },
    plugins: [vue(), { name:'warning-test-harness', resolveId:id=>id==='/__warning_harness.js'?id:undefined, load:id=>id==='/__warning_harness.js'?harness:undefined,
      configureServer(vite) { vite.middlewares.use('/__warning_test', async (_req,res)=>{res.setHeader('Content-Type','text/html');res.end(await vite.transformIndexHtml('/__warning_test','<html><head><title>Warning QA</title><style>body{margin:0;font-family:system-ui;background:#eceff0}</style></head><body><div id="app"></div><script type="module" src="/__warning_harness.js"></script></body></html>'))}) } }]
  })
  let browser, page
  const requests=[], errors=[], upstream=[]
  try {
    await server.listen()
    const origin=`http://127.0.0.1:${server.httpServer.address().port}`
    browser=await chromium.launch({headless:true,...(process.env.GEOPORT_BROWSER_EXECUTABLE?{executablePath:process.env.GEOPORT_BROWSER_EXECUTABLE}:{})})
    page=await browser.newPage({viewport:{width:1440,height:1000}})
    page.setDefaultTimeout(10000)
    page.on('pageerror',error=>errors.push(error.message))
    page.on('console',event=>{if(event.type()==='error')t.diagnostic(event.text())})
    await page.addInitScript(()=>{localStorage.setItem('authToken','fixture-account');localStorage.setItem('rainfall_thresholds_a',JSON.stringify({yellow:12,red:28}))})
    const config=createDefaultWarningConfig()
    let settings={revision:1,draft:config,published:null,publishedVersion:0,legacyAvailable:true}, conflict=true
    const versions=[]
    const layers=[
      {id:'legacy:old',legacyId:'old',name:'原始道路',purpose:'road',kind:'vector',revision:0,publishedVersion:0,status:'legacy',active:true,color:'#168c81',opacity:1,order:0,defaultVisible:true},
      {id:'l1',name:'道路北段',purpose:'road',kind:'vector',revision:2,publishedVersion:1,status:'published',active:true,color:'#168c81',opacity:1,order:1,defaultVisible:true},
      {id:'l2',name:'道路南段',purpose:'road',kind:'vector',revision:1,publishedVersion:1,status:'published',active:true,color:'#168c81',opacity:1,order:2,defaultVisible:true},
      {id:'raster',name:'雨區TIFF',purpose:'hotspot',kind:'raster',revision:1,publishedVersion:1,status:'published',active:true,color:'#168c81',opacity:1,order:3,defaultVisible:true}
    ]
    const vector={kind:'vector',geojson:{type:'FeatureCollection',features:[{type:'Feature',properties:{name:'道路'},geometry:{type:'LineString',coordinates:[[121,23.7],[121.01,23.72]]}}]}}
    await page.route('**/*',async route=>{
      const request=route.request(),url=new URL(request.url())
      if(url.origin!==origin){upstream.push(request.url());return route.abort()}
      if(!url.pathname.startsWith('/api/'))return route.continue()
      const method=request.method(),path=url.pathname.replace('/api/warning-management/regions/a','')
      const body=request.headers()['content-type']?.includes('application/json')?request.postDataJSON():null
      requests.push({path,method,body,headers:request.headers()})
      const ok=data=>route.fulfill({json:{success:true,data}})
      if(path==='/settings'&&method==='GET')return ok(settings)
      if(path==='/settings'&&method==='PUT'){
        if(conflict){conflict=false;return route.fulfill({status:409,json:{success:false,message:'conflict'}})}
        assert.equal(body.revision,settings.revision);assert.ok(body.reason)
        settings={...settings,revision:settings.revision+1,draft:body.config};return ok(settings)
      }
      if(path==='/trial')return ok({sampleCount:3,results:[{kind:'rainfall',level:'yellow',dataStatus:'fresh'}]})
      if(path==='/publish'||path==='/rollback'){
        assert.equal(body.revision,settings.revision);assert.ok(body.reason)
        settings={...settings,revision:settings.revision+1,published:structuredClone(settings.draft),publishedVersion:settings.publishedVersion+1}
        versions.unshift({version:settings.publishedVersion,config:structuredClone(settings.draft),createdAt:'2026-12-03T01:00:00Z',actorId:'admin',reason:body.reason,action:path==='/publish'?'publish':'rollback'})
        return ok(settings)
      }
      if(path==='/versions')return ok({versions})
      if(path.startsWith('/versions/'))return ok(versions.find(v=>v.version===Number(path.split('/').pop())))
      if(path==='/monitoring')return ok({settingsVersion:settings.publishedVersion,sources:{rainfall:{dataStatus:'stale',lastSuccessAt:'2026-12-02T00:00:00Z',observedAt:'2026-12-01T23:30:00Z'}}})
      if(path==='/sources/rainfall/test')return ok({success:true,dataStatus:'ok',observedAt:'2026-12-03T00:00:00Z',fetchedAt:'2026-12-03T00:00:10Z'})
      if(path==='/layers'&&method==='GET')return ok({layers})
      const layerId=decodeURIComponent(path.split('/')[2]||''),layer=layers.find(item=>item.id===layerId)
      if(path.endsWith('/data'))return ok(layerId==='raster'?{kind:'raster',bounds:[120.9,23.6,121.1,23.8],tileUrl:'/api/unused-template'}:vector)
      if(path.includes('/tiles/'))return route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64')})
      if(path.endsWith('/download'))return route.fulfill({headers:{'Content-Disposition':'attachment; filename="originals.geojson"'},contentType:'application/geo+json',body:JSON.stringify(vector.geojson)})
      if(path.startsWith('/layers')&&method==='POST'&&request.headers()['content-type']?.includes('multipart/form-data')){
        const form=await new Response(request.postDataBuffer(),{headers:{'Content-Type':request.headers()['content-type']}}).formData()
        const files=form.getAll('files[]')
        if(path.endsWith('/versions')){assert.equal(Number(form.get('revision')),layer.revision);layer.revision++;layer.status='draft';return ok(layer)}
        const item={id:`import-${layers.length}`,name:form.get('name'),purpose:form.get('purpose'),kind:'vector',revision:1,publishedVersion:0,status:'draft',active:false,color:'#168c81',opacity:1,order:0,defaultVisible:true}
        if(form.get('legacyLayerId')){assert.equal(files.length,0);assert.equal(form.get('legacyLayerId'),'old')}
        else assert.ok(files.length)
        layers.push(item);return ok(item)
      }
      if(path.endsWith('/versions'))return ok({versions:[{version:1,action:'publish',createdAt:'2026-12-03',reason:'初版',actorId:'admin'}]})
      if(layer&&method==='PATCH'){assert.equal(body.revision,layer.revision);Object.assign(layer,body,{revision:layer.revision+1,status:'draft'});return ok(layer)}
      if(layer&&method==='DELETE'){assert.equal(body.revision,layer.revision);Object.assign(layer,{revision:layer.revision+1,status:'disabled',active:false});return ok(layer)}
      if(layer&&(path.endsWith('/publish')||path.endsWith('/rollback'))){assert.equal(body.revision,layer.revision);assert.ok(body.reason);Object.assign(layer,{revision:layer.revision+1,status:'published',active:true,publishedVersion:layer.publishedVersion+1});return ok(layer)}
      if(layer&&method==='GET')return ok({layer,draft:layer,published:layer.publishedVersion?layer:null})
      return route.fulfill({status:404,json:{success:false}})
    })
    await page.goto(`${origin}/__warning_test`)
    await page.getByRole('button',{name:'歷史試算',exact:true}).waitFor()
    assert.equal(await page.locator('dialog').evaluate(el=>el.matches(':modal')),true)
    await page.getByRole('button',{name:'帶入瀏覽器雨量草稿'}).click()
    assert.equal(await page.getByLabel('雨量黃色門檻（mm）').inputValue(),'12')
    assert.equal(await page.getByLabel('啟用雨量規則').isChecked(),false)
    await page.getByLabel('變更原因',{exact:true}).fill('現地校正')
    await page.getByRole('button',{name:'儲存草稿',exact:true}).click()
    await page.getByRole('alert').filter({hasText:'版本衝突'}).waitFor()
    assert.equal(await page.getByLabel('雨量黃色門檻（mm）').inputValue(),'12')
    assert.equal(await page.getByLabel('變更原因',{exact:true}).inputValue(),'現地校正')
    page.once('dialog',dialog=>dialog.dismiss())
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('dialog').evaluate(el=>el.open),true)
    await page.getByRole('button',{name:'儲存草稿',exact:true}).click()
    await page.getByText('草稿已儲存，尚未發佈。',{exact:true}).waitFor()
    await page.getByRole('button',{name:'歷史試算',exact:true}).click()
    await page.getByText('歷史試算完成，未變更正式警戒。',{exact:true}).waitFor()
    await page.getByLabel('變更原因',{exact:true}).fill('核定發佈')
    page.once('dialog',dialog=>dialog.accept())
    await page.getByRole('button',{name:'發佈',exact:true}).click()
    await page.getByText('設定已正式發佈。',{exact:true}).waitFor()
    assert.equal(await page.evaluate(()=>window.events.filter(e=>e==='settings-updated').length),2)
    assert.equal(await page.evaluate(()=>localStorage.getItem('rainfall_thresholds_a')),'{"yellow":12,"red":28}')
    await page.evaluate(()=>window.mountPanel())
    await page.getByRole('button',{name:'歷史試算',exact:true}).waitFor()
    assert.equal(await page.getByLabel('雨量黃色門檻（mm）').inputValue(),'12')
    await page.getByRole('tab',{name:'API介接'}).click()
    assert.equal(await page.getByText('資料過期',{exact:true}).count(),1)
    await page.getByLabel('雨量端點（來源主機）',{exact:true}).fill('https://approved.example.test/')
    await page.getByLabel('雨量憑證環境變數參照').fill('WARNING_SOURCE_TOKEN_RAIN')
    assert.equal(await page.getByLabel('雨量憑證環境變數參照').getAttribute('type'),'password')
    await page.getByRole('button',{name:'測試雨量連線'}).click()
    await page.getByText('連線測試：資料正常 · 最後觀測：2026-12-03T00:00:00Z').waitFor()
    await page.getByRole('tab',{name:'常駐圖資'}).click()
    assert.equal(await page.getByRole('heading',{name:'道路北段'}).count(),1)
    assert.equal(await page.getByRole('heading',{name:'道路南段'}).count(),1)
    await page.getByRole('button',{name:'以此建立新版'}).click()
    await page.getByText('已建立新版草稿，原圖資未變更。',{exact:true}).waitFor()
    const north=page.locator('section.wm-section').filter({has:page.getByRole('heading',{name:'道路北段',exact:true})})
    await north.getByRole('button',{name:'編輯',exact:true}).click()
    await page.getByLabel('圖資名稱',{exact:true}).fill('道路北段校正')
    await page.getByRole('button',{name:'儲存樣式草稿'}).click()
    await page.getByText('樣式草稿已儲存。',{exact:true}).waitFor()
    await page.getByRole('button',{name:'上傳新版',exact:true}).click()
    await page.getByLabel('圖資檔案（KML / TIFF / SHP / GeoJSON / ZIP）').setInputFiles({name:'new.geojson',mimeType:'application/geo+json',buffer:Buffer.from(JSON.stringify(vector.geojson))})
    await page.getByRole('button',{name:'上傳草稿',exact:true}).click()
    await page.getByText('圖資草稿已上傳，尚未發佈。',{exact:true}).waitFor()
    const changed=page.locator('section.wm-section').filter({has:page.getByRole('heading',{name:'道路北段校正',exact:true})})
    await changed.getByRole('button',{name:'編輯',exact:true}).click()
    await page.getByLabel('圖資變更原因').fill('道路資料更新')
    page.once('dialog',dialog=>dialog.accept())
    await page.getByRole('button',{name:'發佈圖資',exact:true}).click()
    await page.getByText('圖資已發佈。',{exact:true}).waitFor()
    await changed.getByRole('button',{name:'預覽',exact:true}).click()
    await page.locator('.wm-map .leaflet-overlay-pane path').waitFor()
    assert.ok(await page.locator('.wm-map .leaflet-overlay-pane path').getAttribute('d'))
    await page.locator('.wm-map').scrollIntoViewIfNeeded()
    await page.screenshot({path:join(output,'preview-desktop.png')})
    await page.getByRole('button',{name:'關閉預覽'}).click()
    const raster=page.locator('section.wm-section').filter({has:page.getByRole('heading',{name:'雨區TIFF',exact:true})})
    await raster.getByRole('button',{name:'預覽',exact:true}).click()
    await page.waitForFunction(()=>Array.from(document.querySelectorAll('.wm-map img.leaflet-tile')).some(img=>img.complete&&img.naturalWidth>0))
    await page.screenshot({path:join(output,'raster-preview-desktop.png')})
    await page.getByRole('button',{name:'關閉預覽'}).click()
    const downloadPromise=page.waitForEvent('download')
    await changed.getByRole('button',{name:'下載原檔：道路北段校正'}).click()
    assert.equal((await downloadPromise).suggestedFilename(),'originals.geojson')
    await changed.getByRole('button',{name:'版本',exact:true}).click()
    await page.getByLabel('回復原因',{exact:true}).fill('核對原始版本')
    page.once('dialog',dialog=>dialog.accept())
    await page.getByRole('button',{name:'回復',exact:true}).click()
    await page.getByText('已建立圖資回復版本。',{exact:true}).waitFor()
    await changed.getByRole('button',{name:'編輯',exact:true}).click()
    page.once('dialog',dialog=>dialog.accept())
    await page.getByRole('button',{name:'停用',exact:true}).click()
    await page.getByText('圖資已停用。',{exact:true}).waitFor()
    await changed.getByRole('button',{name:'編輯',exact:true}).click()
    await page.getByLabel('圖資變更原因').fill('恢復道路')
    page.once('dialog',dialog=>dialog.accept())
    await page.getByRole('button',{name:'恢復並發佈',exact:true}).click()
    await page.getByText('圖資已發佈。',{exact:true}).waitFor()
    await page.getByRole('button',{name:'匯入圖資',exact:true}).click()
    await page.getByLabel('圖資名稱',{exact:true}).fill('護岸SHP')
    await page.getByLabel('圖資檔案（KML / TIFF / SHP / GeoJSON / ZIP）').setInputFiles(['shp','shx','dbf','prj'].map(ext=>({name:`bank.${ext}`,mimeType:'application/octet-stream',buffer:Buffer.from('fixture original bytes')})))
    await page.getByRole('button',{name:'上傳草稿',exact:true}).click()
    await page.getByRole('heading',{name:'護岸SHP',exact:true}).waitFor()
    for(const role of ['editor','viewer']){
      await page.evaluate(role=>{window.state.role=role;window.mountPanel()},role)
      await page.getByText('草稿修訂 3',{exact:false}).waitFor()
      assert.equal(await page.getByRole('button',{name:'發佈',exact:true}).count(),0)
      if(role==='viewer'){
        assert.equal(await page.getByRole('button',{name:'儲存草稿',exact:true}).count(),0)
        assert.equal(await page.getByLabel('啟用雨量規則').isDisabled(),true)
        await page.getByRole('tab',{name:'常駐圖資'}).click()
        assert.equal(await page.getByRole('button',{name:'編輯',exact:true}).count(),0)
        assert.equal(await page.getByRole('button',{name:'以此建立新版'}).count(),0)
      }
    }
    await page.evaluate(()=>{window.state.role='admin';window.mountPanel()})
    await page.getByRole('button',{name:'歷史試算',exact:true}).waitFor()
    for(const width of [320,390,768,1440])for(const dark of [false,true]){
      await page.setViewportSize({width,height:900});await page.evaluate(dark=>window.state.isDarkMode=dark,dark)
      for(const name of ['警戒規則','API介接','常駐圖資']){
        await page.getByRole('tab',{name,exact:true}).click()
        const overflow=await page.locator('dialog').evaluate(el=>({scroll:el.scrollWidth,client:el.clientWidth,body:el.querySelector('.wm-body').scrollWidth,bodyClient:el.querySelector('.wm-body').clientWidth}))
        assert.ok(overflow.scroll<=overflow.client+1&&overflow.body<=overflow.bodyClient+1,JSON.stringify({width,dark,name,overflow}))
        await page.screenshot({path:join(output,`${width}-${dark?'dark':'light'}-${name}.png`)})
      }
    }
    await page.getByRole('tab',{name:'警戒規則',exact:true}).click()
    await page.getByLabel('變更原因',{exact:true}).fill('離開保護')
    page.once('dialog',dialog=>dialog.dismiss())
    await page.getByRole('button',{name:'關閉地區警戒管理'}).click()
    assert.equal(await page.getByLabel('變更原因',{exact:true}).inputValue(),'離開保護')
    assert.equal(await page.evaluate(()=>window.events.includes('close')),false)
    page.once('dialog',dialog=>dialog.dismiss())
    await page.evaluate(()=>{window.state.regionId='b';window.state.regionCode='B'})
    await page.getByRole('alert').filter({hasText:'原草稿已保留'}).waitFor()
    assert.equal(await page.getByLabel('變更原因',{exact:true}).inputValue(),'離開保護')
    assert.equal(upstream.length,0)
    assert.deepEqual(errors,[])
    assert.ok(requests.every(r=>r.headers.authorization==='Bearer fixture-account'))
    assert.equal(requests.filter(r=>r.path==='/sources/rainfall/test').length,1)
    assert.ok(requests.some(r=>r.path==='/trial'&&!Object.hasOwn(r.body,'samples')))
    t.diagnostic(`Screenshots: ${output}`)
  } catch(error) {
    t.diagnostic(JSON.stringify({errors,requests:requests.map(r=>[r.path,r.method])}))
    if(page){t.diagnostic(await page.locator('body').innerText());await page.screenshot({path:join(output,'failure.png')})}
    t.diagnostic(`Failure screenshot: ${output}`)
    throw error
  } finally {await browser?.close();await server.close()}
})
