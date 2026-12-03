import { test, expect } from '@jest/globals';
import * as engine from '../src/services/rustgisEngine.js';

const data = { type: 'FeatureCollection', features: [1, 2, 3].map((value, index) => ({ type: 'Feature',
  properties: { ProfileId: String(index), value, name: `point-${index}` }, geometry: { type: 'Point', coordinates: [121 + index * .001, 24] } })) };

test('native read tools retain data, filter rows and compute statistics without exposing paths', async () => {
  expect(typeof engine.readVectorAttributes).toBe('function');
  const before = JSON.stringify(data);
  const info = await engine.readVectorAttributes(data, { operation: 'schema' });
  expect(info.fields).toContainEqual({ name: 'value', type: 'Long' });
  expect(info.features).toBe(3);
  const rows = await engine.readVectorAttributes(data, { operation: 'features', limit: 2, where: 'value >= 2', fields: ['name', 'value'] });
  expect(rows.matched).toBe(2);
  expect(rows.rows.map(row => row.value)).toEqual([2, 3]);
  const stats = await engine.readVectorAttributes(data, { operation: 'statistics', field: 'value' });
  expect(stats).toMatchObject({ count: 3, sum: 6, mean: 2 });
  expect(JSON.stringify(info)).not.toMatch(/geoport-ai-|source\.geojson|\/Users\//);
  expect(JSON.stringify(data)).toBe(before);
}, 30000);

test('native assistant adapter refuses arbitrary commands and invalid bounds', async () => {
  expect(typeof engine.readVectorAttributes).toBe('function');
  for (const options of [{ operation: 'run_command', command: 'project.save' }, { operation: 'features', limit: 1000 },
    { operation: 'statistics', field: '' }, { operation: 'features', path: '/etc/passwd' }]) {
    await expect(engine.readVectorAttributes(data, options)).rejects.toMatchObject({ status: 400 });
  }
});
