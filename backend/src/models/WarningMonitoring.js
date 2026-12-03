import { DataTypes } from 'sequelize';
import { sequelize } from '../config/database.js';

const region = () => ({ type: DataTypes.UUID, field: 'region_id', allowNull: false,
  references: { model: 'warning_regions', key: 'region_id' }, onDelete: 'RESTRICT', onUpdate: 'RESTRICT' });
const kind = () => ({ type: DataTypes.STRING(16), allowNull: false,
  validate: { isIn: [['microseismic', 'rainfall', 'earthquake']] } });
const version = () => ({ type: DataTypes.INTEGER, field: 'settings_version', allowNull: false, defaultValue: 0, validate: { min: 0 } });

export const WarningMonitoringState = sequelize.define('WarningMonitoringState', {
  regionId: { ...region(), primaryKey: true },
  kind: { ...kind(), primaryKey: true },
  settingsVersion: version(),
  leaseToken: { type: DataTypes.UUID, field: 'lease_token', allowNull: true },
  leaseUntil: { type: DataTypes.DATE, field: 'lease_until', allowNull: true },
  nextPollAt: { type: DataTypes.DATE, field: 'next_poll_at', allowNull: true },
  lastAttemptAt: { type: DataTypes.DATE, field: 'last_attempt_at', allowNull: true },
  lastSuccessAt: { type: DataTypes.DATE, field: 'last_success_at', allowNull: true },
  lastObservedAt: { type: DataTypes.DATE, field: 'last_observed_at', allowNull: true },
  dataStatus: { type: DataTypes.STRING(24), field: 'data_status', allowNull: false, defaultValue: 'missing' },
  payload: { type: DataTypes.JSONB, allowNull: true },
  evaluation: { type: DataTypes.JSONB, allowNull: true }
}, { tableName: 'warning_monitoring_states', timestamps: true, underscored: true, paranoid: false,
  indexes: [{ fields: ['next_poll_at'] }] });

const immutable = () => { throw new Error('Warning monitoring runs are immutable'); };

export const WarningMonitoringRun = sequelize.define('WarningMonitoringRun', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  regionId: region(),
  kind: kind(),
  settingsVersion: version(),
  status: { type: DataTypes.STRING(24), allowNull: false },
  observedAt: { type: DataTypes.DATE, field: 'observed_at', allowNull: true },
  fetchedAt: { type: DataTypes.DATE, field: 'fetched_at', allowNull: false },
  attemptedAt: { type: DataTypes.DATE, field: 'attempted_at', allowNull: false },
  payload: { type: DataTypes.JSONB, allowNull: true },
  evaluation: { type: DataTypes.JSONB, allowNull: false }
}, { tableName: 'warning_monitoring_runs', timestamps: true, createdAt: 'createdAt', updatedAt: false,
  underscored: true, paranoid: false, indexes: [{ fields: ['region_id', 'kind', 'created_at'] }],
  hooks: { beforeUpdate: immutable, beforeBulkUpdate: immutable, beforeDestroy: immutable,
    beforeBulkDestroy: immutable, beforeUpsert: immutable } });
