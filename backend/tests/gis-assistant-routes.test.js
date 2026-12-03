import { jest, test, expect, beforeEach, afterEach } from '@jest/globals';
import express from 'express';

process.env.JWT_SECRET = 'assistant-route-test-only';
const id = '11111111-1111-4111-8111-111111111111';
const { User } = await import('../src/models/User.js');
const { signToken } = await import('../src/services/authTokenService.js');
const { createGISAssistantRouter } = await import('../src/routes/gisAssistant.js');
let server, user, service;
jest.spyOn(User, 'findByPk').mockImplementation(async () => user);
beforeEach(() => {
  user = { user_id: id, role: 'viewer', username: 'reader', password_hash: 'test-hash', is_active: true };
  service = { status: jest.fn(async () => ({ available: true })), chat: jest.fn(async (_id, _body, context) => {
    await context.authorize(); return { answer: '唯讀回答' };
  }) };
});
afterEach(async () => { if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); });
async function request({ token = signToken(user), path = `/api/gis-assistant/${id}/chat`, method = 'POST', body = { messages: [{ role: 'user', content: '圖層？' }] }, headers = {}, env = { GIS_AI_ENABLED: 'true' } } = {}) {
  const app = express();
  app.use('/api/gis-assistant', createGISAssistantRouter({ service, env }));
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return fetch(`http://127.0.0.1:${server.address().port}${path}`, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
}
test('anonymous and public share tokens cannot use assistant', async () => {
  expect((await request({ token: null, headers: { 'X-Share-Token': 'public' } })).status).toBe(403);
  expect(service.chat).not.toHaveBeenCalled();
});
test('authenticated viewer can query with no general write grant', async () => {
  const response = await request();
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect((await response.json()).data.answer).toBe('唯讀回答');
});
test('feature flag blocks service entirely', async () => {
  expect((await request({ env: { GIS_AI_ENABLED: 'false' } })).status).toBe(404);
  expect(service.chat).not.toHaveBeenCalled();
});
test('assistant is disabled by default without any model requests', async () => {
  expect((await request({ env: {} })).status).toBe(404);
  expect(service.chat).not.toHaveBeenCalled();
  expect(service.status).not.toHaveBeenCalled();
});
test('revocation during query stops answer', async () => {
  service.chat.mockImplementation(async (_id, _body, context) => { user.is_active = false; await context.authorize(); });
  expect((await request()).status).toBe(401);
});
test('unexpected paths do not grant viewer POST permission', async () => {
  expect((await request({ path: `/api/gis-assistant/${id}/delete` })).status).toBe(403);
});
test('invalid project and oversized body are rejected before model call', async () => {
  user.role = 'admin';
  expect((await request({ path: '/api/gis-assistant/not-a-project/chat' })).status).toBe(400);
  expect(service.chat).not.toHaveBeenCalled();
});
test('oversized JSON never reaches model', async () => {
  expect((await request({ body: { messages: [{ role: 'user', content: 'x'.repeat(70000) }] } })).status).toBe(413);
  expect(service.chat).not.toHaveBeenCalled();
});
test('one account cannot run concurrent requests', async () => {
  let unblock, entered;
  const started = new Promise(resolve => { entered = resolve; });
  service.chat.mockImplementation(async () => { entered(); await new Promise(resolve => { unblock = resolve; }); return { answer: '完成' }; });
  const first = request(); await started;
  try {
    const next = await fetch(`http://127.0.0.1:${server.address().port}/api/gis-assistant/${id}/chat`, {
      method: 'POST', headers: { Authorization: `Bearer ${signToken(user)}`, 'Content-Type': 'application/json' }, body: '{}'
    });
    expect(next.status).toBe(429);
    expect(service.chat).toHaveBeenCalledTimes(1);
  } finally { unblock(); await first; }
});
test('query rate is bounded even after previous queries complete', async () => {
  expect((await request()).status).toBe(200);
  for (let index = 1; index <= 10; index++) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/gis-assistant/${id}/chat`, {
      method: 'POST', headers: { Authorization: `Bearer ${signToken(user)}`, 'Content-Type': 'application/json' }, body: '{}'
    });
    expect(response.status).toBe(index === 10 ? 429 : 200);
    await response.arrayBuffer();
  }
  expect(service.chat).toHaveBeenCalledTimes(10);
});
