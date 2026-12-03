const fail = () => Object.assign(new Error('本機 Ollama 暫時無法使用，請確認服務與模型'), { status: 503 });
const localModel = value => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/cloud|[\x00-\x20]/i.test(value);

export function createOllamaClient({ env = process.env, fetch: request = globalThis.fetch } = {}) {
  const port = env.GIS_AI_OLLAMA_PORT || '11434';
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw fail();
  const origin = `http://127.0.0.1:${Number(port)}`;
  let cached;
  async function json(path, body, signal, timeout = 5000) {
    try {
      const response = await request(origin + path, { method: body ? 'POST' : 'GET', redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
        headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (!response.ok || Number(response.headers.get('content-length')) > 1048576) throw fail();
      const chunks = []; let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 1048576) throw fail();
        chunks.push(Buffer.from(chunk));
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch { if (signal?.aborted) throw signal.reason; throw fail(); }
  }
  async function status(signal) {
    if (cached && cached.until > Date.now()) return cached.value;
    let value = { available: false, provider: 'Ollama', model: '', message: '請啟動本機 Ollama，並安裝支援工具呼叫的本機模型' };
    try {
      const tags = await json('/api/tags', null, signal);
      const candidates = (tags.models || []).filter(item => localModel(item.name) && item.size > 0 && (!env.GIS_AI_MODEL || item.name === env.GIS_AI_MODEL)).slice(0, 8);
      for (const candidate of candidates) {
        const info = await json('/api/show', { model: candidate.name }, signal);
        if (!info.remote_model && !info.remote_host && info.capabilities?.includes('tools') && info.capabilities.includes('completion')) {
          value = { available: true, provider: 'Ollama', model: candidate.name, message: '' }; break;
        }
      }
    } catch {
      if (signal?.aborted) throw signal.reason;
      // An unavailable local service is a configuration state, never a cloud fallback.
    }
    cached = { value, until: Date.now() + (value.available ? 30000 : 3000) };
    return value;
  }
  return { status, async chat(model, messages, tools, signal) {
    const info = await status(signal);
    if (!info.available || model !== info.model) throw fail();
    const result = await json('/api/chat', { model, messages, tools, stream: false, think: false,
      keep_alive: '5m', options: { num_predict: 512, num_ctx: 8192, temperature: 0 } }, signal, 90000);
    if (result.done_reason === 'length') throw Object.assign(new Error('模型回答未完成，請縮小問題後重試'), { status: 422 });
    if (!result.done || result.message?.role !== 'assistant') throw fail();
    return result.message;
  } };
}
