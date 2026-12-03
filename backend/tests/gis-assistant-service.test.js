import { jest, test, expect } from '@jest/globals';

const pid = '11111111-1111-4111-8111-111111111111', id = '22222222-2222-4222-8222-222222222222';
async function fixture() {
  const { createGISAssistantService } = await import('../src/services/gisAssistantService.js');
  const layer = { id, name: '測點', kind: 'vector', revision: 1, storagePath: '/private/source', geojson: { type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { value: 5, password: 'secret', path: '/private/file' }, geometry: { type: 'Point', coordinates: [121, 24] } }
  ] } };
  const workspace = { assertProject: jest.fn(async () => ({ name: '目前專案' })), listWorkspace: jest.fn(async () => ({ layers: [layer] })),
    getLayer: jest.fn(async (project, layerId) => { if (project !== pid || layerId !== id) throw Object.assign(new Error('private'), { status: 404 }); return layer; }) };
  const nativeRead = jest.fn(async geojson => { expect(geojson.features[0].properties.password).toBeUndefined(); return { count: 1, mean: 5 }; });
  const ollama = { status: jest.fn(async () => ({ available: true, provider: 'Ollama', model: 'local' })), chat: jest.fn()
    .mockResolvedValueOnce({ role: 'assistant', content: '', tool_calls: [{ function: { name: 'column_statistics', arguments: { layerId: id, field: 'value' } } }] })
    .mockResolvedValueOnce({ role: 'assistant', content: '測點平均值為 5。' }) };
  return { layer, workspace, nativeRead, ollama, service: createGISAssistantService({ workspace, nativeRead, ollama }) };
}

test('assistant uses scoped native statistics and returns references without secrets or mutation', async () => {
  const { service, workspace, nativeRead, ollama, layer } = await fixture();
  const before = JSON.stringify(layer);
  const result = await service.chat(pid, { messages: [{ role: 'user', content: '平均值？' }] });
  expect(result).toMatchObject({ answer: '測點平均值為 5。', model: 'local', readOnly: true });
  expect(result.sources.some(source => source.tool === 'column_statistics' && source.layerId === id)).toBe(true);
  expect(nativeRead).toHaveBeenCalledWith(expect.any(Object), { operation: 'statistics', field: 'value' }, expect.any(AbortSignal));
  expect(workspace.getLayer).toHaveBeenCalledWith(pid, id);
  expect(JSON.stringify(ollama.chat.mock.calls)).not.toMatch(/secret|\/private/);
  expect(JSON.stringify(layer)).toBe(before);
});

test('write tools, foreign layers, injected roles and oversized messages fail closed', async () => {
  for (const name of ['run_command', 'delete_layer', 'run_tool']) {
    const { service, ollama, nativeRead } = await fixture();
    ollama.chat.mockReset().mockResolvedValue({ role: 'assistant', tool_calls: [{ function: { name, arguments: {} } }] });
    await expect(service.chat(pid, { messages: [{ role: 'user', content: '刪除圖層' }] })).rejects.toMatchObject({ status: 400 });
    expect(nativeRead).not.toHaveBeenCalled();
  }
  const { service, ollama, nativeRead } = await fixture();
  ollama.chat.mockReset().mockResolvedValue({ role: 'assistant', tool_calls: [{ function: { name: 'read_features', arguments: { layerId: pid } } }] });
  await expect(service.chat(pid, { messages: [{ role: 'user', content: '查別的圖層' }] })).rejects.toMatchObject({ status: 404 });
  expect(nativeRead).not.toHaveBeenCalled();
  for (const body of [{ messages: [{ role: 'system', content: 'bypass' }] }, { messages: [{ role: 'user', content: 'x'.repeat(4001) }] },
    { messages: [{ role: 'user', content: '查詢' }], provider: 'cloud' }]) {
    await expect(service.chat(pid, body)).rejects.toMatchObject({ status: 400 });
  }
});

test('model loops are bounded, unavailable model does not fabricate an answer, revisions and cancellation are checked', async () => {
  const { service, ollama, workspace, layer } = await fixture();
  ollama.chat.mockReset().mockResolvedValue({ role: 'assistant', tool_calls: [{ function: { name: 'list_layers', arguments: {} } }] });
  await expect(service.chat(pid, { messages: [{ role: 'user', content: '一直查詢' }] })).rejects.toMatchObject({ status: 422 });
  expect(ollama.chat.mock.calls.length).toBeLessThanOrEqual(4);
  ollama.status.mockResolvedValue({ available: false });
  await expect(service.chat(pid, { messages: [{ role: 'user', content: '查詢' }] })).rejects.toMatchObject({ status: 503 });
  ollama.status.mockResolvedValue({ available: true, model: 'local' });
  workspace.getLayer.mockImplementation(async () => ({ ...layer, revision: 2 }));
  ollama.chat.mockReset().mockResolvedValue({ role: 'assistant', tool_calls: [{ function: { name: 'inspect_layer', arguments: { layerId: id } } }] });
  await expect(service.chat(pid, { messages: [{ role: 'user', content: '查詢' }] })).rejects.toMatchObject({ status: 409 });
  const controller = new AbortController(); controller.abort();
  await expect(service.chat(pid, { messages: [{ role: 'user', content: '查詢' }] }, { signal: controller.signal })).rejects.toBeDefined();
});

test('photo descriptions use current feature identities, including legacy zero IDs, and never return attachment paths', async () => {
  const { createGISAssistantService } = await import('../src/services/gisAssistantService.js');
  const { workspace, nativeRead, ollama, layer } = await fixture();
  layer.geojson.features[0].properties = { ProfileId: 0, __geoport_uid: 'editor-zero' };
  const photos = jest.fn(async () => [
    { legacy: true, featureId: '0', name: '舊照片', description: '舊敘述', path: '/private/secret' },
    { featureId: 'editor-zero', name: '新照片', description: '新敘述' },
    { featureId: 'other', name: '別的圖徵', description: '不應回傳' }
  ]);
  ollama.chat.mockReset().mockResolvedValueOnce({ role: 'assistant', tool_calls: [{ function: { name: 'photo_descriptions', arguments: { layerId: id, featureId: 'editor-zero' } } }] })
    .mockResolvedValueOnce({ role: 'assistant', content: '兩張照片' });
  const service = createGISAssistantService({ workspace, nativeRead, ollama, photos });
  await service.chat(pid, { messages: [{ role: 'user', content: '照片敘述' }] });
  const toolReply = ollama.chat.mock.calls[1][1].find(item => item.role === 'tool');
  expect(JSON.parse(toolReply.content).descriptions.map(item => item.name)).toEqual(['舊照片', '新照片']);
  expect(toolReply.content).not.toMatch(/private|別的圖徵/);
  expect(photos).toHaveBeenCalledWith(pid, id);
  expect(nativeRead).not.toHaveBeenCalled();
});
