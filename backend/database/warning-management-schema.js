import { sequelize } from '../src/config/database.js';
import { WarningSettings, WarningSettingsVersion } from '../src/models/WarningSettings.js';
import { WarningMonitoringState, WarningMonitoringRun } from '../src/models/WarningMonitoring.js';
import { WarningManagedLayer, WarningManagedLayerVersion } from '../src/models/WarningManagedLayer.js';

export const warningManagementModels = [WarningSettings, WarningSettingsVersion, WarningMonitoringState,
  WarningMonitoringRun, WarningManagedLayer, WarningManagedLayerVersion];

function columns(model) {
  const retained = ['type', 'allowNull', 'defaultValue', 'primaryKey', 'autoIncrement', 'unique', 'references', 'onDelete', 'onUpdate'];
  return Object.fromEntries(Object.values(model.rawAttributes).map(attribute => [attribute.field,
    Object.fromEntries(retained.filter(key => attribute[key] !== undefined).map(key => [key, attribute[key]]))]));
}

export async function ensureWarningManagementSchema({ database = sequelize } = {}) {
  const qi = database.getQueryInterface();
  return database.transaction(async transaction => {
    const existing = new Set((await qi.showAllTables({ transaction })).map(table => typeof table === 'string' ? table : table.tableName));
    const created = [];
    for (const model of warningManagementModels) {
      const table = model.getTableName();
      const expected = columns(model);
      if (!existing.has(table)) {
        await qi.createTable(table, expected, { transaction });
        created.push(table);
      } else {
        const actual = await qi.describeTable(table, { transaction });
        if (Object.keys(expected).some(name => !Object.hasOwn(actual, name))) throw new Error(`管理資料表結構不符：${table}；未修改既有 schema`);
      }
      const indexes = new Set((await qi.showIndex(table, { transaction })).map(index => index.name));
      for (const [index, spec] of (model.options.indexes || []).entries()) {
        const name = `wm_${table}_${index}`;
        if (!indexes.has(name)) await qi.addIndex(table, spec.fields, { ...spec, name, transaction });
      }
    }
    return { created, tables: warningManagementModels.map(model => model.getTableName()) };
  });
}
