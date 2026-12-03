import { jest, test, expect } from '@jest/globals';
import http from 'node:http';

test('local Ollama client verifies installed tool-capable models and uses only bounded local requests', async () => {
  const { createOllamaClient } = await import('../src/services/ollamaClient.js');
  const requests = [];
  let truncated = false;
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, body: body && JSON.parse(body), authorization: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/api/tags' ? { models: [{ name: 'local:small', size: 100 }] }
      : req.url === '/api/show' ? { capabilities: ['completion', 'tools'] }
        : { message: { role: 'assistant', content: '已查詢', tool_calls: [] }, done: true, done_reason: truncated ? 'length' : 'stop' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const client = createOllamaClient({ env: { GIS_AI_OLLAMA_PORT: String(server.address().port) } });
    expect(await client.status()).toMatchObject({ available: true, model: 'local:small' });
    expect(await client.chat('local:small', [{ role: 'user', content: '查詢' }], [])).toMatchObject({ content: '已查詢' });
    expect(requests.map(r => r.path)).toEqual(['/api/tags', '/api/show', '/api/chat']);
    expect(requests[2].body).toMatchObject({ stream: false, options: { num_predict: 512, temperature: 0 } });
    expect(requests.every(r => !r.authorization)).toBe(true);
    truncated = true;
    await expect(client.chat('local:small', [{ role: 'user', content: '查詢' }], [])).rejects.toMatchObject({ status: 422 });
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('cloud models, arbitrary ports and non-tool models are unavailable, not silently routed elsewhere', async () => {
  const { createOllamaClient } = await import('../src/services/ollamaClient.js');
  expect(() => createOllamaClient({ env: { GIS_AI_OLLAMA_PORT: 'http://evil.test' } })).toThrow();
  const request = jest.fn(async url => new Response(JSON.stringify(url.endsWith('/api/tags')
    ? { models: [{ name: 'remote:cloud', size: 10 }, { name: 'local:small', size: 10 }] }
    : { capabilities: ['completion'], remote_host: 'https://cloud.test' })));
  expect(await createOllamaClient({ fetch: request, env: {} }).status()).toMatchObject({ available: false });
  expect(request.mock.calls.every(([url]) => url.startsWith('http://127.0.0.1:11434/'))).toBe(true);
});
