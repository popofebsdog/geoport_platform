import { jest, test, expect, beforeEach } from '@jest/globals';
import { sequelize } from '../src/config/database.js';

const models = await import('../src/models/WarningSettings.js');
const service = await import('../src/services/warningSettingsService.js');
const regionId = '11111111-1111-4111-8111-111111111111';
const actorId = '22222222-2222-4222-8222-222222222222';
const transaction = { LOCK: { UPDATE: 'UPDATE' } };
let region, row, versions, regionRead, settingsRead, settingsCreate, versionRead, versionList, versionCreate;

beforeEach(() => {
  jest.restoreAllMocks();
  region = { region_id: regionId, deleted_at: null, api_config: { rainfall: { endpoint: 'https://rain.example/data', token: '秘密' } } };
  row = null;
  versions = [];
  jest.spyOn(sequelize, 'transaction').mockImplementation(async fn => fn(transaction));
  regionRead = jest.spyOn(sequelize.models.WarningRegion, 'findOne').mockImplementation(async () => region);
  settingsRead = jest.spyOn(models.WarningSettings, 'findOne').mockImplementation(async () => row);
  settingsCreate = jest.spyOn(models.WarningSettings, 'create').mockImplementation(async values => {
    row = { ...values, update: jest.fn(async next => { Object.assign(row, next); return row; }) };
    return row;
  });
  versionRead = jest.spyOn(models.WarningSettingsVersion, 'findOne').mockImplementation(async ({ where }) => versions.find(v => v.regionId === where.regionId && v.version === where.version) || null);
  versionList = jest.spyOn(models.WarningSettingsVersion, 'findAll').mockImplementation(async () => versions);
  versionCreate = jest.spyOn(models.WarningSettingsVersion, 'create').mockImplementation(async values => {
    const version = { ...structuredClone(values), createdAt: new Date('2026-12-03T00:00:00Z') };
    versions.push(version);
    return version;
  });
});

test('模型欄位明確映射、新表保留區域外鍵且版本複合唯一', () => {
  expect(models.WarningSettings).toBeDefined();
  const settings = models.WarningSettings;
  const version = models.WarningSettingsVersion;
  expect(settings.tableName).toBe('warning_region_settings');
  expect(version.tableName).toBe('warning_region_setting_versions');
  expect(settings.rawAttributes.regionId).toMatchObject({ primaryKey: true, field: 'region_id', references: { model: 'warning_regions', key: 'region_id' }, onDelete: 'RESTRICT' });
  expect(settings.rawAttributes.publishedVersion.field).toBe('published_version');
  expect(settings.rawAttributes.published.allowNull).toBe(true);
  expect(version.rawAttributes.regionId.references).toMatchObject({ model: 'warning_regions', key: 'region_id' });
  expect(version.options.indexes).toContainEqual(expect.objectContaining({ unique: true, fields: ['region_id', 'version'] }));
});

test('GET 缺少設定時只回停用草稿，不建列、不發布、不暴露舊憑證', async () => {
  const dto = await service.getSettings(regionId);
  expect(dto).toMatchObject({ revision: 0, published: null, publishedVersion: 0, legacyAvailable: true });
  expect(dto.draft.sources.rainfall).toMatchObject({ enabled: false, endpoint: 'https://rain.example/data', credentialEnv: '' });
  expect(Object.keys(dto).sort()).toEqual(['draft', 'legacyAvailable', 'published', 'publishedVersion', 'revision']);
  expect(settingsCreate).not.toHaveBeenCalled();
  expect(versionCreate).not.toHaveBeenCalled();
  expect(JSON.stringify(dto)).not.toContain('秘密');
});

test('可從 Sequelize 明確選取但未擴充模型的舊 api_config 欄位讀取草稿', async () => {
  region = sequelize.models.WarningRegion.build(region, { isNewRecord: false, raw: true, attributes: ['region_id', 'api_config', 'deleted_at'] });
  const dto = await service.getSettings(regionId);
  expect(dto.draft.sources.rainfall.endpoint).toBe('https://rain.example/data');
  expect(dto.legacyAvailable).toBe(true);
  expect(settingsCreate).not.toHaveBeenCalled();
});

test('第一次儲存鎖定父區域，建立 revision1 草稿且不發布', async () => {
  const config = service.defaultWarningConfig();
  const dto = await service.saveDraft(regionId, { revision: 0, config, reason: '設定草稿' }, actorId);
  expect(dto).toMatchObject({ revision: 1, draft: config, published: null, publishedVersion: 0 });
  expect(regionRead).toHaveBeenCalledWith(expect.objectContaining({ where: { region_id: regionId, deleted_at: null }, transaction, lock: 'UPDATE' }));
  expect(settingsRead).toHaveBeenCalledWith(expect.objectContaining({ where: { regionId }, transaction, lock: 'UPDATE' }));
  expect(settingsCreate).toHaveBeenCalledWith(expect.objectContaining({ regionId, revision: 1 }), { transaction });
  expect(versionCreate).not.toHaveBeenCalled();
});

test('管理者發布建立不可變快照，後續草稿不影響已發布設定', async () => {
  const draft = service.defaultWarningConfig();
  await service.saveDraft(regionId, { revision: 0, config: draft }, actorId);
  const published = await service.publishSettings(regionId, { revision: 1, reason: '核准發布' }, actorId);
  expect(published).toMatchObject({ revision: 2, publishedVersion: 1, published: draft });
  expect(versionCreate).toHaveBeenCalledWith(expect.objectContaining({ regionId, version: 1, actorId, reason: '核准發布', action: 'publish', config: draft }), { transaction });
  const updated = structuredClone(draft);
  updated.rules.rainfall.yellow = 10;
  updated.rules.rainfall.red = 20;
  await service.saveDraft(regionId, { revision: 2, config: updated }, actorId);
  expect(row.published).toEqual(draft);
  expect(versions[0].config).toEqual(draft);
  expect(row.revision).toBe(3);
  expect(row.publishedVersion).toBe(1);
});

test('衝突、缺少發布原因與首次未儲存發布均不建立版本', async () => {
  await expect(service.publishSettings(regionId, { revision: 0, reason: '發布' }, actorId)).rejects.toMatchObject({ status: 409 });
  await service.saveDraft(regionId, { revision: 0, config: service.defaultWarningConfig() }, actorId);
  await expect(service.saveDraft(regionId, { revision: 0, config: service.defaultWarningConfig() }, actorId)).rejects.toMatchObject({ status: 409 });
  await expect(service.publishSettings(regionId, { revision: 1, reason: ' ' }, actorId)).rejects.toMatchObject({ status: 400 });
  expect(row.revision).toBe(1);
  expect(versionCreate).not.toHaveBeenCalled();
});

test('回復只追加新版本，保留目前草稿與全部歷史', async () => {
  const original = service.defaultWarningConfig();
  await service.saveDraft(regionId, { revision: 0, config: original }, actorId);
  await service.publishSettings(regionId, { revision: 1, reason: '第一版' }, actorId);
  const draft = structuredClone(original);
  draft.rules.earthquake.yellow = 1;
  draft.rules.earthquake.red = 2;
  await service.saveDraft(regionId, { revision: 2, config: draft }, actorId);
  await service.publishSettings(regionId, { revision: 3, reason: '第二版' }, actorId);
  const dto = await service.rollbackSettings(regionId, { revision: 4, version: 1, reason: '回復第一版' }, actorId);
  expect(dto).toMatchObject({ revision: 5, publishedVersion: 3, published: original, draft });
  expect(versions.map(v => v.action)).toEqual(['publish', 'publish', 'rollback']);
  expect(versions[2].config).toEqual(original);
  expect(versionRead).toHaveBeenLastCalledWith(expect.objectContaining({ where: { regionId, version: 1 }, transaction }));
});

test('歷史查詢限定區域且安全 DTO 不暴露私有欄位', async () => {
  versions.push({ regionId, version: 1, config: service.defaultWarningConfig(), actorId, reason: '歷史', action: 'publish', createdAt: new Date(), runtimePath: '/private', secret: '秘密' });
  const list = await service.listVersions(regionId);
  expect(list.versions).toHaveLength(1);
  expect(list.versions[0]).not.toHaveProperty('config');
  expect(versionList).toHaveBeenCalledWith(expect.objectContaining({ where: { regionId }, order: [['version', 'DESC']] }));
  const dto = await service.getVersion(regionId, 1);
  expect(dto).toHaveProperty('config');
  expect(dto).not.toHaveProperty('runtimePath');
  expect(dto).not.toHaveProperty('secret');
  await expect(service.getVersion('33333333-3333-4333-8333-333333333333', 1)).rejects.toMatchObject({ status: 404 });
});

test.each(['getSettings', 'listVersions', 'getVersion', 'saveDraft', 'publishSettings', 'rollbackSettings'])('已刪除或不存在父區域禁止 %s', async method => {
  region = null;
  const args = method === 'getVersion' ? [regionId, 1] : [regionId, { revision: 0, config: service.defaultWarningConfig(), version: 1, reason: '測試' }, actorId];
  await expect(service[method](...args)).rejects.toMatchObject({ status: 404 });
  expect(regionRead).toHaveBeenCalledWith(expect.objectContaining({ where: { region_id: regionId, deleted_at: null } }));
  expect(settingsCreate).not.toHaveBeenCalled();
  expect(versionCreate).not.toHaveBeenCalled();
});

test.each([undefined, -1, 1.5, '0', Number.NaN])('拒絕無效 revision %s', async revision => {
  await expect(service.saveDraft(regionId, { revision, config: service.defaultWarningConfig() }, actorId)).rejects.toMatchObject({ status: 400 });
  expect(settingsCreate).not.toHaveBeenCalled();
});

test('模型拒絕更新與刪除既有版本', async () => {
  const model = models.WarningSettingsVersion;
  expect(model).toBeDefined();
  for (const hook of ['beforeUpdate', 'beforeBulkUpdate', 'beforeDestroy', 'beforeBulkDestroy', 'beforeUpsert']) {
    await expect(model.runHooks(hook, {})).rejects.toThrow('歷史版本不可修改或刪除');
  }
});

test('歷史版本禁止批次建立附帶衝突覆寫選項', async () => {
  await expect(models.WarningSettingsVersion.runHooks('beforeBulkCreate', [], { updateOnDuplicate: ['config'] })).rejects.toThrow('歷史版本不可修改或刪除');
  await expect(models.WarningSettingsVersion.runHooks('beforeBulkCreate', [], {})).resolves.toBeUndefined();
});

test('未找到其他區域歷史時回復失敗且不追加版本', async () => {
  await service.saveDraft(regionId, { revision: 0, config: service.defaultWarningConfig() }, actorId);
  versions.push({ regionId: '33333333-3333-4333-8333-333333333333', version: 1, config: service.defaultWarningConfig() });
  await expect(service.rollbackSettings(regionId, { revision: 1, version: 1, reason: '回復' }, actorId)).rejects.toMatchObject({ status: 404 });
  expect(versionCreate).not.toHaveBeenCalled();
  expect(row.revision).toBe(1);
});

test('交易失敗會拋出錯誤，發布快照與設定更新共用同一交易', async () => {
  await service.saveDraft(regionId, { revision: 0, config: service.defaultWarningConfig() }, actorId);
  row.update.mockRejectedValueOnce(new Error('交易測試失敗'));
  await expect(service.publishSettings(regionId, { revision: 1, reason: '測試原子性' }, actorId)).rejects.toThrow('交易測試失敗');
  expect(versionCreate).toHaveBeenCalledWith(expect.any(Object), { transaction });
  expect(row.update).toHaveBeenCalledWith(expect.any(Object), { transaction });
  expect(row.publishedVersion).toBe(0);
});
