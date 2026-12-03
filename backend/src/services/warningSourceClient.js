import axios from 'axios';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { fetchRegionMonitoring } from './regionMonitoringService.js';
import { hasWarningCatalogHeaders } from './warningRuleEvaluator.js';

export const WARNING_KINDS = Object.freeze(['microseismic', 'rainfall', 'earthquake']);
const DEFAULT_ORIGINS = ['http://140.113.21.54', 'http://140.113.16.140'];
const DEFAULT_NETWORKS = ['140.113.21.54/32', '140.113.16.140/32'];
const MAX_BYTES = 1048576;
const split = value => typeof value === 'string' ? value.split(',').map(item => item.trim()).filter(Boolean) : [];
const fail = code => Object.assign(new Error(code), { status: 400, statusCode: 400 });

function originUrl(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) throw fail('WARNING_SOURCE_INVALID_ENDPOINT');
  let url;
  try { url = new URL(endpoint); } catch { throw fail('WARNING_SOURCE_INVALID_ENDPOINT'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw fail('WARNING_SOURCE_INVALID_ENDPOINT');
  }
  return url;
}

export function validateWarningEndpoint(endpoint, env = process.env) {
  const url = originUrl(endpoint);
  const approved = new Set([...DEFAULT_ORIGINS, ...split(env.WARNING_API_ALLOWED_ORIGINS).map(item => originUrl(item).origin)]);
  if (!approved.has(url.origin)) throw fail('WARNING_SOURCE_ORIGIN_NOT_APPROVED');
  return url.origin;
}

export function validateWarningSource(source, env = process.env) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw fail('WARNING_SOURCE_INVALID');
  const endpoint = validateWarningEndpoint(source.endpoint, env);
  if (source.credentialEnv && (typeof source.credentialEnv !== 'string' || !/^WARNING_SOURCE_TOKEN_[A-Z0-9_]{1,100}$/.test(source.credentialEnv))) {
    throw fail('WARNING_SOURCE_INVALID_CREDENTIAL_REFERENCE');
  }
  if (source.credentialEnv && new URL(endpoint).protocol !== 'https:') throw fail('WARNING_SOURCE_HTTPS_REQUIRED');
  return { ...source, endpoint };
}

function networkList(networks) {
  const list = new BlockList();
  for (const network of networks) {
    const [address, prefix, extra] = network.split('/');
    const family = isIP(address);
    const bits = prefix === undefined ? family === 4 ? 32 : 128 : Number(prefix);
    if (!family || extra !== undefined || !Number.isInteger(bits) || bits < 0 || bits > (family === 4 ? 32 : 128)) throw fail('WARNING_SOURCE_INVALID_NETWORK');
    list.addSubnet(address, bits, family === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
}

const unsafe = networkList(['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4', '::/96', '64:ff9b::/96',
  '100::/64', '2001::/23', '2002::/16', 'fc00::/7', 'fe80::/10', 'ff00::/8']);

const numeric = value => typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value));

function validateFeedText(kind, target, data) {
  const path = new URL(target).pathname;
  if (typeof data !== 'string') throw fail('WARNING_SOURCE_INVALID_FEED');
  const lines = data.split('\n').map(line => line.trim()).filter(Boolean);
  if (kind === 'microseismic' && path.endsWith('.csv')) {
    if (!hasWarningCatalogHeaders(lines[0]?.split(','))) throw fail('WARNING_SOURCE_INVALID_FEED');
    for (const line of lines.slice(1)) {
      const parts = line.split(',').map(value => value.trim());
      if (parts.length !== 4 || !/^\d+$/.test(parts[0]) || !parts[1] || !numeric(parts[2].replace(/\s+/g, '')) || !parts[3]) {
        throw fail('WARNING_SOURCE_INVALID_FEED');
      }
    }
  }
  if (kind === 'rainfall' && path.endsWith('.txt')) {
    for (const line of lines.filter(item => !item.startsWith('time[hr]'))) {
      const parts = line.split(/\s+/);
      const values = parts.length === 9 ? [...parts.slice(0, 6), ...parts.slice(7)] : parts.length === 3 ? parts.slice(1) : [];
      if (!values.length || !values.every(numeric)) throw fail('WARNING_SOURCE_INVALID_FEED');
    }
  }
  if (kind === 'earthquake' && path.endsWith('.txt')) {
    for (const line of lines.filter(item => !item.startsWith('#'))) {
      const parts = line.split(/\s+/);
      if (parts.length !== 4 || !parts.every(numeric)) throw fail('WARNING_SOURCE_INVALID_FEED');
    }
  }
  if (kind === 'earthquake' && path.endsWith('/tmp.legend')) {
    const pga = data.match(/\bPGA[:\s]+(\S+)/i);
    if (!pga || !numeric(pga[1]) || Number(pga[1]) < 0) throw fail('WARNING_SOURCE_INVALID_FEED');
  }
}

export function createWarningSourceClient({ env = process.env, lookup = hostname => dns.lookup(hostname, { all: true }),
  request = (url, options) => axios.get(url, options), fetchMonitoring = fetchRegionMonitoring } = {}) {
  async function createHttpClient(input, signal) {
    const source = validateWarningSource(input, env);
    const url = new URL(source.endpoint);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const networks = networkList([...DEFAULT_NETWORKS, ...split(env.WARNING_API_ALLOWED_NETWORKS)]);
    let addresses;
    try { addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await lookup(hostname); }
    catch { throw fail('WARNING_SOURCE_DNS_FAILED'); }
    if (!Array.isArray(addresses) || !addresses.length || addresses.some(item => {
      const family = isIP(item.address);
      if (!family || (family === 6 && item.address.toLowerCase().startsWith('::ffff:'))) return true;
      const type = family === 4 ? 'ipv4' : 'ipv6';
      return !networks.check(item.address, type) || (env.NODE_ENV !== 'test' && unsafe.check(item.address, type));
    })) throw fail('WARNING_SOURCE_destination_NOT_APPROVED');

    // Resolve once, validate every answer, and pin the socket lookup to that answer.
    const pinned = addresses[0];
    const pinnedLookup = (_host, options, callback) => {
      if (typeof options === 'function') { callback = options; options = {}; }
      callback(null, options?.all ? [{ address: pinned.address, family: isIP(pinned.address) }] : pinned.address, isIP(pinned.address));
    };
    const httpAgent = new http.Agent({ lookup: pinnedLookup, keepAlive: false });
    const httpsAgent = new https.Agent({ lookup: pinnedLookup, keepAlive: false, rejectUnauthorized: true });
    let token = '';
    if (source.credentialEnv) {
      token = env[source.credentialEnv];
      if (typeof token !== 'string' || !token || token.length > 8192 || /[\r\n]/.test(token)) throw fail('WARNING_SOURCE_CREDENTIAL_UNAVAILABLE');
    }
    return {
      async get(target, options = {}) {
        const targetUrl = new URL(target);
        if (targetUrl.origin !== url.origin || targetUrl.username || targetUrl.password) throw fail('WARNING_SOURCE_ORIGIN_NOT_APPROVED');
        let response;
        try {
          response = await request(targetUrl.href, {
            responseType: options.responseType || 'text', transformResponse: [data => data],
            signal: signal || options.signal || AbortSignal.timeout(10000), timeout: 10000,
            maxRedirects: 0, maxContentLength: MAX_BYTES, maxBodyLength: MAX_BYTES,
            proxy: false, httpAgent, httpsAgent, validateStatus: () => true,
            headers: { 'Accept-Encoding': 'identity', ...(token ? { Authorization: `Bearer ${token}` } : {}) }
          });
        } catch { throw fail('WARNING_SOURCE_REQUEST_FAILED'); }
        if (response.status < 200 || response.status >= 300) {
          const error = fail('WARNING_SOURCE_HTTP');
          error.response = { status: response.status };
          throw error;
        }
        const encoded = typeof response.data === 'string' || Buffer.isBuffer(response.data) ? response.data : JSON.stringify(response.data);
        if (Buffer.byteLength(encoded ?? '') > MAX_BYTES) throw fail('WARNING_SOURCE_BODY_TOO_LARGE');
        if (token && String(encoded).includes(token)) throw fail('WARNING_SOURCE_SECRET_IN_RESPONSE');
        return { data: response.data, headers: { 'content-type': response.headers?.['content-type'] } };
      }
    };
  }

  return {
    createHttpClient,
    async collect(kind, source, { rule } = {}) {
      if (!WARNING_KINDS.includes(kind)) throw fail('WARNING_SOURCE_INVALID_KIND');
      const signal = AbortSignal.timeout(25000);
      // DNS resolution is also bounded by the shared collection deadline.
      let onAbort;
      try {
        const httpClient = await Promise.race([createHttpClient(source, signal), new Promise((_, reject) => {
          onAbort = () => reject(fail('WARNING_SOURCE_TIMEOUT'));
          signal.addEventListener('abort', onAbort, { once: true });
        })]);
        let invalidFeed = false;
        const guardedClient = { async get(target, options) {
          const response = await httpClient.get(target, options);
          if (kind === 'rainfall' || kind === 'earthquake' || (kind === 'microseismic' && new URL(target).pathname.endsWith('.csv'))) {
            try { validateFeedText(kind, target, response.data); }
            catch (error) { invalidFeed = true; throw error; }
          }
          return response;
        } };
        const fetch = query => fetchMonitoring('managed', kind, { [kind]: source }, query, { httpClient: guardedClient, signal });
        const result = await fetch({});
        if (invalidFeed) return { ...result, success: false, dataStatus: 'error' };
        if (kind !== 'rainfall' || rule?.metric !== 'accumulated' || !Number.isInteger(rule.windowHours) || rule.windowHours < 1 || rule.windowHours > 168 || !result.success) return result;
        const end = new Date(result.data?.observedAt).getTime();
        const day = result.data?.date;
        if (!Number.isFinite(end) || !/^\d{4}-\d{2}-\d{2}$/.test(day || '')) return result;
        const start = end - rule.windowHours * 3600000;
        const rows = [...(result.data.timeSeries || [])];
        for (let offset = 1; offset <= Math.ceil(rule.windowHours / 24); offset++) {
          if (rows.some(row => new Date(row.observedAt).getTime() <= start)) break;
          const date = new Date(`${day}T12:00:00Z`);
          date.setUTCDate(date.getUTCDate() - offset);
          const previous = await fetch({ date: date.toISOString().slice(0, 10) });
          if (!previous.success) {
            if (previous.data?.statusCode === 404) break;
            return { ...result, success: false, dataStatus: 'error' };
          }
          rows.push(...(previous.data.timeSeries || []));
        }
        const unique = new Map();
        for (const row of rows) {
          const existing = unique.get(row.observedAt);
          if (existing && (existing.accumulated !== row.accumulated || existing.hourly !== row.hourly)) return { ...result, success: false, dataStatus: 'error' };
          unique.set(row.observedAt, row);
        }
        const timeSeries = [...unique.values()].sort((a, b) => new Date(a.observedAt) - new Date(b.observedAt));
        return { ...result, data: { ...result.data, timeSeries, time_series: timeSeries,
          values: timeSeries.map(row => row.hourly), hourly_values: timeSeries.map(row => row.hourly),
          labels: timeSeries.map(row => row.datetime || row.time) } };
      } finally { if (onAbort) signal.removeEventListener('abort', onAbort); }
    }
  };
}
