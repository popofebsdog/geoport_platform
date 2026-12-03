import express from 'express';
import { assertProject } from '../services/gisWorkspaceService.js';
import { geometryFromCoordinates, measureGeometry } from '../services/rustgisEngine.js';

const router = express.Router({ mergeParams: true });
router.use(express.json({ limit: '128kb' }));
const endpoint = (operation, key) => async (req, res, next) => {
  try {
    await assertProject(req.params.projectId);
    const result = await operation(req.body);
    res.json({ success: true, data: key ? { [key]: result } : result });
  } catch (error) { next(error); }
};
router.post('/coordinates', endpoint(geometryFromCoordinates, 'geometry'));
router.post('/measure', endpoint(measureGeometry));
export default router;
