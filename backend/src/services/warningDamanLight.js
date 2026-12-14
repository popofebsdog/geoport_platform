import { parse as parseHTML } from 'parse5';
import { parse as parseCSS } from 'postcss';
import { Op } from 'sequelize';
import { sequelize } from '../config/database.js';
import { PublicationAlert } from '../models/PublicationRecords.js';
import { WarningRegion } from '../models/WarningRegionLayer.js';
import { WarningSettings } from '../models/WarningSettings.js';
import { isValidUUID } from '../utils/validators.js';
import { MicroseismicApiService } from './externalApiService.js';
import { createWarningSourceClient } from './warningSourceClient.js';

const origin = 'http://140.113.21.54';
const lightPage = origin + '/GeoSlop/trafficlight.html';
const sourceUrls = new Set([lightPage, origin + '/GeoSlop/a_flag.json']);
const provider = 'collab-daman';
const snapshotTtl = 55000;
const fail = status => Object.assign(new Error('Daman light data unavailable'), { status });

const colors = ['red', 'yellow', 'green'];
const offColors = ['gray', 'grey', '#808080'];
const classes = node => (node.attrs?.find(attr => attr.name === 'class')?.value || '').split(/\s+/);
const text = node => node.childNodes?.filter(child => child.nodeName === '#text').map(child => child.value).join('') || '';

export function readDamanPageColor(html) {
  if (typeof html !== 'string' || Buffer.byteLength(html) > 32768) return null;
  try {
    const nodes = [parseHTML(html)];
    const boards = [], styles = [];
    let daman = false;
    for (let index = 0; index < nodes.length; index++) {
      const node = nodes[index];
      if (node.tagName === 'div' && classes(node).includes('trafficLight')) boards.push(node);
      if (node.tagName === 'style') styles.push(text(node));
      if (node.tagName === 'h3' && /[台臺]\s*7\s*線\s*49\.7\s*K\s*大曼/i.test(text(node))) daman = true;
      if (node.childNodes) nodes.push(...node.childNodes);
    }
    const lamps = boards[0]?.childNodes?.filter(node => node.tagName);
    if (!daman || boards.length !== 1 || lamps?.length !== colors.length || !lamps.every(lamp => lamp.tagName === 'span') ||
        !colors.every(color => lamps.filter(node => classes(node).includes(color)).length === 1)) return null;

    // The source encodes its display in three CSS animations, not in the numeric FLAG value.
    const css = parseCSS(styles.join('\n'));
    const active = [];
    for (const color of colors) {
      const animations = [], frames = [];
      css.walkRules(`.${color}`, rule => rule.walkDecls('animation-name', decl => { animations.push(decl.value); }));
      css.walkAtRules('keyframes', rule => { if (rule.params === color) frames.push(rule); });
      if (animations.length !== 1 || animations[0] !== color || frames.length !== 1) return null;
      const values = [];
      frames[0].walkDecls('background-color', decl => { values.push(decl.value.trim().toLowerCase()); });
      if (!values.length || values.some(value => value !== color && !offColors.includes(value))) return null;
      if (values.includes(color)) active.push(color);
    }
    return active.length === 1 ? active[0] : null;
  } catch {
    return null;
  }
}

export async function readDamanLightSnapshot(client, origin) {
  const flags = new MicroseismicApiService(origin, { httpClient: client });
  const [page, signal] = await Promise.allSettled([
    client.get(`${origin}/GeoSlop/trafficlight.html`),
    flags.getWarningFlags()
  ]);
  const html = page.status === 'fulfilled' && /^text\/html(?:\s*;|$)/i.test(page.value.headers?.['content-type'] || '') ? page.value : null;
  const report = signal.status === 'fulfilled' && signal.value.success ? signal.value : null;
  const station = Array.isArray(report?.data) && report.data.length === 1 ? report.data[0] : null;
  const daman = station?.Name === 'DAMANALARM' && station.RoadName === 'T7' && /^49\.7k$/i.test(station.RoadCode) &&
    station.Measurements?.length === 1 && station.Measurements[0]?.Name === 'FLAG';
  return {
    color: readDamanPageColor(html?.data),
    observedAt: daman ? report.observedAt : null
  };
}

async function loadPublishedRegion(regionId) {
  const region = await WarningRegion.findOne({
    where: { region_id: regionId, deleted_at: null }, attributes: ['region_code']
  });
  if (!region) return null;
  const settings = await WarningSettings.findByPk(regionId, { attributes: ['publishedVersion', 'published'] });
  return { code: region.region_code, published: settings?.publishedVersion ? settings.published : null };
}

function linkedLights(regionId, transaction) {
  return PublicationAlert.findAll({
    where: { region_id: regionId, deleted_at: null, metadata: { [Op.contains]: { externalLight: { provider } } } },
    attributes: ['light_id', 'metadata'], limit: 2, transaction
  });
}

async function loadBoundLight(regionId) {
  const lights = await linkedLights(regionId);
  return lights.length === 1 && sourceUrls.has(lights[0].metadata?.externalLight?.sourceUrl) ? lights[0].light_id : null;
}

async function saveLightBinding(regionId, lightId, sourceUrl) {
  return sequelize.transaction(async transaction => {
    // Lock the region so concurrent editors cannot bind two lights in the same region.
    const region = await WarningRegion.findOne({ where: { region_id: regionId, deleted_at: null },
      attributes: ['region_id'], transaction, lock: transaction.LOCK.UPDATE });
    if (!region) throw fail(404);
    const light = await PublicationAlert.findOne({ where: { light_id: lightId, region_id: regionId, deleted_at: null },
      attributes: ['light_id', 'metadata'], transaction, lock: transaction.LOCK.UPDATE });
    if (!light) throw fail(404);
    if (sourceUrl && (await linkedLights(regionId, transaction)).some(row => row.light_id !== lightId)) throw fail(409);
    const metadata = { ...light.metadata };
    if (sourceUrl) metadata.externalLight = { provider, sourceUrl };
    else if (metadata.externalLight?.provider === provider) delete metadata.externalLight;
    await light.update({ metadata }, { transaction });
    return { lightId, sourceUrl };
  });
}

export function createDamanTrafficLight({ loadRegion = loadPublishedRegion, loadLight = loadBoundLight,
  saveBinding = saveLightBinding, sourceClient = createWarningSourceClient(), now = Date.now } = {}) {
  let value, until = 0, pending;
  async function snapshot() {
    try {
      const client = await sourceClient.createHttpClient({ endpoint: origin }, AbortSignal.timeout(8000));
      return await readDamanLightSnapshot(client, origin);
    } catch {
      return { color: null, observedAt: null };
    }
  }
  async function authorize(regionId) {
    if (!isValidUUID(regionId)) throw fail(400);
    const region = await loadRegion(regionId);
    const source = region?.published?.sources?.microseismic;
    if (!['台7線', '臺7線', 'taiwan7'].includes(region?.code) || source?.enabled !== true ||
        ![origin, origin + '/'].includes(source.endpoint)) throw fail(404);
  }
  return {
    async trafficLight(regionId) {
      await authorize(regionId);
      const lightId = await loadLight(regionId);
      if (!lightId) return null;
      if (now() >= until) {
        pending ||= snapshot().then(next => {
          value = next;
          until = now() + snapshotTtl;
        }).finally(() => { pending = null; });
        await pending;
      }
      return { ...value, lightId };
    },
    async bindTrafficLight(regionId, lightId, input) {
      if (!isValidUUID(lightId) || typeof input !== 'string' || input.length > 256 || !sourceUrls.has(input.trim())) throw fail(400);
      await authorize(regionId);
      return saveBinding(regionId, lightId, input.trim());
    },
    async unbindTrafficLight(regionId, lightId) {
      if (!isValidUUID(lightId)) throw fail(400);
      await authorize(regionId);
      return saveBinding(regionId, lightId, null);
    }
  };
}

export const damanLight = createDamanTrafficLight();
