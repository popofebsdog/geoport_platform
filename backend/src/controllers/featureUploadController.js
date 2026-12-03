import { sequelize } from '../config/database.js';
import { FeatureUpload } from '../models/FeatureUpload.js';
import { DataFile } from '../models/DataFile.js';
import { Project } from '../models/Project.js';
import { isValidUUID } from '../utils/validators.js';

export async function updateFeatureUploadDescription(req, res) {
  if (!req.user?.userId) return res.status(401).json({ success: false, message: '請先登入' });
  if (!['admin', 'editor'].includes(req.user.role)) {
    return res.status(403).json({ success: false, message: '需要編輯者或管理員權限才能修改照片敘述' });
  }
  const uploadId = req.params.uploadId;
  const description = req.body?.upload_description;
  if (!isValidUUID(uploadId) || typeof description !== 'string' || description.length > 4000) {
    return res.status(400).json({ success: false, message: '請提供有效的附件 ID 與文字敘述，敘述不得超過 4000 字' });
  }
  const notFound = () => res.status(404).json({ success: false, message: '找不到照片附件、來源檔案或專案，或資料已刪除' });
  try {
    const reference = await FeatureUpload.findOne({ where: { upload_id: uploadId, deleted_at: null },
      attributes: ['upload_id', 'data_files_id', 'feature_id'] });
    if (!reference) return notFound();
    const source = await DataFile.findOne({ where: { fileId: reference.data_files_id, deletedAt: null }, attributes: ['fileId', 'projectId'] });
    if (!source) return notFound();
    const updated = await sequelize.transaction(async transaction => {
      // Use the same parent-first lock order as GIS writes.
      const options = { transaction, lock: transaction.LOCK.UPDATE };
      const project = await Project.findOne({ where: { projectId: source.projectId, deletedAt: null }, ...options });
      if (!project) return null;
      const file = await DataFile.findOne({ where: { fileId: reference.data_files_id, projectId: source.projectId, deletedAt: null }, ...options });
      if (!file) return null;
      const photo = await FeatureUpload.findOne({ where: { upload_id: uploadId, data_files_id: file.fileId,
        feature_id: reference.feature_id, deleted_at: null }, ...options });
      if (!photo) return null;
      await photo.update({ upload_description: description }, { transaction, fields: ['upload_description'] });
      return { upload_id: photo.upload_id, upload_description: photo.upload_description };
    });
    if (!updated) return notFound();
    return res.json({ success: true, data: updated });
  } catch (error) {
    console.error('更新照片敘述失敗:', error);
    return res.status(500).json({ success: false, message: '更新照片敘述失敗，請稍後重試' });
  }
}
