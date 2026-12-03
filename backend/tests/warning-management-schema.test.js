import { test, expect } from '@jest/globals';

test('warning schema creates only new management tables and is idempotent without altering legacy tables', async () => {
  const module = await import('../database/warning-management-schema.js');
  const known = new Map([['warning_regions', {}], ['warning_region_layers', {}]]);
  const actions = [];
  const indexes = new Map();
  const qi = {
    showAllTables: async () => [...known.keys()],
    createTable: async (name, fields) => { actions.push(['create', name]); known.set(name, fields); },
    describeTable: async name => known.get(name),
    showIndex: async name => indexes.get(name) || [],
    addIndex: async (name, _fields, options) => { actions.push(['index', name]); indexes.set(name, [...(indexes.get(name) || []), { name: options.name }]); }
  };
  const database = { getQueryInterface: () => qi, transaction: async callback => callback({}) };
  const first = await module.ensureWarningManagementSchema({ database });
  expect(first.created).toHaveLength(6);
  expect(actions.filter(([action]) => action === 'create').map(([, name]) => name)).toEqual(expect.arrayContaining([
    'warning_region_settings', 'warning_region_setting_versions', 'warning_monitoring_states', 'warning_monitoring_runs', 'warning_managed_layers', 'warning_managed_layer_versions'
  ]));
  const before = actions.length;
  expect((await module.ensureWarningManagementSchema({ database })).created).toEqual([]);
  expect(actions).toHaveLength(before);
  expect(actions.some(([, name]) => ['warning_regions', 'warning_region_layers'].includes(name))).toBe(false);
});

test('an incompatible preexisting management table fails rather than silently altering or dropping it', async () => {
  const module = await import('../database/warning-management-schema.js');
  const qi = { showAllTables: async () => ['warning_region_settings'], describeTable: async () => ({ unexpected: {} }) };
  await expect(module.ensureWarningManagementSchema({ database: { getQueryInterface: () => qi, transaction: async callback => callback({}) } })).rejects.toThrow(/結構|schema/i);
});
