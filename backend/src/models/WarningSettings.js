import { DataTypes } from 'sequelize';
import { sequelize } from '../config/database.js';

const regionReference = () => ({
  type: DataTypes.UUID,
  field: 'region_id',
  allowNull: false,
  primaryKey: true,
  references: { model: 'warning_regions', key: 'region_id' },
  onUpdate: 'RESTRICT',
  onDelete: 'RESTRICT'
});

export const WarningSettings = sequelize.define('WarningSettings', {
  regionId: regionReference(),
  revision: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0, validate: { min: 0 } },
  draft: { type: DataTypes.JSONB, allowNull: false },
  published: { type: DataTypes.JSONB, allowNull: true, defaultValue: null },
  publishedVersion: { type: DataTypes.INTEGER, field: 'published_version', allowNull: false, defaultValue: 0, validate: { min: 0 } }
}, {
  tableName: 'warning_region_settings',
  timestamps: true,
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
  underscored: true,
  paranoid: false
});

function immutableVersion() {
  throw new Error('歷史版本不可修改或刪除');
}

export const WarningSettingsVersion = sequelize.define('WarningSettingsVersion', {
  regionId: regionReference(),
  version: { type: DataTypes.INTEGER, primaryKey: true, allowNull: false, validate: { min: 1 } },
  config: { type: DataTypes.JSONB, allowNull: false },
  actorId: { type: DataTypes.UUID, field: 'actor_id', allowNull: false },
  reason: { type: DataTypes.TEXT, allowNull: false },
  action: { type: DataTypes.STRING(16), allowNull: false, validate: { isIn: [['publish', 'rollback']] } }
}, {
  tableName: 'warning_region_setting_versions',
  timestamps: true,
  createdAt: 'createdAt',
  updatedAt: false,
  underscored: true,
  paranoid: false,
  indexes: [{ unique: true, fields: ['region_id', 'version'] }],
  hooks: {
    beforeBulkCreate: (_rows, options) => { if (options.updateOnDuplicate?.length) immutableVersion(); },
    beforeUpdate: immutableVersion,
    beforeBulkUpdate: immutableVersion,
    beforeDestroy: immutableVersion,
    beforeBulkDestroy: immutableVersion,
    beforeUpsert: immutableVersion
  }
});
