import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cliPath, CLI_VERSION } from '../../../scripts/install-rustgis-cli.mjs';
import { parseVectorFile } from './vectorFileService.js';
import yauzl from 'yauzl';

const run = promisify(execFile);
export const MAX_VECTOR_BYTES = 64 * 1024 * 1024;
const fail = (status, message) => Object.assign(new Error(message), { status });
const executable = () => process.env.RUSTGIS_CLI_PATH || cliPath;
let active = 0;
const waiting = [];

async function validateShapeArchive(filename) {
  let archive;
  try {
    archive = await yauzl.openPromise(filename, { strictFileNames: true, validateEntrySizes: true });
    if (archive.entryCount > 500) throw fail(413, 'Archive has too many members');
    let declared = 0, expanded = 0;
    const names = new Set(), groups = new Map();
    for await (const entry of archive.eachEntry()) {
      const name = entry.fileName;
      const key = name.normalize('NFC').toLowerCase();
      if (names.has(key) || /[\x00-\x1f\x7f\\:%]/.test(name) || name.startsWith('/') || name.split('/').includes('..') ||
          entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod) || ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000) throw fail(422, 'Unsafe archive member');
      names.add(key);
      declared += entry.uncompressedSize;
      if (!Number.isSafeInteger(declared) || declared > MAX_VECTOR_BYTES) throw fail(413, 'Expanded archive exceeds 64 MB');
      if (name.endsWith('/')) continue;
      const ext = path.posix.extname(key);
      if (!['.shp', '.dbf', '.shx', '.prj', '.cpg', '.sbn', '.sbx', '.qix', '.xml', '.txt'].includes(ext)) throw fail(422, 'Expected Shapefile archive');
      if (['.shp', '.dbf', '.shx', '.prj', '.cpg'].includes(ext)) {
        const stem = key.slice(0, -ext.length);
        if (!groups.has(stem)) groups.set(stem, new Set());
        groups.get(stem).add(ext);
      }
      const stream = await archive.openReadStreamPromise(entry);
      for await (const chunk of stream) {
        expanded += chunk.length;
        if (expanded > MAX_VECTOR_BYTES) throw fail(413, 'Expanded archive exceeds 64 MB');
      }
    }
    if (!groups.size || [...groups.values()].some(parts => !['.shp', '.dbf', '.shx', '.prj'].every(ext => parts.has(ext)))) throw fail(422, 'Incomplete Shapefile archive');
  } catch (error) {
    if ([413, 422].includes(error.status)) throw error;
    throw fail(422, 'Invalid Shapefile archive');
  } finally { archive?.close(); }
}

async function native(args, { input, signal, home } = {}) {
  signal?.throwIfAborted();
  if (active >= 2) {
    if (waiting.length >= 8) throw fail(503, 'RustGIS is busy, retry later');
    await new Promise((resolve, reject) => {
      const resume = () => { signal?.removeEventListener('abort', cancel); resolve(); };
      const cancel = () => { const index = waiting.indexOf(resume); if (index >= 0) waiting.splice(index, 1); reject(signal.reason); };
      waiting.push(resume);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  } else active++;
  try {
    const work = run(executable(), [...args, '--no-plugins', '--worldview', 'default', '--threads', '2'], {
      timeout: 120000, maxBuffer: 4 * 1024 * 1024,
      signal, env: { PATH: process.env.PATH, HOME: home || process.env.HOME, TMPDIR: home || process.env.TMPDIR, LANG: 'en_US.UTF-8' }
    });
    if (input !== undefined) work.child.stdin.end(input);
    const result = await work;
    return result;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (error.code === 'ENOENT' || error.code === 'EACCES') throw fail(503, 'RustGIS CLI is not configured');
    if (error.killed) throw fail(422, 'RustGIS processing timed out');
    throw fail(422, 'RustGIS could not read or export this data without loss');
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

// Only these native reads are reachable by the assistant; never accept an engine command id.
export async function readVectorAttributes(geojson, options = {}, signal) {
  const { operation, limit = 10, fields, where = '', orderBy, descending = false, field } = options;
  if (!['schema', 'features', 'statistics'].includes(operation) || Object.keys(options).some(key =>
    !['operation', 'limit', 'fields', 'where', 'orderBy', 'descending', 'field'].includes(key)) ||
    !Number.isInteger(limit) || limit < 1 || limit > 20 || typeof where !== 'string' || where.length > 500 || /[;\x00-\x1f]/.test(where) ||
    typeof descending !== 'boolean' || (fields !== undefined && (!Array.isArray(fields) || fields.length > 8 || fields.some(value => typeof value !== 'string' || !value || value.length > 100))) ||
    (orderBy !== undefined && (typeof orderBy !== 'string' || !orderBy || orderBy.length > 100)) ||
    (operation === 'statistics' && (typeof field !== 'string' || !field || field.length > 100))) throw fail(400, 'Invalid read parameters');
  const text = JSON.stringify(geojson);
  if (geojson?.type !== 'FeatureCollection' || !Array.isArray(geojson.features) || Buffer.byteLength(text) > MAX_VECTOR_BYTES) throw fail(413, 'Vector exceeds limit');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-ai-read-'));
  try {
    const filename = path.join(directory, 'source.geojson');
    await fs.writeFile(filename, text, { mode: 0o600, flag: 'wx' });
    const table = geojson.features.length ? { layer: '1' } : { table: '1' };
    const columns = fields || [...new Set(geojson.features.slice(0, 100).flatMap(feature => Object.keys(feature.properties || {})))].slice(0, 8);
    const tool = operation === 'schema' ? { name: 'list_layers', arguments: {} }
      : operation === 'features' ? { name: 'read_features', arguments: { ...table, fields: columns, where, limit, descending, ...(orderBy ? { order_by: orderBy } : {}) } }
        : { name: 'run_command', arguments: { command: 'table.statistics', params: { ...table, field } } };
    const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: tool }) + '\n';
    const { stdout } = await native(['mcp', '--data', filename], { input, signal, home: directory });
    const reply = stdout.trim().split('\n').map(line => JSON.parse(line)).find(value => value.id === 1);
    if (reply?.error || reply?.result?.isError || !reply?.result?.content?.[0]?.text) throw fail(422, 'Native read failed');
    const result = JSON.parse(reply.result.content[0].text);
    if (operation !== 'schema') return result;
    const item = result.layers?.[0] || result.tables?.[0] || {};
    // Native summaries use display labels; keep field names separate from their types for tool calls.
    const schema = (item.fields || []).map(label => {
      const match = /^(.*) \(([^()]+)\)$/.exec(label);
      return { name: match ? match[1] : label, type: match ? match[2] : null };
    });
    return { features: item.features ?? geojson.features.length, fields: schema, extent: item.extent || null, type: item.type || null };
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

export async function engineInfo() {
  try {
    const { stdout } = await native(['run', '--cmd', 'info.project']);
    const project = JSON.parse(stdout);
    return { name: 'RustGIS', version: CLI_VERSION, available: Array.isArray(project.layers) };
  } catch { return { name: 'RustGIS', version: CLI_VERSION, available: false }; }
}

function checkedPoints(points, minimum, maximum = 1000, geographic = true) {
  if (!Array.isArray(points) || points.length < minimum || points.length > maximum || points.some(point =>
    !Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite) ||
    (geographic ? Math.abs(point[0]) > 180 || Math.abs(point[1]) > 90 : point.some(value => Math.abs(value) > 100000000)))) {
    throw fail(400, 'Invalid coordinate list');
  }
  return points;
}

export async function measureGeometry({ kind, points } = {}) {
  if (!['distance', 'area'].includes(kind)) throw fail(400, 'Unsupported measurement');
  checkedPoints(points, kind === 'area' ? 3 : 2);
  const { stdout } = await native(['run', '--cmd', `raster.measure=${JSON.stringify({ kind, points })}`]);
  const result = JSON.parse(stdout);
  const keys = kind === 'area' ? ['squareMetres', 'perimeterMetres'] : ['metres'];
  if (keys.some(key => !Number.isFinite(result[key]) || result[key] < 0)) throw fail(422, 'Invalid measurement result');
  return { kind, ...Object.fromEntries(keys.map(key => [key, result[key]])) };
}

export async function geometryFromCoordinates({ type, crs, points } = {}) {
  if (!['Point', 'LineString', 'Polygon'].includes(type) || !['EPSG:4326', 'EPSG:3826'].includes(crs)) throw fail(400, 'Unsupported geometry or CRS');
  checkedPoints(points, { Point: 1, LineString: 2, Polygon: 3 }[type], type === 'Point' ? 1 : 1000, crs === 'EPSG:4326');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-coordinate-tool-'));
  try {
    const output = path.join(directory, 'points.geojson');
    const args = ['run', '--strict'];
    points.forEach(([x, y], index) => args.push('--cmd', `edit.addPoint=${JSON.stringify({ x, y, crs, name: `vertex-${index}` })}`));
    args.push('--cmd', `share.exportLayer=${JSON.stringify({ path: output })}`);
    await native(args);
    const data = await readGeoJSON(output);
    const byName = new Map(data.features.map(feature => [feature.properties?.name, feature.geometry]));
    const converted = points.map((_point, index) => byName.get(`vertex-${index}`));
    if (data.features.length !== points.length || converted.some(geometry => geometry?.type !== 'Point')) throw fail(422, 'Coordinate conversion lost a vertex');
    const coordinates = converted.map(geometry => geometry.coordinates);
    if (type === 'Point') return { type, coordinates: coordinates[0] };
    if (type === 'LineString') {
      if (!(await measureGeometry({ kind: 'distance', points: coordinates })).metres) throw fail(400, 'Line needs distinct points');
      return { type, coordinates };
    }
    if (!(await measureGeometry({ kind: 'area', points: coordinates })).squareMetres) throw fail(400, 'Polygon needs a nonzero area');
    if (!coordinates[0].every((value, index) => value === coordinates.at(-1)[index])) coordinates.push([...coordinates[0]]);
    const geometry = { type, coordinates: [coordinates] };
    const candidate = path.join(directory, 'polygon.geojson'), checked = path.join(directory, 'problems.geojson');
    await fs.writeFile(candidate, JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry }] }), { flag: 'wx', mode: 0o600 });
    await native(['run', '--strict', '--cmd', addFile(candidate), '--cmd',
      `gp.run=${JSON.stringify({ tool: 'checkGeometry', params: { input: 'polygon' } })}`, '--cmd', exportFile(checked)]);
    if ((await readGeoJSON(checked)).features.length) throw fail(400, 'Invalid polygon topology');
    return geometry;
  } finally { await fs.rm(directory, { force: true, recursive: true }); }
}

async function readGeoJSON(filename) {
  if ((await fs.stat(filename)).size > MAX_VECTOR_BYTES) throw fail(413, 'Vector exceeds 64 MB');
  const value = JSON.parse(await fs.readFile(filename, 'utf8'));
  if (value?.type !== 'FeatureCollection' || !Array.isArray(value.features)) throw fail(422, 'Native output is not a feature collection');
  try {
    // Native GeoJSON exports are WGS84; never infer projected coordinates here.
    parseVectorFile(JSON.stringify({ ...value, crs: { type: 'name', properties: { name: 'EPSG:4326' } } }), '.geojson');
  } catch {
    throw fail(422, 'RustGIS output has invalid WGS84 geometry; check the source coordinate system');
  }
  return value;
}

const addFile = filename => `layer.addData=${JSON.stringify({ path: path.resolve(filename), stream: false })}`;
const exportFile = (filename, layer) => `share.exportLayer=${JSON.stringify({ path: filename, ...(layer != null ? { layer } : {}) })}`;

export async function importVectors(inputs, outputDir, { allowEmpty = false } = {}) {
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > 20) throw fail(400, 'Expected vector files');
  await fs.mkdir(outputDir, { recursive: true, mode: 0o700 });
  const projectPath = path.join(outputDir, `import-${randomUUID()}.rgis`);
  const args = ['run', '--strict'];
  for (const filename of inputs) {
    if (!['.kml', '.geojson', '.json', '.shp', '.zip'].includes(path.extname(filename).toLowerCase())) throw fail(415, 'Unsupported vector format');
    if ((await fs.stat(filename)).size > MAX_VECTOR_BYTES) throw fail(413, 'Vector exceeds 64 MB');
    if (path.extname(filename).toLowerCase() === '.zip') await validateShapeArchive(filename);
    args.push('--cmd', addFile(filename));
  }
  args.push('--save', projectPath);
  const loaded = await native(args);
  if ((await fs.stat(projectPath)).size > MAX_VECTOR_BYTES * 2) throw fail(413, 'Native project exceeds 128 MB');
  const project = JSON.parse(await fs.readFile(projectPath, 'utf8'));
  const layers = project.maps?.[project.active_map || 0]?.layers || [];
  if (!layers.length && allowEmpty && project.tables?.length === 1 && project.tables[0].features?.length === 0) {
    const table = project.tables[0];
    const geojsonPath = path.join(outputDir, `${randomUUID()}.geojson`);
    await native(['run', '--strict', '--project', projectPath, '--cmd', `share.exportTable=${JSON.stringify({ table: table.id, path: geojsonPath })}`]);
    return [{ name: table.name, geojson: await readGeoJSON(geojsonPath), geojsonPath, nativePath: projectPath, warnings: [] }];
  }
  if (!layers.length || layers.length > 100 || layers.some(layer => layer.raster)) throw fail(422, 'Expected vector layers');
  const result = [];
  for (const layer of layers) {
    const geojsonPath = path.join(outputDir, `${randomUUID()}.geojson`);
    await native(['run', '--strict', '--project', projectPath, '--cmd', exportFile(geojsonPath, layer.id)]);
    result.push({ name: layer.name, geojson: await readGeoJSON(geojsonPath), geojsonPath, nativePath: projectPath,
      warnings: loaded.stderr ? [loaded.stderr.slice(0, 2000)] : [] });
  }
  return result;
}

export async function saveVector(geojson, outputDir) {
  const text = JSON.stringify(geojson);
  if (!text || Buffer.byteLength(text) > MAX_VECTOR_BYTES) throw fail(413, 'Vector exceeds 64 MB');
  if (geojson?.type !== 'FeatureCollection' || !Array.isArray(geojson.features)) throw fail(422, 'Expected a feature collection');
  await fs.mkdir(outputDir, { recursive: true, mode: 0o700 });
  const input = path.join(outputDir, `input-${randomUUID()}.geojson`);
  await fs.writeFile(input, text, { flag: 'wx', mode: 0o600 });
  const [result, ...extra] = await importVectors([input], outputDir, { allowEmpty: geojson.features.length === 0 });
  if (!result || extra.length) throw fail(422, 'Expected one vector layer');
  return result;
}

export async function exportVector(inputPath, format, outputDir) {
  const extension = { geojson: '.geojson', kml: '.kml', shp: '.zip' }[format];
  if (!extension) throw fail(400, 'Unsupported export format');
  await fs.mkdir(outputDir, { recursive: true, mode: 0o700 });
  const output = path.join(outputDir, `export-${randomUUID()}${extension}`);
  const warnings = [];
  if (format === 'shp') {
    // Shapefiles hold one geometry kind. RustGIS writes each native part; zip only packages its outputs.
    const collection = await readGeoJSON(inputPath);
    const kinds = [...new Set(collection.features.map(feature => feature.geometry?.type))];
    const supported = ['Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon'];
    if (!kinds.length || kinds.some(kind => !supported.includes(kind))) throw fail(422, 'Shapefile requires drawable geometries');
    for (const kind of kinds) {
      const directory = path.join(outputDir, kind);
      await fs.mkdir(directory, { mode: 0o700 });
      const input = path.join(outputDir, `${kind}.geojson`);
      let emptyText = false;
      const features = collection.features.filter(feature => feature.geometry.type === kind).map(feature => ({ ...feature,
        properties: Object.fromEntries(Object.entries(feature.properties || {}).map(([key, value]) => {
          if (value !== '') return [key, value];
          emptyText = true;
          return [key, null];
        }))
      }));
      if (emptyText) warnings.push('SHP 不區分空字串與空值；空字串已在匯出副本轉為空值。原專案不變，完整內容請匯出 GeoJSON。');
      await fs.writeFile(input, JSON.stringify({ type: 'FeatureCollection', features }), { flag: 'wx', mode: 0o600 });
      const { stderr } = await native(['run', '--strict', '--allow', 'changed.field-name', '--cmd', addFile(input), '--cmd', exportFile(path.join(directory, 'layer.shp'))]);
      if (/field name.*changed/i.test(stderr)) warnings.push('SHP 欄位名稱已依格式限制縮短為 10 bytes；完整欄位請另匯出 GeoJSON。');
    }
    await run('zip', ['-qr', output, ...kinds], { cwd: outputDir, timeout: 30000, maxBuffer: 65536 });
  } else {
    const collection = await readGeoJSON(inputPath);
    const command = collection.features.length ? exportFile(output) : `share.exportTable=${JSON.stringify({ table: 1, path: output })}`;
    await native(['run', '--strict', '--cmd', addFile(inputPath), '--cmd', command]);
  }
  return { path: output, filename: `layer${extension}`, warnings: [...new Set(warnings)], mime: { geojson: 'application/geo+json', kml: 'application/vnd.google-earth.kml+xml', shp: 'application/zip' }[format] };
}

export async function inspectRaster(filename) {
  if (!['.tif', '.tiff'].includes(path.extname(filename).toLowerCase())) throw fail(415, 'Expected GeoTIFF');
  const { stdout } = await native(['info', path.resolve(filename)]);
  try { return JSON.parse(stdout); } catch { throw fail(422, 'Invalid raster information'); }
}
