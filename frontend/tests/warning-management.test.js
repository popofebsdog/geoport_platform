import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { parse, compileTemplate } from '@vue/compiler-sfc'
import { loadSource } from './load-source.js'

const helper = 'src/services/warningManagementApi.js'
const panel = 'src/components/warning/RegionManagePanel.vue'
async function setup(overrides = {}, api = {}) {
  globalThis.__warningAPI = api
  globalThis.__warningHelpers = await loadSource(helper)
  const { default: component } = await loadSource(panel, {}, undefined, {
    '@/services/warningManagementApi.js': `export const { createDefaultWarningConfig, validateWarningConfig, importRainfallDraft, warningPermissions, managementError } = globalThis.__warningHelpers; export const warningManagementApi = new Proxy({}, { get:(_,key)=>(...args)=>globalThis.__warningAPI[key](...args) });`
  })
  const events = []
  const vm = { ...component.data(), regionId:'a', regionCode:'A', regionName:'地區甲', isDarkMode:undefined,
    injectedDark:false, injectedCanEdit:true, currentUser:{role:'admin'}, ...overrides,
    $refs:{}, $emit:(...args)=>events.push(args), $nextTick:async()=>{} }
  for (const [key, fn] of Object.entries(component.methods)) vm[key] = fn.bind(vm)
  for (const [key, fn] of Object.entries(component.computed || {})) Object.defineProperty(vm,key,{get:fn.bind(vm)})
  return { vm, component, events }
}

test('disabled default draft has no professionally assumed thresholds; all kinds present', async () => {
  const { createDefaultWarningConfig, validateWarningConfig } = await loadSource(helper)
  const config = createDefaultWarningConfig()
  assert.deepEqual(Object.keys(config.rules).sort(), ['earthquake','microseismic','rainfall'])
  assert.equal(config.rules.rainfall.enabled, false)
  assert.equal(config.rules.rainfall.yellow, null)
  assert.equal(config.rules.earthquake.red, null)
  assert.deepEqual(validateWarningConfig(config), [])
  const another = createDefaultWarningConfig(); another.rules.microseismic.warningTypes.push('warning')
  assert.deepEqual(config.rules.microseismic.warningTypes, [])
})

test('validation rejects thresholds, time bounds, credentials in URL and unsupported credential references', async () => {
  const { createDefaultWarningConfig, validateWarningConfig } = await loadSource(helper)
  const config = createDefaultWarningConfig()
  Object.assign(config.rules.rainfall, {enabled:true, yellow:4, red:4, windowHours:169, triggerSeconds:-1})
  Object.assign(config.sources.rainfall, {enabled:true,endpoint:'https://user:secret@example.test/api?token=secret',credentialEnv:'AWS_SECRET',staleSeconds:1})
  assert.ok(validateWarningConfig(config).length >= 5)
  Object.assign(config.rules.rainfall, {red:5,windowHours:24,triggerSeconds:0})
  Object.assign(config.sources.rainfall, {endpoint:'https://example.test/',credentialEnv:'WARNING_SOURCE_TOKEN_RAIN',staleSeconds:1200})
  assert.deepEqual(validateWarningConfig(config), [])
  config.rules.rainfall.yellow = ''
  assert.ok(validateWarningConfig(config).length)
})

test('source status uses top-level observedAt without confusing fetch time',async()=>{
  const {default:component}=await loadSource('src/components/warning/WarningSourcesTab.vue')
  assert.equal(component.methods.observationTime({observedAt:'2026-12-02',fetchedAt:'2026-12-03'}),'2026-12-02')
  assert.equal(component.methods.observationTime({fetchedAt:'2026-12-03'}),'尚無紀錄')
})

test('preview cleanup revokes raster URLs and removes the Leaflet instance',async()=>{
  const {vm}=await setupLayers()
  const revoked=[];const previous=URL.revokeObjectURL;let removed=0
  URL.revokeObjectURL=value=>revoked.push(value)
  vm.tileURLs=new Set(['blob:a','blob:b']);vm.map={remove:()=>removed++};vm.previewController=new AbortController()
  try{vm.closePreview()}finally{URL.revokeObjectURL=previous}
  assert.deepEqual(revoked,['blob:a','blob:b']);assert.equal(removed,1);assert.equal(vm.previewController.signal.aborted,true)
})

test('API encodes identities, unwraps responses, retains revisions, multipart originals and account boundary',async t=>{
  const previous={window:globalThis.window,localStorage:globalThis.localStorage}
  globalThis.window={location:{origin:'https://app.example.test'}};globalThis.localStorage={getItem:()=> 'account-token'}
  t.after(()=>Object.assign(globalThis,previous))
  const calls=[]
  t.mock.method(globalThis,'fetch',async(url,options)=>{calls.push({url,options});return {ok:true,json:async()=>({success:true,data:{revision:8}})}})
  const {warningManagementApi:api}=await loadSource(helper,{VITE_API_URL:'https://api.example.test/gateway/api'})
  assert.deepEqual(await api.saveSettings('a/b',7,{rules:{}},'原因'),{revision:8})
  assert.equal(calls[0].url,'https://api.example.test/gateway/api/warning-management/regions/a%2Fb/settings')
  assert.deepEqual(JSON.parse(calls[0].options.body),{revision:7,config:{rules:{}},reason:'原因'})
  assert.equal(calls[0].options.headers.get('Authorization'),'Bearer account-token')
  const file=new File(['original bytes'],'survey.shp')
  await api.importLayer('r',[file],{name:'測試',purpose:'road'})
  assert.equal(await calls[1].options.body.get('files[]').text(),'original bytes')
  assert.equal(calls[1].options.headers.has('Content-Type'),false)
  await api.disableLayer('r','l/x',9)
  assert.equal(calls[2].options.method,'DELETE')
  assert.deepEqual(JSON.parse(calls[2].options.body),{revision:9})
  await api.trial('r',1,{})
  assert.equal(Object.hasOwn(JSON.parse(calls[3].options.body),'samples'),false)
})

test('private original download preserves Content-Disposition filename and never follows user URLs',async t=>{
  const previous={window:globalThis.window,localStorage:globalThis.localStorage}
  globalThis.window={location:{origin:'https://app.example.test'}};globalThis.localStorage={getItem:()=>null}
  t.after(()=>Object.assign(globalThis,previous))
  const headers=new Headers({'Content-Disposition':"attachment; filename=originals.zip; filename*=UTF-8''%E9%81%93%E8%B7%AF.zip"})
  t.mock.method(globalThis,'fetch',async()=>({ok:true,headers,blob:async()=>new Blob(['zip original'])}))
  const {warningManagementApi:api}=await loadSource(helper)
  const result=await api.downloadLayer('r','l')
  assert.equal(result.filename,'道路.zip')
  assert.equal(await result.blob.text(),'zip original')
})

test('endpoint validation matches fixed adapter base origin, never a credential-bearing query or script',async()=>{
  const {createDefaultWarningConfig,validateWarningConfig}=await loadSource(helper)
  const config=createDefaultWarningConfig()
  config.sources.rainfall.endpoint='https://example.test/rain'
  assert.ok(validateWarningConfig(config).length)
  config.sources.rainfall.endpoint='https://example.test/?station=1'
  assert.ok(validateWarningConfig(config).length)
})

test('published update notification survives refreshing version history',async()=>{
  const {vm,events}=await setup({}, {publish:async()=>({revision:2,draft:vm.draft,published:vm.draft,publishedVersion:1}),versions:async()=>({versions:[]})})
  vm.targetId='a';vm.loaded=true;vm.baseline=JSON.stringify(vm.draft);vm.trialSignature=vm.baseline;vm.reason='核定'
  const old=globalThis.confirm;globalThis.confirm=()=>true
  try {await vm.publishSettings()}finally{globalThis.confirm=old}
  assert.equal(vm.notice,'設定已正式發佈。')
  assert.equal(events[0][0],'settings-updated')
})

test('legacy browser rain import changes only an explicit draft and never removes storage', async () => {
  const { createDefaultWarningConfig, importRainfallDraft } = await loadSource(helper)
  const original = createDefaultWarningConfig()
  const draft = importRainfallDraft(original, {yellow:12,red:28})
  assert.equal(draft.rules.rainfall.yellow,12)
  assert.equal(draft.rules.rainfall.enabled,false)
  assert.equal(original.rules.rainfall.yellow,null)
  assert.throws(()=>importRainfallDraft(original,{yellow:30,red:10}))
})

test('permission requires BOTH injected edit ability and account role; only admin publishes', async () => {
  const { warningPermissions } = await loadSource(helper)
  assert.deepEqual(warningPermissions(true,{role:'viewer'}),{edit:false,publish:false})
  assert.deepEqual(warningPermissions(false,{role:'admin'}),{edit:false,publish:false})
  assert.deepEqual(warningPermissions(true,{role:'editor'}),{edit:true,publish:false})
  assert.deepEqual(warningPermissions(true,{role:'admin'}),{edit:true,publish:true})
})

test('settings conflict keeps form, reason and old revision; success emits update', async () => {
  const { vm, events } = await setup({}, {saveSettings:async()=>{throw Object.assign(new Error('conflict'),{status:409})}})
  vm.targetId='a'; vm.loaded=true; vm.revision=3; vm.baseline=JSON.stringify(vm.draft)
  vm.draft.rules.rainfall.yellow=3; vm.reason='現地校正'
  await vm.saveSettings()
  assert.equal(vm.draft.rules.rainfall.yellow,3)
  assert.equal(vm.revision,3)
  assert.equal(vm.reason,'現地校正')
  assert.match(vm.error,/衝突/)
  assert.equal(events.length,0)
  globalThis.__warningAPI.saveSettings=async()=>({revision:4,draft:vm.draft,published:null,publishedVersion:0})
  await vm.saveSettings()
  assert.equal(vm.revision,4)
  assert.equal(vm.dirty,false)
  assert.equal(events[0][0],'settings-updated')
})

test('late settings cannot replace current region; abort handles unmount', async () => {
  const pending=[]
  const { vm, component } = await setup({}, {
    getSettings:(id,signal)=>new Promise(resolve=>pending.push({id,signal,resolve})),
    versions:async()=>({versions:[]}), monitoring:async()=>({sources:{}})
  })
  const first=vm.loadRegion(); vm.regionId='b'; const second=vm.loadRegion()
  assert.equal(pending[0].signal.aborted,true)
  pending[1].resolve({revision:8,draft:vm.draft,published:null,publishedVersion:0}); await second
  pending[0].resolve({revision:1,draft:vm.draft,published:null,publishedVersion:0}); await first
  assert.equal(vm.revision,8)
  component.beforeUnmount.call(vm)
  assert.equal(pending[1].signal.aborted,true)
})

test('discard guard covers reason, unsaved layers and busy operations', async () => {
  const { vm, component } = await setup()
  assert.ok(component.expose.includes('confirmDiscard'))
  vm.reason='未儲存'; vm.baseline=JSON.stringify(vm.draft)
  const previous=globalThis.confirm
  try {
    globalThis.confirm=()=>false
    assert.equal(vm.confirmDiscard(),false)
    assert.equal(vm.reason,'未儲存')
    globalThis.confirm=()=>true
    vm.busy=true; assert.equal(vm.confirmDiscard(),false)
    vm.busy=false; assert.equal(vm.confirmDiscard(),true)
    assert.equal(vm.reason,'')
  } finally {globalThis.confirm=previous}
})

test('rules, sources, layers and native manager templates compile', async () => {
  for (const name of ['RegionManagePanel','WarningRulesTab','WarningSourcesTab','WarningLayersTab']) {
    const source=await readFile(new URL(`../src/components/warning/${name}.vue`,import.meta.url),'utf8')
    const {descriptor,errors}=parse(source)
    assert.deepEqual(errors,[])
    assert.deepEqual(compileTemplate({source:descriptor.template.content,filename:name,id:name}).errors,[])
    assert.doesNotMatch(source,/v-html|autocomplete="on"|localStorage\.(setItem|removeItem)/)
    if (name==='RegionManagePanel') {
      assert.match(source,/<dialog/); assert.match(source,/@cancel.prevent/)
      assert.match(source,/settings-updated/); assert.match(source,/beforeunload/)
    }
    if (name==='WarningRulesTab') assert.match(source,/逐時雨量加總/)
  }
})

async function setupLayers(props = {}, methods = {}) {
  globalThis.__warningAPI=methods
  const { default: component }=await loadSource('src/components/warning/WarningLayersTab.vue',{},undefined,{
    '@/services/warningManagementApi.js': `export const managementError=e=>e.status===409?'版本衝突，內容已保留':'操作失敗，內容已保留'; export const warningManagementApi=new Proxy({},{get:(_,key)=>(...args)=>globalThis.__warningAPI[key](...args)});`
  })
  const vm={...component.data(),regionId:'a',canEdit:true,canPublish:true,...props,$refs:{},$emit:()=>{},$nextTick:async()=>{}}
  for(const [key,fn] of Object.entries(component.methods)) vm[key]=fn.bind(vm)
  for(const [key,fn] of Object.entries(component.computed||{})) Object.defineProperty(vm,key,{get:fn.bind(vm)})
  return {vm,component}
}

test('layer mutation uses original revision and editable metadata, conflict preserves style',async()=>{
  let called
  const {vm}=await setupLayers({}, {updateLayer:async(...args)=>{called=args;throw Object.assign(new Error(),{status:409})}})
  vm.targetId='a';vm.editor={id:'l',revision:9,name:'新名稱',color:'#ff0000',opacity:0.4,order:2,defaultVisible:true};vm.editorBaseline='old'
  await vm.saveStyle()
  assert.equal(called[2],9)
  assert.deepEqual(called[3],{name:'新名稱',color:'#ff0000',opacity:0.4,order:2,defaultVisible:true})
  assert.equal(vm.editor.name,'新名稱');assert.match(vm.error,/衝突/)
})

test('layer viewer cannot mutate and legacy clone never deletes the original',async()=>{
  const calls=[]
  const {vm}=await setupLayers({canEdit:false,canPublish:false},{importLayer:async(...args)=>calls.push(args),disableLayer:async()=>calls.push('disable')})
  vm.targetId='a'
  await vm.cloneLegacy({id:'legacy:x',legacyId:'x',name:'舊資料',purpose:'road'})
  assert.equal(calls.length,0)
  vm.canEdit=true
  globalThis.__warningAPI.importLayer=async(...args)=>{calls.push(args);return {id:'managed'}}
  globalThis.__warningAPI.layers=async()=>({layers:[]})
  await vm.cloneLegacy({id:'legacy:x',legacyId:'x',name:'舊資料',purpose:'road'})
  assert.deepEqual(calls[0].slice(0,3),['a',[],{legacyLayerId:'x',name:'舊資料',purpose:'road'}])
})

test('layer late list and detail requests cannot restore old region; unmount aborts scopes',async()=>{
  const pending=[]
  const {vm,component}=await setupLayers({}, {layers:(id,signal)=>new Promise(resolve=>pending.push({id,signal,resolve}))})
  const old=vm.loadLayers();vm.regionId='b';const next=vm.loadLayers()
  assert.equal(pending[0].signal.aborted,true)
  pending[1].resolve({layers:[{id:'b'}]});await next
  pending[0].resolve({layers:[{id:'a'}]});await old
  assert.deepEqual(vm.layers,[{id:'b'}])
  component.beforeUnmount.call(vm)
  assert.equal(pending[1].signal.aborted,true)
})

test('forced region change cancels child scopes but preserves unsaved layer form',async()=>{
  const {vm}=await setupLayers()
  vm.editor={id:'l',name:'尚未儲存'}
  vm.listController=new AbortController();vm.actionController=new AbortController();vm.previewController=new AbortController()
  vm.cancelRequests()
  assert.equal(vm.listController.signal.aborted,true)
  assert.equal(vm.actionController.signal.aborted,true)
  assert.equal(vm.previewController.signal.aborted,true)
  assert.equal(vm.editor.name,'尚未儲存')
})

test('unexpected region switch with discard veto retains original target and blocks mutations',async()=>{
  const {vm}=await setup()
  vm.loaded=true;vm.targetId='a';vm.baseline=JSON.stringify(vm.draft);vm.draft.rules.rainfall.yellow=5;vm.regionId='b'
  let cancelled=0;vm.$refs.layers={cancelRequests:()=>{cancelled++},hasPending:()=>false}
  const old=globalThis.confirm;globalThis.confirm=()=>false
  try{await vm.switchRegion()}finally{globalThis.confirm=old}
  assert.equal(vm.stale,true);assert.equal(vm.targetId,'a');assert.equal(vm.draft.rules.rainfall.yellow,5);assert.equal(cancelled,1)
})

test('returning to retained original region resumes the draft instead of silently reloading it',async()=>{
  const {vm}=await setup()
  vm.loaded=true;vm.stale=true;vm.targetId='a';vm.regionId='a';vm.baseline=JSON.stringify(vm.draft);vm.draft.rules.rainfall.yellow=5
  vm.loadRegion=async()=>{throw new Error('Retained draft must not be reloaded')}
  await vm.switchRegion()
  assert.equal(vm.stale,false);assert.equal(vm.draft.rules.rainfall.yellow,5);assert.equal(vm.controller.signal.aborted,false)
})
