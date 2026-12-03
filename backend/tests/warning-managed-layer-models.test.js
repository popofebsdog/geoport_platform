import { jest, test, expect } from '@jest/globals';
import { Sequelize } from 'sequelize';
const sequelize = new Sequelize('unused', 'unused', 'unused', { dialect: 'postgres', logging: false });
jest.unstable_mockModule('../src/config/database.js', () => ({ sequelize }));
const { WarningManagedLayer, WarningManagedLayerVersion } = await import('../src/models/WarningManagedLayer.js');

test('new models are additive, nonparanoid and expose required versioned fields', () => {
  expect(WarningManagedLayer.tableName).toBe('warning_managed_layers');
  expect(WarningManagedLayer.options.paranoid).toBe(false);
  expect(Object.keys(WarningManagedLayer.rawAttributes)).toEqual(expect.arrayContaining([
    'id', 'region_id', 'revision', 'name', 'purpose', 'draft', 'published', 'published_version', 'legacy_layer_id', 'disabled'
  ]));
  expect(WarningManagedLayer.rawAttributes.draft.type.key).toBe('JSONB');
  expect(WarningManagedLayerVersion.tableName).toBe('warning_managed_layer_versions');
  expect(WarningManagedLayerVersion.options.indexes).toEqual(expect.arrayContaining([
    expect.objectContaining({ unique: true, fields: ['layer_id', 'version'] })
  ]));
});

test.each(['beforeUpdate', 'beforeBulkUpdate', 'beforeDestroy', 'beforeBulkDestroy', 'beforeUpsert'])('published history blocks %s', async hook => {
  await expect(WarningManagedLayerVersion.runHooks(hook, {})).rejects.toThrow(/immutable/i);
});

test('published history blocks bulk upserts but allows append-only inserts', async () => {
  await expect(WarningManagedLayerVersion.runHooks('beforeBulkCreate', [], { updateOnDuplicate: ['snapshot'] })).rejects.toThrow(/immutable/i);
  await expect(WarningManagedLayerVersion.runHooks('beforeBulkCreate', [], {})).resolves.toBeUndefined();
});
