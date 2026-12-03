import assert from 'node:assert/strict'
import { test, afterEach } from 'node:test'
import { loadSource } from './load-source.js'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch; delete globalThis.__attachmentPrivateCalls })
const load = () => loadSource('src/services/gisAttachmentApi.js', {}, undefined, {
  '@/utils/urls.js': `export const apiUrl = p => '/api' + p;
    export const fetchWithAccount = (url, options) => { (globalThis.__attachmentPrivateCalls ||= []).push(url); return fetch(url, options) }`
})
const target = { projectId: 'project', layerId: 'layer/1', featureId: 'stable/id' }
const response = data => new Response(JSON.stringify({ success: true, data }), { headers: { 'Content-Type': 'application/json' } })

test('public reads use header only, omit account credentials, and retain stable feature identity', async () => {
  const { gisAttachmentApi: api } = await load()
  const calls = []
  globalThis.fetch = async (url, options) => { calls.push({ url, options }); return response({ attachments: [] }) }
  await api.list({ ...target, shareToken: 'private-share-secret' })
  assert.equal(calls[0].url, '/api/shared-project/gis/layers/layer%2F1/attachments?featureId=stable%2Fid')
  assert.equal(calls[0].options.headers['X-Share-Token'], 'private-share-secret')
  assert.equal(calls[0].options.credentials, 'omit')
  assert.equal(calls[0].options.cache, 'no-store')
  assert.equal(globalThis.__attachmentPrivateCalls, undefined)
  assert.equal(JSON.stringify(calls[0].url).includes('secret'), false)
  for (const action of [() => api.file({ ...target, shareToken: 's' }, { id: 1, kind: 'chart' }),
    () => api.upload({ ...target, shareToken: 's' }, {}),
    () => api.update({ ...target, shareToken: 's' }, { id: 1 }, {}),
    () => api.remove({ ...target, shareToken: 's' }, { id: 1 })]) await assert.rejects(action, /唯讀|下載/)
  assert.equal(calls.length, 1)
})

test('private chart edit sends persisted revision/config only, never original CSV', async () => {
  const { gisAttachmentApi: api } = await load()
  let call
  globalThis.fetch = async (url, options) => { call = { url, options }; return response({ id: 'a' }) }
  const config = { xColumn: 'day', yColumns: ['height'], xType: 'datetime', timeFormat: 'YYYYMMDD', unit: 'mm' }
  const controller = new AbortController()
  await api.update(target, { id: 'a', revision: 7 }, { name: '測站', description: '位移', config }, controller.signal)
  assert.match(call.url, /\/gis\/project\/layers\/layer%2F1\/attachments\/a\?featureId=stable%2Fid$/)
  assert.equal(call.options.method, 'PATCH')
  assert.equal(call.options.signal, controller.signal)
  assert.deepEqual(JSON.parse(call.options.body), { revision: 7, name: '測站', description: '位移', config })
  assert.equal(globalThis.__attachmentPrivateCalls.length, 1)
})

test('multipart upload supports layer and feature targets without setting a multipart boundary', async () => {
  const { gisAttachmentApi: api } = await load()
  const calls = []
  globalThis.fetch = async (url, options) => { calls.push({ url, options }); return response({ id: 1 }) }
  const file = new File(['x,y\n1,2'], 'sample.csv', { type: 'text/csv' })
  const config = { xColumn: 'x', yColumns: ['y'], xType: 'number', timeFormat: 'auto', unit: '' }
  await api.upload({ ...target, featureId: null }, { file, kind: 'chart', name: 'A', description: '', config })
  assert.equal(calls[0].options.body.get('featureId'), null)
  assert.equal(calls[0].url.includes('?'), false)
  assert.equal(calls[0].options.body.get('file').name, 'sample.csv')
  assert.deepEqual(JSON.parse(calls[0].options.body.get('config')), config)
  assert.equal(calls[0].options.body.get('kind'), 'chart')
  assert.equal(calls[0].options.headers?.['Content-Type'], undefined)
  await api.upload(target, { file, kind: 'chart', name: 'A', description: '', config })
  assert.equal(calls[1].options.body.get('featureId'), 'stable/id')
})

test('API descriptors retain outward chart/photo kinds', async () => {
  const { gisAttachmentApi: api } = await load()
  globalThis.fetch = async () => response({ attachments: [{ id: 'a', kind: 'chart' }, { id: 'b', kind: 'photo' }] })
  assert.deepEqual((await api.list(target)).attachments.map(item => item.kind), ['chart', 'photo'])
})

test('CSV preview uses real PapaParse quoting, BOM and blank line handling with untouched missing cells', async () => {
  const { parseAttachmentCSV } = await load()
  const parsed = await parseAttachmentCSV(new File(['\uFEFFtime,"sensor,a",b\r\n20261201,"3.2",\r\n\r\n20261202,,0'], 'a.csv'))
  assert.deepEqual(parsed.headers, ['time', 'sensor,a', 'b'])
  assert.equal(parsed.rowCount, 2)
  assert.deepEqual(parsed.rows[0], ['20261201', '3.2', ''])
  assert.deepEqual(parsed.rows[1], ['20261202', '', '0'])
})

test('CSV bounds reject oversized files, >50000 rows, >64 columns and duplicate headers', async () => {
  const { parseAttachmentCSV } = await load()
  await assert.rejects(() => parseAttachmentCSV({ name: 'big.csv', size: 10 * 1024 * 1024 + 1 }), /10 MiB/)
  await assert.rejects(() => parseAttachmentCSV(new File(['x,y\n' + '1,2\n'.repeat(50001)], 'a.csv')), /50000/)
  await assert.rejects(() => parseAttachmentCSV(new File([Array.from({ length: 65 }, (_, i) => `h${i}`).join(',') + '\n1'], 'a.csv')), /64/)
  await assert.rejects(() => parseAttachmentCSV(new File(['x,x\n1,2'], 'a.csv')), /重複/)
  await assert.rejects(() => parseAttachmentCSV(new File(['x,y\n"unfinished,2'], 'a.csv')), /CSV/)
  await assert.rejects(() => parseAttachmentCSV(new File(['x,y\n1,2,3'], 'a.csv')), /欄/)
})

test('configuration is explicit, strict, limited to six series and preserves empty unit', async () => {
  const { validateAttachmentConfig } = await load()
  const config = { xColumn: 'date', yColumns: ['value'], xType: 'datetime', timeFormat: 'YYYY/MM/DD', unit: '' }
  assert.deepEqual(validateAttachmentConfig(config, ['date', 'value']), config)
  for (const patch of [{ xType: 'date' }, { timeFormat: 'guess' }, { yColumns: [] }, { yColumns: ['bad'] },
    { yColumns: ['value', 'value'] }, { yColumns: ['date'] }, { yColumns: Array(7).fill('value') }]) {
    assert.throws(() => validateAttachmentConfig({ ...config, ...patch }, ['date', 'value']))
  }
})

test('failed requests preserve backend status/message; pre-aborted preview stops', async () => {
  const { gisAttachmentApi: api, parseAttachmentCSV } = await load()
  globalThis.fetch = async () => new Response(JSON.stringify({ message: '版本衝突' }), { status: 409 })
  await assert.rejects(() => api.list(target), error => error.status === 409 && error.message === '版本衝突')
  const controller = new AbortController(); controller.abort()
  await assert.rejects(() => parseAttachmentCSV(new File(['x,y\n1,2'], 'a.csv'), controller.signal), { name: 'AbortError' })
})
