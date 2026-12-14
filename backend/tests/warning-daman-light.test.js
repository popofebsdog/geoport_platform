import { expect, jest, test } from '@jest/globals';
import { sequelize } from '../src/config/database.js';
import { PublicationAlert } from '../src/models/PublicationRecords.js';
import { WarningRegion } from '../src/models/WarningRegionLayer.js';
import { createDamanTrafficLight, readDamanPageColor } from '../src/services/warningDamanLight.js';

const origin = 'http://140.113.21.54';
const pageUrl = origin + '/GeoSlop/trafficlight.html';
const flagUrl = origin + '/GeoSlop/a_flag.json';
const regionId = '11111111-1111-4111-8111-111111111111';
const lightId = '22222222-2222-4222-8222-222222222222';
const colors = ['red', 'yellow', 'green'];
const lampPage = (...active) => `<h3>台7線49.7K大曼段</h3>
  <div class="trafficLight">${colors.map(color => `<span class="${color}"></span>`).join('')}</div>
  <style>${colors.map(color => `.${color} { animation-name: ${color}; }
  @keyframes ${color} { 0% { background-color: gray; } 100% { background-color: ${active.includes(color) ? color : 'gray'}; } }`).join('\n')}</style>`;
const flags = '[{"Name":"DAMANALARM","RoadName":"T7","RoadCode":"49.7k","Measurements":[{"Name":"FLAG","TimeStamp":"2026-12-10T11-32-42+08:00","Value":000}]}]';
const allowed = { code: '台7線', published: { sources: { microseismic: { enabled: true, endpoint: origin } } } };

function fixture(options = {}) {
  const get = jest.fn(async url => url === pageUrl
    ? { data: lampPage('yellow'), headers: { 'content-type': 'text/html; charset=utf-8' } }
    : { data: flags, headers: { 'content-type': 'application/json' } });
  const loadRegion = jest.fn(async () => allowed);
  const loadLight = jest.fn(async () => lightId);
  const saveBinding = jest.fn(async (_region, lightId, sourceUrl) => ({ lightId, sourceUrl }));
  const createHttpClient = jest.fn(async () => ({ get }));
  const service = createDamanTrafficLight({ loadRegion, loadLight, saveBinding, sourceClient: { createHttpClient }, ...options });
  return { service, get, loadRegion, loadLight, saveBinding, createHttpClient };
}

test.each(colors)('delivers the original %s lamp without inferring a level from FLAG', color => {
  expect(readDamanPageColor(lampPage(color))).toBe(color);
});

test('invalid or ambiguous pages are unconfirmed', () => {
  expect(readDamanPageColor(lampPage('red', 'green'))).toBeNull();
  expect(readDamanPageColor(lampPage())).toBeNull();
  expect(readDamanPageColor(lampPage('green').replace('台7線49.7K', '台8線49.7K'))).toBeNull();
  expect(readDamanPageColor(`<script type="text/plain">${lampPage('green')}</script>`)).toBeNull();
});

test('a saved link shares fixed upstream reads and keeps historical data time', async () => {
  let now = Date.parse('2026-12-14T03:00:00Z');
  const { service, get, createHttpClient } = fixture({ now: () => now });
  const reading = { color: 'yellow', observedAt: '2026-12-10T03:32:42.000Z', lightId };
  await expect(Promise.all([service.trafficLight(regionId), service.trafficLight(regionId)])).resolves.toEqual([reading, reading]);
  expect(get.mock.calls.map(([url]) => url)).toEqual([pageUrl, flagUrl]);
  expect(createHttpClient).toHaveBeenCalledWith({ endpoint: origin }, expect.any(AbortSignal));

  now += 60000;
  get.mockRejectedValue(new Error('offline'));
  await expect(service.trafficLight(regionId)).resolves.toEqual({ color: null, observedAt: null, lightId });
});

test('without a single saved link or published source there is no upstream request', async () => {
  const { service, loadRegion, loadLight, createHttpClient } = fixture();
  loadLight.mockResolvedValueOnce(null);
  await expect(service.trafficLight(regionId)).resolves.toBeNull();
  loadRegion.mockResolvedValueOnce({ ...allowed, published: null });
  await expect(service.trafficLight(regionId)).rejects.toMatchObject({ status: 404 });
  loadRegion.mockResolvedValueOnce({ ...allowed, code: '台8線' });
  await expect(service.trafficLight(regionId)).rejects.toMatchObject({ status: 404 });
  expect(createHttpClient).not.toHaveBeenCalled();
});

test('editing a light only accepts the fixed source and does not read or change a warning rule', async () => {
  const { service, saveBinding, createHttpClient } = fixture();
  await expect(service.bindTrafficLight(regionId, lightId, 'https://example.test/other-source')).rejects.toMatchObject({ status: 400 });
  expect(saveBinding).not.toHaveBeenCalled();
  await expect(service.bindTrafficLight(regionId, lightId, pageUrl)).resolves.toEqual({ lightId, sourceUrl: pageUrl });
  await expect(service.unbindTrafficLight(regionId, lightId)).resolves.toEqual({ lightId, sourceUrl: null });
  expect(saveBinding.mock.calls).toEqual([[regionId, lightId, pageUrl], [regionId, lightId, null]]);
  expect(createHttpClient).not.toHaveBeenCalled();
});

test('linking preserves light metadata and stored level and rejects a second linked light', async () => {
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const light = { metadata: { note: 'keep' }, current_level: 'green', update: jest.fn() };
  const dbTransaction = jest.spyOn(sequelize, 'transaction').mockImplementation(async callback => callback(transaction));
  const region = jest.spyOn(WarningRegion, 'findOne').mockResolvedValue({ region_id: regionId });
  const row = jest.spyOn(PublicationAlert, 'findOne').mockResolvedValue(light);
  const links = jest.spyOn(PublicationAlert, 'findAll').mockResolvedValue([]);
  try {
    const service = createDamanTrafficLight({ loadRegion: async () => allowed });
    await expect(service.bindTrafficLight(regionId, lightId, pageUrl)).resolves.toEqual({ lightId, sourceUrl: pageUrl });
    expect(region).toHaveBeenCalledWith(expect.objectContaining({ transaction, lock: 'UPDATE' }));
    expect(row).toHaveBeenCalledWith(expect.objectContaining({ where: { region_id: regionId, light_id: lightId, deleted_at: null } }));
    expect(light.update).toHaveBeenCalledWith({ metadata: { note: 'keep', externalLight: { provider: 'collab-daman', sourceUrl: pageUrl } } }, { transaction });
    expect(light.current_level).toBe('green');

    links.mockResolvedValue([{ light_id: regionId }]);
    await expect(service.bindTrafficLight(regionId, lightId, pageUrl)).rejects.toMatchObject({ status: 409 });
    expect(light.update).toHaveBeenCalledTimes(1);
  } finally {
    for (const stub of [dbTransaction, region, row, links]) stub.mockRestore();
  }
});
