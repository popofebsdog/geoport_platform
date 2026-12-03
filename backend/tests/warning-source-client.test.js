import { jest, test, expect, beforeEach, afterEach } from '@jest/globals';
import http from 'node:http';
import { createWarningSourceClient, validateWarningEndpoint, validateWarningSource } from '../src/services/warningSourceClient.js';
import { MicroseismicApiService } from '../src/services/externalApiService.js';
import { assessWarningObservation, evaluateWarningRule, normalizeWarningObservation } from '../src/services/warningRuleEvaluator.js';

let oldLogLevel;
beforeEach(() => { oldLogLevel = process.env.LOG_LEVEL; process.env.LOG_LEVEL = 'silent'; });
afterEach(() => {
  if (oldLogLevel === undefined) delete process.env.LOG_LEVEL; else process.env.LOG_LEVEL = oldLogLevel;
  jest.restoreAllMocks();
});

test('only exact approved origins and clean origin-only endpoints are accepted', () => {
  expect(validateWarningEndpoint('http://140.113.21.54')).toBe('http://140.113.21.54');
  for (const endpoint of ['http://140.113.21.54.evil.test', 'http://140.113.21.54:90',
    'http://user:pass@140.113.21.54', 'file:///etc/passwd', 'http://127.0.0.1',
    'http://140.113.21.54/path', 'http://140.113.21.54?token=secret', 'http://140.113.21.54#fragment']) {
    expect(() => validateWarningEndpoint(endpoint)).toThrow();
  }
});

test('credential references never permit general process environment reads', () => {
  const env = { WARNING_API_ALLOWED_ORIGINS: 'https://140.113.21.54' };
  expect(() => validateWarningSource({ endpoint: 'https://140.113.21.54', credentialEnv: 'JWT_SECRET' }, env)).toThrow();
  expect(() => validateWarningSource({ endpoint: 'https://140.113.21.54', credentialEnv: 'WARNING_SOURCE_TOKEN_VALID' }, env)).not.toThrow();
});

test.each(['http://140.113.21.54', 'http://140.113.16.140', 'http://127.0.0.1:9000'])('credential reference on %s is rejected before reading a token or sending requests', async endpoint => {
  const readToken = jest.fn(() => 'test-only-token');
  const request = jest.fn();
  const env = { NODE_ENV: 'test', WARNING_API_ALLOWED_ORIGINS: endpoint, WARNING_API_ALLOWED_NETWORKS: '127.0.0.1/32' };
  Object.defineProperty(env, 'WARNING_SOURCE_TOKEN_FEED', { get: readToken });
  const source = { endpoint, credentialEnv: 'WARNING_SOURCE_TOKEN_FEED' };
  expect(() => validateWarningSource(source, env)).toThrow('WARNING_SOURCE_HTTPS_REQUIRED');
  await expect(createWarningSourceClient({ env, request }).collect('microseismic', source)).rejects.toThrow('WARNING_SOURCE_HTTPS_REQUIRED');
  expect(readToken).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

test('unauthenticated HTTP compatibility does not add an authorization header', async () => {
  const request = jest.fn().mockResolvedValue({ status: 200, data: 'safe', headers: {} });
  const transport = await createWarningSourceClient({ env: {}, request }).createHttpClient({ endpoint: 'http://140.113.21.54' });
  await transport.get('http://140.113.21.54/GeoSlop/a_flag.json');
  expect(request.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
});

test('DNS resolution must be pinned to an explicitly approved network', async () => {
  const client = createWarningSourceClient({ env: { WARNING_API_ALLOWED_ORIGINS: 'https://feed.example',
    WARNING_API_ALLOWED_NETWORKS: '140.113.21.54/32' }, lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
  await expect(client.createHttpClient({ endpoint: 'https://feed.example' })).rejects.toThrow('destination');
});

test('production cannot opt into private or loopback networks', async () => {
  const client = createWarningSourceClient({ env: { NODE_ENV: 'production', WARNING_API_ALLOWED_ORIGINS: 'http://127.0.0.1',
    WARNING_API_ALLOWED_NETWORKS: '127.0.0.0/8' } });
  await expect(client.createHttpClient({ endpoint: 'http://127.0.0.1' })).rejects.toThrow('destination');
});

test('pinned lookup, verified TLS, no proxy/redirect and bounded bytes are enforced', async () => {
  const request = jest.fn().mockResolvedValue({ status: 200, data: 'safe', headers: {} });
  const client = createWarningSourceClient({ env: { WARNING_API_ALLOWED_ORIGINS: 'https://feed.example',
    WARNING_API_ALLOWED_NETWORKS: '140.113.21.54/32' }, lookup: async () => [{ address: '140.113.21.54', family: 4 }], request });
  const transport = await client.createHttpClient({ endpoint: 'https://feed.example' });
  expect(await transport.get('https://feed.example/rain/2026.txt')).toMatchObject({ data: 'safe' });
  const options = request.mock.calls[0][1];
  expect(options).toMatchObject({ maxRedirects: 0, proxy: false, maxContentLength: 1048576, maxBodyLength: 1048576 });
  expect(options.httpsAgent.options.rejectUnauthorized).toBe(true);
  const pinned = await new Promise((resolve, reject) => options.httpsAgent.options.lookup('feed.example', {}, (error, address) => error ? reject(error) : resolve(address)));
  expect(pinned).toBe('140.113.21.54');
  await expect(transport.get('https://evil.example/rain')).rejects.toThrow();
  request.mockResolvedValue({ status: 302, headers: { location: 'http://127.0.0.1' }, data: '' });
  await expect(transport.get('https://feed.example/rain')).rejects.toThrow('WARNING_SOURCE_HTTP');
});

test('transport strips request errors, reflected tokens and response headers', async () => {
  const secret = 'very-secret-token';
  const request = jest.fn().mockRejectedValue(new Error(`Bearer ${secret}`));
  const env = { WARNING_SOURCE_TOKEN_FEED: secret, WARNING_API_ALLOWED_ORIGINS: 'https://140.113.21.54' };
  const client = createWarningSourceClient({ env, request });
  const transport = await client.createHttpClient({ endpoint: 'https://140.113.21.54', credentialEnv: 'WARNING_SOURCE_TOKEN_FEED' });
  await expect(transport.get('https://140.113.21.54/GeoSlop/a_flag.json')).rejects.toThrow(/^WARNING_SOURCE_REQUEST_FAILED$/);
  request.mockResolvedValue({ status: 200, data: { value: secret }, headers: { authorization: secret } });
  await expect(transport.get('https://140.113.21.54/GeoSlop/a_flag.json')).rejects.toThrow('WARNING_SOURCE_SECRET_IN_RESPONSE');
  expect(request.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${secret}`);
});

test('managed fixed adapter uses only injected transport; legacy does not import managed transport', async () => {
  const get = jest.fn().mockResolvedValue({ data: { warnings: [], alerts: [], timestamp: '2026-12-03T00:00:00Z' } });
  const adapter = new MicroseismicApiService('http://140.113.21.54', { httpClient: { get } });
  expect(await adapter.getWarningFlags()).toMatchObject({ success: true });
  expect(get).toHaveBeenCalledTimes(1);
});

test('real isolated HTTP fixture refuses redirect and over-limit streamed body', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { Location: 'http://140.113.21.54/' }); res.end(); }
    else { res.writeHead(200); res.end('x'.repeat(1048577)); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const client = createWarningSourceClient({ env: { NODE_ENV: 'test', WARNING_API_ALLOWED_ORIGINS: endpoint,
      WARNING_API_ALLOWED_NETWORKS: '127.0.0.1/32' } });
    const transport = await client.createHttpClient({ endpoint });
    await expect(transport.get(`${endpoint}/redirect`)).rejects.toThrow();
    await expect(transport.get(`${endpoint}/large`)).rejects.toThrow();
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('managed adapters refuse numeric prefixes rather than silently converting malformed readings to zero', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const instant = new Date();
  const date = instant.toISOString().replace(/\.\d{3}Z$/, '');
  const request = jest.fn().mockResolvedValue({ status: 200, headers: {}, data:
    `time[hr] volt[mV] RSSI[dBm] rain[mm] crain[mm] JulianDay datetime epoch flag\n0 10000 -63 0junk 0 321 ${date} ${Math.floor(instant.getTime() / 1000)} 1` });
  const client = createWarningSourceClient({ env: {}, request });
  const result = await client.collect('rainfall', { endpoint: 'http://140.113.16.140' });
  expect(result.success).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});

test('managed fixed rainfall adapter parses real zero readings without using legacy transport', async () => {
  const instant = new Date();
  const date = instant.toISOString().replace(/\.\d{3}Z$/, '');
  const request = jest.fn().mockResolvedValue({ status: 200, headers: {}, data:
    `time[hr] volt[mV] RSSI[dBm] rain[mm] crain[mm] JulianDay datetime epoch flag\n0 10000 -63 0 0 321 ${date} ${Math.floor(instant.getTime() / 1000)} 1` });
  const result = await createWarningSourceClient({ env: {}, request }).collect('rainfall', { endpoint: 'http://140.113.16.140' });
  expect(result).toMatchObject({ success: true, data: { hourly: 0, observedAt: expect.any(String) } });
  expect(request).toHaveBeenCalledTimes(1);
});

test('managed PGA refuses malformed waveform samples without changing the legacy parser', async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  const request = jest.fn().mockResolvedValue({ status: 200, headers: {}, data:
    `# StartTime: ${new Date().toISOString()}\n#DataSequence:\n0 0junk 0 0` });
  const result = await createWarningSourceClient({ env: {}, request }).collect('earthquake', { endpoint: 'http://140.113.16.140' });
  expect(result.success).toBe(false);
});

test('24-hour accumulated and latest hourly rules evaluate actual legacy parser JSON across two daily files', async () => {
  const instant = new Date(Math.floor(Date.now() / 1000) * 1000);
  const files = new Map();
  const localDay = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  for (let hours = 24; hours >= 0; hours--) {
    const date = new Date(instant.getTime() - hours * 3600000);
    const key = `/rain/${localDay(date)}.txt`;
    const rows = files.get(key) || ['time[hr] volt[mV] RSSI[dBm] rain[mm] crain[mm] JulianDay datetime epoch flag'];
    rows.push(`0 10000 -63 1 ${24 - hours} 321 ${date.toISOString().replace(/\.000Z$/, '')} ${date.getTime() / 1000} 1`);
    files.set(key, rows);
  }
  const request = jest.fn(async target => ({ status: files.has(new URL(target).pathname) ? 200 : 404,
    headers: {}, data: files.get(new URL(target).pathname)?.join('\n') || '' }));
  const client = createWarningSourceClient({ env: {}, request });
  const source = { enabled: true, endpoint: 'http://140.113.16.140', staleSeconds: 600 };
  const rule = { enabled: true, metric: 'accumulated', windowHours: 24, yellow: 25, red: 50, triggerSeconds: 0, recoverySeconds: 0 };
  const result = await client.collect('rainfall', source, { rule });
  const observation = normalizeWarningObservation('rainfall', result);
  expect(request).toHaveBeenCalledTimes(2);
  expect(result.data.timeSeries).toHaveLength(25);
  expect(evaluateWarningRule({ kind: 'rainfall', source, rule, observation, now: instant })).toMatchObject({ level: 'normal', value: 24 });
  expect(evaluateWarningRule({ kind: 'rainfall', source, rule: { ...rule, metric: 'hourly' }, observation, now: instant })).toMatchObject({ level: 'normal', value: 1 });
});

test('malformed optional PGA legend cannot override waveform evidence or become normal', async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  const request = jest.fn(async target => ({ status: 200, headers: {}, data: target.endsWith('tmp.legend')
    ? 'L 12p,Helvetica CB PGA 0junk gal'
    : `# StartTime: ${new Date().toISOString()}\n#DataSequence:\n0 11 0 0` }));
  const result = await createWarningSourceClient({ env: {}, request }).collect('earthquake', { endpoint: 'http://140.113.16.140' });
  expect(result.success).toBe(false);
});

test.each([
  '<html><body>upstream unavailable</body></html>', '', 'unrecognized response',
  'No,DateTime(UTC+0),Time(sec),Type\n<html>upstream unavailable</html>',
  'No,DateTime(UTC+0),Time(sec),Type\n1,unparseable-row'
])('invalid microseismic catalog cannot masquerade as an empty successful feed: %s', async catalog => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  const instant = new Date();
  const request = jest.fn(async target => ({ status: 200, headers: {}, data: target.endsWith('a_flag.json')
    ? JSON.stringify([{ Measurements: [{ Value: 0, TimeStamp: instant.toISOString() }] }]) : catalog }));
  const source = { enabled: true, endpoint: 'http://140.113.21.54', staleSeconds: 600 };
  const result = await createWarningSourceClient({ env: {}, request }).collect('microseismic', source);
  const observation = normalizeWarningObservation('microseismic', result);
  expect(result.success).toBe(false);
  expect(assessWarningObservation({ kind: 'microseismic', source, observation, now: new Date() }).dataStatus).not.toBe('ok');
  expect(evaluateWarningRule({ kind: 'microseismic', source, observation, previous: { level: 'high' }, now: new Date(),
    rule: { enabled: true, warningTypes: ['TYPE A'], alertTypes: ['TYPE B'], triggerSeconds: 0, recoverySeconds: 0 }
  })).toMatchObject({ level: 'high', candidateLevel: null });
});

test('valid header-only microseismic catalog is genuine empty observation data', async () => {
  const instant = new Date();
  const request = jest.fn(async target => ({ status: 200, headers: {}, data: target.endsWith('a_flag.json')
    ? JSON.stringify([{ Measurements: [{ Value: 0, TimeStamp: instant.toISOString() }] }])
    : ' No , DateTime(UTC+0) , Time(sec) , Type \r\n' }));
  const source = { enabled: true, endpoint: 'http://140.113.21.54', staleSeconds: 600 };
  const result = await createWarningSourceClient({ env: {}, request }).collect('microseismic', source);
  const observation = normalizeWarningObservation('microseismic', result);
  expect(result).toMatchObject({ success: true, data: { catalog: { records: [], count: 0 } } });
  expect(assessWarningObservation({ kind: 'microseismic', source, observation, now: new Date() }).dataStatus).toBe('ok');
  expect(evaluateWarningRule({ kind: 'microseismic', source, observation, now: new Date(),
    rule: { enabled: true, warningTypes: ['TYPE A'], alertTypes: ['TYPE B'], triggerSeconds: 0, recoverySeconds: 0 }
  })).toMatchObject({ level: 'normal' });
});

test('valid fixed catalog event rows still pass managed validation and retain their type', async () => {
  const instant = new Date();
  const eventTime = instant.toISOString().slice(0, 19).replace('T', '-').replaceAll(':', '-');
  const request = jest.fn(async target => ({ status: 200, headers: {}, data: target.endsWith('a_flag.json')
    ? JSON.stringify([{ Measurements: [{ Value: 0, TimeStamp: instant.toISOString() }] }])
    : `No,DateTime(UTC+0),Time(sec),Type\n1,${eventTime},+   81.0000000,TYPE B` }));
  const source = { enabled: true, endpoint: 'http://140.113.21.54', staleSeconds: 600 };
  const result = await createWarningSourceClient({ env: {}, request }).collect('microseismic', source);
  expect(result).toMatchObject({ success: true, data: { catalog: { count: 1 } } });
  expect(evaluateWarningRule({ kind: 'microseismic', source, observation: normalizeWarningObservation('microseismic', result), now: new Date(),
    rule: { enabled: true, warningTypes: ['TYPE A'], alertTypes: ['TYPE B'], triggerSeconds: 0, recoverySeconds: 0 }
  })).toMatchObject({ level: 'high' });
});

test.each(['1 0 0 0\n0 0 0 0', '-1 0 0 0'])('real adapter waveform %s cannot recover high alert even with fresh zero PGA', async samples => {
  const timestamp = new Date().toISOString();
  const request = jest.fn(async target => ({ status: 200, headers: {}, data: target.endsWith('tmp.legend')
    ? 'L 12p,Helvetica CB PGA 0 gal' : `# StartTime: ${timestamp}\n#DataSequence:\n${samples}` }));
  const source = { enabled: true, endpoint: 'http://140.113.16.140', staleSeconds: 600 };
  const result = await createWarningSourceClient({ env: {}, request }).collect('earthquake', source);
  expect(result.success).toBe(true);
  const observation = normalizeWarningObservation('earthquake', result);
  expect(assessWarningObservation({ kind: 'earthquake', source, observation, now: new Date() }).dataStatus).toBe('invalid');
  expect(evaluateWarningRule({ kind: 'earthquake', source, observation, now: new Date(), previous: { level: 'high' },
    rule: { enabled: true, metric: 'pga', yellow: 5, red: 10, triggerSeconds: 0, recoverySeconds: 0 }
  })).toMatchObject({ level: 'high', dataStatus: 'invalid' });
});
