import { jest, test, expect, afterAll } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-report-evidence-'));
const calls = [];
jest.unstable_mockModule('../src/services/projectSnapshotService.js', () => ({
  resolvePublicationAsset: async (_kind, _projectId, collection, id) => {
    calls.push([collection, id]);
    return { path: path.join(directory, `${collection}.jpg`), size: 1000 };
  }
}));
afterAll(() => fs.rm(directory, { recursive: true, force: true }));
const { loadReportPhotos, renderProjectReport } = await import('../src/services/projectReportService.js');

test('real image loading and PDF rendering keep photos with matching IDs in different collections distinct', async () => {
  for (const [collection, width, background] of [['media', 40, '#d43428'], ['featurePhotos', 80, '#19962b']]) {
    await sharp({ create: { width, height: 40, channels: 3, background } }).jpeg().toFile(path.join(directory, `${collection}.jpg`));
  }
  const snapshot = { kind: 'disaster', project: { id: 'fixture', name: '測試調查報告' }, generatedAt: '2026-12-03T00:00:00Z',
    children: [], records: [], points: [], layers: [], files: [], warnings: [],
    gisLayers: [{ id: 'layer', name: '圖層', kind: 'vector', featureCount: 1, features: [
      { type: 'Feature', properties: { ProfileId: '0', __geoport_label: '測試標籤' }, geometry: null }
    ] }], media: ['media', 'featurePhotos'].map(collection => ({ id: 'same', collection, fileId: 'layer', featureId: '0',
      mimeType: 'image/jpeg', name: collection, description: `敘述 ${collection}` })) };
  const loaded = await loadReportPhotos(snapshot);
  expect(loaded.warnings).toEqual([]);
  expect(calls).toEqual(expect.arrayContaining([['featurePhotos', 'same'], ['media', 'same']]));
  expect(loaded.photos.find(photo => photo.collection === 'featurePhotos').width).toBe(80);
  expect(loaded.photos.find(photo => photo.collection === 'media').width).toBe(40);
  const pdf = await renderProjectReport(snapshot, 'pdf', { photos: loaded.photos, mapRenderer: async () => null });
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  expect(pdf.toString('latin1').match(/\/Subtype \/Image\b/g).length).toBeGreaterThanOrEqual(2);
});
