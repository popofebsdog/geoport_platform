import { test, expect } from '@jest/globals';

const content = await import('../src/services/projectReportContent.js').catch(() => ({}));
const empty = {
  kind: 'disaster', generatedAt: '2026-11-23T00:00:00.000Z',
  project: { id: '11111111-1111-4111-8111-111111111111', name: '測試專案' },
  children: [], points: [], records: [], media: [], files: [], layers: [], charts: null,
  counts: { 災點: 0, 影像: 0, 檔案: 0 }, warnings: [], sources: ['GeoPort 專案資料庫']
};
const build = snapshot => content.buildReportContent(snapshot);

test('report content has a versioned six-section contract, including empty sections', () => {
  expect(typeof content.buildReportContent).toBe('function');
  const report = build(empty);
  expect(report.specVersion).toBe('1.0');
  expect(report.title).toBe('事件調查紀錄報告');
  expect(report.sections.map(section => section.id)).toEqual(['basic', 'overview', 'location', 'surveys', 'monitoring', 'limitations']);
  expect(report.sections.every(section => section.title && section.paragraphs.length)).toBe(true);
  expect(report.appendix.title).toContain('紀錄與附件索引');
});
test('no records do not become no disaster, normal safety, or a cause assessment', () => {
  const report = build(empty);
  const overview = report.sections.find(section => section.id === 'overview').paragraphs.join('');
  expect(overview).toContain('系統尚無災點紀錄');
  expect(overview).not.toMatch(/未發生災害|表示現地安全|目前正常|降雨導致/);
  expect(report.sections.at(-1).paragraphs.join('')).toContain('未進行致災機制、邊坡穩定性或現地安全性評估');
});
test('uploaded images never acquire invented capture times or a change trend', () => {
  const report = build({ ...empty, media: [{ id: 'm1', name: '照片.jpg', collection: 'media', mimeType: 'image/jpeg',
    takenAt: null, uploadedAt: '2026-11-22T01:00:00Z', createdAt: '2026-11-22T01:00:00Z' }] });
  expect(report.photos[0].caption).toContain('拍攝時間：未提供');
  expect(report.photos[0].caption).toContain('上傳時間：2026/11/22');
  expect(report.sections[0].fields.find(field => field.label === '資料所載日期範圍').value).toBe('未提供');
  expect(report.sections.at(-1).paragraphs.join('')).toContain('不據以判定災前災後變化');
});
test('project start dates and record upload dates are not substituted for event or inspection dates', () => {
  const report = build({ ...empty, project: { ...empty.project, startDate: '2026-01-01' },
    children: [{ id: 'c1', name: '未註日期調查', startDate: '2026-10-10' }],
    records: [{ id: 'r1', mileage: '1K', inspectionDate: null, registeredAt: '2026-11-22T00:00:00Z', time: null }] });
  expect(report.sections[0].fields.find(field => field.label === '事件時間').value).toContain('未確認');
  const records = report.appendix.records;
  expect(records.find(record => record.id === 'c1').fields.find(field => field.label === '登錄事件日期').value).toBe('未提供');
  expect(records.find(record => record.id === 'r1').fields.find(field => field.label === '巡查日期').value).toBe('未提供');
});
test('main body holds five recent dated records in order while appendix retains the source list', () => {
  const records = Array.from({ length: 8 }, (_, index) => ({ id: `r${index}`, mileage: `地點${index}`,
    inspectionDate: `2026-11-${String(index + 1).padStart(2, '0')}`, details: { description: `原始紀錄${index}` } }));
  const report = build({ ...empty, kind: 'warning', records, counts: { 巡查紀錄: 8, 告警燈號: 0 } });
  expect(report.title).toBe('監測資料彙整報告');
  expect(report.sections.find(section => section.id === 'surveys').entries.map(entry => entry.id)).toEqual(['r3', 'r4', 'r5', 'r6', 'r7']);
  expect(report.appendix.records).toHaveLength(8);
  expect(report.sections[0].fields.find(field => field.label === '資料所載日期範圍').value).toBe('2026/11/01 至 2026/11/08');
});
test('historical and missing monitoring have specific caveats, source times and classification limits', () => {
  const report = build({ ...empty, kind: 'warning', charts: {
    chart1: { dataStatus: 'historical', observedAt: '2025-12-01T00:00:00Z', time_series: [{ time: '2025-12-01T00:00:00Z', type: 'TYPE ROCKFALL' }] },
    chart2: { dataStatus: 'empty', time_series: [] }, chart3: { dataStatus: 'error', time_series: [] }
  } });
  const charts = report.sections.find(section => section.id === 'monitoring').charts;
  expect(charts[0].paragraphs.join('')).toContain('尚待人工確認');
  expect(charts[0].paragraphs.join('')).toContain('不能代表目前現況');
  expect(charts[0].fields.find(field => field.label === '最近觀測時間').value).toContain('2025/12/01');
  expect(charts[1].paragraphs.join('')).toContain('不能據以判定無災害或數值為零');
  expect(charts[2].paragraphs.join('')).toContain('來源連線失敗');
});
test('large source limits are disclosed before appendices and never labelled complete exports', () => {
  const report = build({ ...empty, warnings: ['巡查紀錄共 266 筆，本次列出前 200 筆'] });
  expect(report.sections.at(-1).paragraphs).toContain('巡查紀錄共 266 筆，本次列出前 200 筆');
  expect(report.appendix.note).toContain('本次擷取');
  expect(report.appendix.note).not.toContain('全數資料已匯出');
});
test('report dates are Taiwan time, preserve date-only values, and never turn null into epoch', () => {
  expect(typeof content.formatReportDate).toBe('function');
  expect(content.formatReportDate('2026-11-22T18:00:00Z')).toContain('2026/11/23');
  expect(content.formatReportDate('2026-11-22')).toBe('2026/11/22');
  expect(content.formatReportDate(null)).toBe('未提供');
  expect(content.formatReportDate('2026-11-22T18:00:00Z')).not.toMatch(/[\u2000-\u200f\u202f]/);
});
test('abridged report content does not promise the unabridged source in its appendix', () => {
  const report = build({ ...empty, project: { ...empty.project, description: '長'.repeat(10001) },
    children: [{ id: 'c1', name: '調查', description: '長'.repeat(2001) }] });
  expect(JSON.stringify(report)).not.toMatch(/完整內容見附錄|完整登錄文字/);
  expect(report.appendix.note).toContain('原始紀錄');
});
test('monitoring period uses normalized observation instants before naive display strings', () => {
  const report = build({ ...empty, kind: 'warning', charts: { chart2: { dataStatus: 'historical', time_series: [
    { datetime: '2026-11-22 01:00:00', observedAt: '2026-11-22T01:00:00Z' },
    { datetime: '2026-11-22 02:00:00', observedAt: '2026-11-22T02:00:00Z' }
  ] } } });
  const rainfall = report.sections.find(section => section.id === 'monitoring').charts.find(chart => chart.key === 'chart2');
  expect(rainfall.fields.find(field => field.label === '可辨識觀測日期範圍').value.replace(/\s/g, ' ')).toBe('2026/11/22 09:00 至 2026/11/22 10:00');
});
test('appendix media use the same evidence caption and description as report photos', () => {
  const report = build({ ...empty, media: Array.from({ length: 8 }, (_, index) => ({ id: `m${index}`, mimeType: 'image/jpeg', name: `照片${index}`, description: `登錄說明${index}` })) });
  expect(report.photos).toHaveLength(4);
  expect(report.appendix.media[5]).toMatchObject({ caption: report.appendix.photos[5].caption, description: '登錄說明5' });
});
test('main photos cover different source records and are attached only by actual project ownership', () => {
  const children = Array.from({ length: 4 }, (_, index) => ({ id: `c${index}`, name: `調查${index}`, eventDate: `2026-11-0${index + 1}`, description: `調查說明${index}` }));
  const media = Array.from({ length: 8 }, (_, index) => ({ id: `m${index}`, sourceProjectId: `c${Math.floor(index / 2)}`, name: `照片${index}`, mimeType: 'image/jpeg' }));
  const report = build({ ...empty, children, media });
  const entries = report.sections.find(section => section.id === 'surveys').entries;
  expect(entries.map(entry => entry.photos.map(photo => photo.id))).toEqual([['m0'], ['m2'], ['m4'], ['m6']]);
  expect(report.photos.map(photo => photo.id)).toEqual(['m0', 'm2', 'm4', 'm6']);
  expect(report.embeddedPhotos).toHaveLength(8);
  expect(report.appendix.records.map(entry => entry.photos.map(photo => photo.id))).toEqual([['m1'], ['m3'], ['m5'], ['m7']]);
  expect(report.sections.find(section => section.id === 'surveys').photos).toEqual([]);
});
test('unassociated photos remain standalone rather than being paired by a filename or date', () => {
  const report = build({ ...empty, children: [{ id: 'c1', name: '調查照片', eventDate: '2026-11-01' }], media: [
    { id: 'm1', name: '調查照片2026-11-01.jpg', sourceProjectId: empty.project.id, mimeType: 'image/jpeg' }
  ] });
  const surveys = report.sections.find(section => section.id === 'surveys');
  expect(surveys.entries[0].photos).toEqual([]);
  expect(surveys.photos.map(photo => photo.id)).toEqual(['m1']);
});
test('photos owned by appendix-only investigations never fill unrelated main-body slots', () => {
  const children = Array.from({ length: 6 }, (_, index) => ({ id: `c${index}`, name: `調查${index}`, eventDate: `2026-11-0${index + 1}` }));
  const media = [{ id: 'm0', sourceProjectId: 'c0', name: '最早調查照片', mimeType: 'image/jpeg' }];
  const report = build({ ...empty, children, media });
  expect(report.photos).toEqual([]);
  expect(report.sections.find(section => section.id === 'surveys').photos).toEqual([]);
  expect(report.appendix.records.find(entry => entry.id === 'c0').photos.map(photo => photo.id)).toEqual(['m0']);
});

const gisFixture = () => ({ ...empty, gisLayers: [
  { id: 'file-a', name: '調查範圍', kind: 'vector', color: '#c026d3', featureCount: 2, features: [
    { type: 'Feature', properties: { ProfileId: '0', __geoport_uid: 'one', __geoport_label: '現場裂縫', 寬度: 0 }, geometry: { type: 'Point', coordinates: [121, 24] } },
    { type: 'Feature', properties: { ProfileId: '0', __geoport_uid: 'two' }, geometry: null }
  ] }, { id: 'raster', name: '現場影像', kind: 'raster', featureCount: null }
], media: [
  { id: 'same', collection: 'featurePhotos', fileId: 'file-a', featureId: '0', mimeType: 'image/jpeg', name: '證據照', description: '量尺旁裂縫' },
  { id: 'same', collection: 'media', sourceProjectId: 'other', mimeType: 'image/jpeg', name: '不同集合', description: '不應誤配' },
  { id: 'wrong', collection: 'featurePhotos', fileId: 'file-b', featureId: '0', mimeType: 'image/jpeg', name: '不同圖層' }
] });

test('saved GIS entries pair photos only by layer and photo key, preserving shared photo groups and labels', () => {
  const report = build(gisFixture());
  const features = report.sections.find(section => section.id === 'surveys').featureEntries;
  expect(features).toHaveLength(2);
  expect(features[0].title).toContain('現場裂縫');
  expect(features[0].id).not.toBe(features[1].id);
  expect(features[0].fields).toContainEqual({ label: '寬度', value: '0' });
  expect(features[0].photos.map(photo => [photo.collection, photo.id, photo.description])).toEqual([['featurePhotos', 'same', '量尺旁裂縫']]);
  expect(features[1].photos.map(photo => photo.id)).toEqual(['same']);
  expect(report.sections.at(-1).paragraphs.join('')).toContain('共用照片關聯鍵');
  expect(features[1].missing).toEqual(expect.arrayContaining(['使用者註記未提供', '幾何未提供']));
});

test('layer inventory and missing-data flags disclose partial GIS evidence without inventing conclusions', () => {
  const input = gisFixture();
  input.gisLayers[0].featureCount = 12;
  const report = build(input);
  const inventory = report.sections.find(section => section.id === 'location').inventory;
  expect(inventory.map(layer => layer.title)).toEqual(['調查範圍', '現場影像']);
  expect(inventory[0].fields).toContainEqual({ label: '已存圖徵數', value: '12' });
  expect(report.sections.at(-1).paragraphs.join('')).toContain('12 筆');
  expect(report.sections.at(-1).paragraphs.join('')).toContain('2 筆');
  expect(report.sections.at(-1).paragraphs.join('')).toContain('GeoTIFF');
  expect(report.sections.find(section => section.id === 'surveys').featureEntries[0].missing).not.toContain('未附照片');
  expect(JSON.stringify(report)).not.toMatch(/現場裂縫導致|確認災害原因|目前正常/);
});

test('bounded GIS records retain omitted counts and do not mutate the source or lose collection identity', () => {
  const input = gisFixture();
  input.gisLayers[0].features = { type: 'FeatureCollection', features: Array.from({ length: 80 }, (_, index) => ({
    type: 'Feature', properties: { ProfileId: String(index), __geoport_label: `註記${index}` }, geometry: null
  })) };
  input.gisLayers[0].featureCount = 80;
  const before = JSON.stringify(input);
  const report = build(input);
  const main = report.sections.find(section => section.id === 'surveys').featureEntries;
  expect(main.length).toBeGreaterThan(0);
  expect(main.length + report.appendix.featureEntries.length).toBeLessThanOrEqual(60);
  expect(report.sections.at(-1).paragraphs.join('')).toMatch(/80 筆.*60 筆/);
  expect(report.embeddedPhotos.filter(photo => photo.id === 'same').map(photo => photo.collection).sort()).toEqual(['featurePhotos', 'media']);
  expect(JSON.stringify(input)).toBe(before);
});

test('GIS report prose uses human feature numbers and names without exposing database or photo keys', () => {
  const input = gisFixture();
  const uuid = '0cd2af26-c221-4b9d-ba90-1746db8bb50c';
  input.gisLayers[0].features[0].properties = { ProfileId: uuid, __geoport_uid: uuid, Id: uuid, __geoport_label: '現場裂縫', name: '來源地點' };
  input.media[0].featureId = uuid;
  input.media[0].featureLabel = uuid;
  const report = build(input);
  const entry = report.sections.find(section => section.id === 'surveys').featureEntries[0];
  expect(entry.fields.slice(0, 4)).toEqual([
    { label: '圖徵編號', value: 'G1' }, { label: '所屬圖層', value: '調查範圍' },
    { label: '幾何類型', value: '點' }, { label: '關聯照片數', value: '1' }
  ]);
  expect(JSON.stringify({ title: entry.title, text: entry.text, fields: entry.fields, captions: entry.photos.map(photo => photo.caption) })).not.toContain(uuid);
  expect(entry.fields.some(item => ['編輯識別', '照片關聯鍵', 'Id', 'name'].includes(item.label))).toBe(false);
  expect(entry.photos[0].caption).toContain('圖徵標籤：現場裂縫');
  expect(entry.photos[0].caption).not.toContain('照片關聯鍵');
  expect(entry.featureId).toBe(uuid);
  expect(entry.photos[0].featureId).toBe(uuid);
});

test('source names are usable without being reported as handwritten annotations', () => {
  for (const source of [{ properties: { name: '測站甲' } }, { properties: { label: '測站甲' } }, { name: '測站甲' }, { label: '測站甲' }]) {
    const input = gisFixture();
    input.gisLayers[0].features = [{ type: 'Feature', ...source, properties: { ProfileId: '0', ...source.properties }, geometry: null }];
    const entry = build(input).sections.find(section => section.id === 'surveys').featureEntries[0];
    expect(entry.title).toBe('G1 測站甲');
    expect(entry.text).toBe('來源名稱：測站甲');
    expect(entry.missing).toContain('使用者註記未提供');
    expect(entry.text).not.toContain('使用者註記：');
    expect(entry.photos[0].caption).toContain('來源名稱：測站甲');
    expect(entry.photos[0].caption).not.toContain('圖徵標籤：測站甲');
  }
});

test('source names matching identifiers never become report names or unpaired photo captions', () => {
  const uuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const input = gisFixture();
  input.gisLayers[0].features = [{ properties: { ProfileId: uuid, name: uuid, label: uuid }, geometry: null }];
  input.media[0].featureId = uuid;
  input.media[0].featureLabel = uuid;
  input.media[2].featureLabel = uuid;
  const report = build(input);
  const entry = report.sections.find(section => section.id === 'surveys').featureEntries[0];
  expect(entry.title).toBe('G1 未命名圖徵');
  expect(entry.text).toBe('');
  expect(report.appendix.photos.every(photo => !photo.caption.includes(uuid))).toBe(true);
});

test('geometry types are described in Chinese without inventing unknown geometry', () => {
  const types = { Point: '點', MultiPoint: '多點', LineString: '折線', MultiLineString: '多折線', Polygon: '多邊形', MultiPolygon: '多重多邊形', GeometryCollection: '幾何集合', Unknown: '未辨識' };
  const input = gisFixture();
  input.gisLayers[0].features = Object.keys(types).map((type, index) => ({ properties: { ProfileId: String(index) }, geometry: { type } }));
  const entries = build(input).sections.find(section => section.id === 'surveys').featureEntries;
  expect(entries.map(entry => entry.fields.find(item => item.label === '幾何類型').value)).toEqual(Object.values(types));
});
