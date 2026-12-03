import express from 'express';
import assistant from '../services/gisAssistantService.js';
import { requireDataAccount } from '../middleware/privateDataAccess.js';
import { User } from '../models/User.js';
import { credentialVersion } from '../services/authTokenService.js';
import { isValidUUID } from '../utils/validators.js';

const fail = status => { throw Object.assign(new Error('AI request rejected'), { status }); };
export function createGISAssistantRouter({ service = assistant, env = process.env } = {}) {
  const router = express.Router();
  const running = new Set(), rates = new Map();
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    if (env.GIS_AI_ENABLED !== 'true') return res.status(404).json({ success: false, message: 'AI 助理已停用' });
    if (req.headers['x-share-token']) return res.status(403).json({ success: false, message: '分享頁不開放 AI 助理' });
    next();
  }, requireDataAccount, (req, _res, next) => {
    if (!['admin', 'editor', 'viewer'].includes(req.user?.role)) return next(Object.assign(new Error('Forbidden'), { status: 403 }));
    next();
  });
  router.use(express.json({ limit: '64kb' }));
  router.param('projectId', (_req, _res, next, id) => next(isValidUUID(id) ? undefined : Object.assign(new Error('Invalid project'), { status: 400 })));
  const endpoint = chat => async (req, res, next) => {
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.on('close', cancel);
    const actor = req.user.userId;
    let acquired = false;
    try {
      const now = Date.now();
      for (const [key, value] of rates) if (value.until <= now) rates.delete(key);
      if (rates.size >= 1000 && !rates.has(actor)) fail(429);
      const rate = rates.get(actor) || { until: now + 60000, queries: 0, reads: 0 };
      rates.set(actor, rate);
      if (chat ? ++rate.queries > 10 : ++rate.reads > 30) fail(429);
      const authorize = async () => {
        if (!Number.isFinite(req.authExpiresAt) || req.authExpiresAt <= Date.now()) fail(401);
        const user = await User.findByPk(actor);
        if (!user?.is_active || !['admin', 'editor', 'viewer'].includes(user.role) ||
          credentialVersion(user.password_hash) !== req.authCredentialVersion) fail(401);
        controller.signal.throwIfAborted();
      };
      await authorize();
      if (chat) {
        if (running.has(actor) || running.size >= 2) fail(429);
        running.add(actor); acquired = true;
      }
      const result = chat ? await service.chat(req.params.projectId, req.body, { signal: controller.signal, authorize })
        : await service.status(req.params.projectId, controller.signal);
      await authorize();
      if (!res.destroyed) res.json({ success: true, data: result });
    } catch (error) { if (!res.destroyed) next(error); }
    finally { if (acquired) running.delete(actor); res.off('close', cancel); }
  };
  router.get('/:projectId', endpoint(false));
  router.post('/:projectId/chat', endpoint(true));
  router.use((error, _req, res, _next) => {
    const messages = { 400: '提問格式不正確，請縮短內容後再試', 401: '登入已失效，請重新登入', 403: '無權使用 AI 助理',
      404: '找不到此專案或圖層', 409: '圖層已更新，請重新提問', 413: '查詢內容太多，請縮小範圍',
      422: '這次未能完成查詢，請指定圖層與問題後再試', 429: 'AI 助理忙碌中，請稍後再試',
      503: '本機 Ollama 暫時無法使用，請確認服務與模型', 504: '查詢逾時，請縮小範圍後再試' };
    const code = error.name === 'TimeoutError' || error.name === 'AbortError' ? 504 : Number(error.status);
    const status = Object.hasOwn(messages, code) ? code : 500;
    res.status(status).json({ success: false, message: messages[status] || 'AI 助理暫時無法使用' });
  });
  return router;
}
export default createGISAssistantRouter();
