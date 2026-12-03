import { test, expect } from '@jest/globals';
import { createGISAssistantService } from '../src/services/gisAssistantService.js';
import { readVectorAttributes } from '../src/services/rustgisEngine.js';

const live = process.env.GIS_AI_LIVE === '1' ? test : test.skip;
live('installed local Ollama model queries actual native schema/statistics without changing the source', async () => {
  const projectId = '11111111-1111-4111-8111-111111111111', id = '22222222-2222-4222-8222-222222222222';
  const layer = { id, name: '測站', kind: 'vector', revision: 1, geojson: { type: 'FeatureCollection', features: [1, 2, 3].map(value => ({
    type: 'Feature', properties: { value }, geometry: { type: 'Point', coordinates: [121, 24] }
  })) } };
  const before = JSON.stringify(layer), reads = [];
  const service = createGISAssistantService({ nativeRead: async (...args) => {
    const result = await readVectorAttributes(...args); reads.push({ options: args[1], result }); return result;
  }, workspace: { assertProject: async () => ({ name: '測試專案' }), listWorkspace: async () => ({ layers: [layer] }), getLayer: async () => layer } });
  expect(await service.status(projectId)).toMatchObject({ available: true, provider: 'Ollama', readOnly: true });
  const result = await service.chat(projectId, { selectedLayerId: id, messages: [{ role: 'user', content: '請查詢測站圖層 value 欄位的平均值，並列出總筆數。' }] });
  expect(reads.find(read => read.options.operation === 'statistics')?.result).toMatchObject({ mean: 2, count: 3 });
  expect(result.sources.some(source => source.tool === 'column_statistics')).toBe(true);
  expect(result.answer).toMatch(/2/); expect(result.answer).toMatch(/3/);
  expect(JSON.stringify(layer)).toBe(before);
}, 180000);
