import { DataTypes } from 'sequelize';
import { sequelize } from '../config/database.js';

export const FeatureUpload = sequelize.define('FeatureUpload', {
  upload_id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  data_files_id: { type: DataTypes.UUID, allowNull: false },
  feature_id: { type: DataTypes.STRING(100), allowNull: false },
  upload_description: DataTypes.TEXT
}, {
  tableName: 'feature_uploads', paranoid: true,
  createdAt: 'created_at', updatedAt: 'updated_at', deletedAt: 'deleted_at'
});
