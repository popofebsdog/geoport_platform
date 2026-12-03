import { DataTypes } from 'sequelize';
import { sequelize } from '../config/database.js';

export const WarningManagedLayer = sequelize.define('WarningManagedLayer', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  region_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'warning_regions', key: 'region_id' }, onDelete: 'RESTRICT' },
  revision: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1, validate: { min: 1 } },
  name: { type: DataTypes.STRING(255), allowNull: false },
  purpose: { type: DataTypes.STRING(32), allowNull: false, validate: { isIn: [['road', 'insar', 'shapefile', 'hotspot']] } },
  draft: { type: DataTypes.JSONB, allowNull: false },
  published: { type: DataTypes.JSONB, allowNull: true },
  published_version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0, validate: { min: 0 } },
  legacy_layer_id: { type: DataTypes.UUID, allowNull: true, references: { model: 'warning_region_layers', key: 'layer_id' }, onDelete: 'RESTRICT' },
  disabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false }
}, {
  tableName: 'warning_managed_layers', timestamps: true, createdAt: 'created_at', updatedAt: 'updated_at', paranoid: false,
  indexes: [{ fields: ['region_id'] }, { fields: ['legacy_layer_id'] }]
});

const immutable = () => { throw new Error('Published layer versions are immutable'); };
export const WarningManagedLayerVersion = sequelize.define('WarningManagedLayerVersion', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  layer_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'warning_managed_layers', key: 'id' }, onDelete: 'RESTRICT' },
  version: { type: DataTypes.INTEGER, allowNull: false, validate: { min: 1 } },
  snapshot: { type: DataTypes.JSONB, allowNull: false },
  actor_id: { type: DataTypes.UUID, allowNull: false },
  reason: { type: DataTypes.STRING(1000), allowNull: false, defaultValue: '' },
  action: { type: DataTypes.STRING(16), allowNull: false, validate: { isIn: [['publish', 'rollback']] } },
  source_version: { type: DataTypes.INTEGER, allowNull: true }
}, {
  tableName: 'warning_managed_layer_versions', timestamps: true, createdAt: 'created_at', updatedAt: false, paranoid: false,
  indexes: [{ unique: true, fields: ['layer_id', 'version'] }],
  hooks: {
    beforeBulkCreate: (_rows, options) => { if (options.updateOnDuplicate?.length) immutable(); },
    beforeUpdate: immutable, beforeBulkUpdate: immutable, beforeDestroy: immutable, beforeBulkDestroy: immutable, beforeUpsert: immutable
  }
});
