import multer from 'multer';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream, constants } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import os from 'node:os';
import path from 'node:path';
import { fileTypeFromFile } from 'file-type';
import sharp from 'sharp';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../utils/logger.js';
import { extensionMimes } from '../config/uploadPolicy.js';
import { parseVectorFile } from '../services/vectorFileService.js';
import { resolveStoragePath } from '../services/storageService.js';

const invalid = () => Object.assign(new Error('檔案內容與副檔名不符，或檔案已損毀'), { status: 400 });
const textExtensions = new Set(['.txt', '.csv', '.prj', '.json', '.geojson', '.kml']);
const execFileAsync = promisify(execFile);
const log = createLogger('upload-cleanup');

export async function validateUploadContent(filename, originalname) {
  const ext = path.extname(originalname).toLowerCase();
  if (textExtensions.has(ext)) {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let content = '';
    let size = 0;
    for await (const chunk of createReadStream(filename)) {
      size += chunk.length;
      const value = decoder.decode(chunk, { stream: true });
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) throw invalid();
      if (['.json', '.geojson', '.kml'].includes(ext)) {
        if (size > 64 * 1024 * 1024) throw invalid();
        content += value;
      }
    }
    const tail = decoder.decode();
    if (!size) throw invalid();
    content = (content + tail).replace(/^\uFEFF/, '');
    if (ext === '.json') JSON.parse(content);
    if (ext === '.geojson' || ext === '.kml') parseVectorFile(content, ext);
    return extensionMimes[ext][0];
  }
  if (['.shp', '.shx', '.dbf'].includes(ext)) {
    const handle = await fs.open(filename, 'r');
    try {
      const header = Buffer.alloc(100);
      const { bytesRead } = await handle.read(header, 0, 100, 0);
      const size = (await handle.stat()).size;
      if (ext === '.dbf') {
        if (bytesRead < 33 || ![0x03, 0x83, 0x8b, 0x30, 0x31, 0x32, 0xf5].includes(header[0]) ||
            header.readUInt16LE(8) < 33 || header.readUInt16LE(8) > size || !header.readUInt16LE(10)) throw invalid();
      } else if (bytesRead < 100 || header.readUInt32BE(0) !== 9994 ||
                 header.readUInt32LE(28) !== 1000 || header.readUInt32BE(24) * 2 !== size) throw invalid();
      return extensionMimes[ext][0];
    } finally { await handle.close(); }
  }
  const detected = await fileTypeFromFile(filename);
  if (detected && ['video/MP1S', 'video/MP2P'].includes(detected.mime)) detected.mime = 'video/mpeg';
  if (!detected || !extensionMimes[ext]?.includes(detected.mime)) throw invalid();
  if (ext === '.xls') {
    if ((await fs.stat(filename)).size > 64 * 1024 * 1024) throw invalid();
    await execFileAsync(process.execPath, ['--max-old-space-size=128',
      fileURLToPath(new URL('../services/validateLegacyWorkbook.js', import.meta.url)), filename],
    { timeout: 5000, maxBuffer: 64 * 1024 });
    return 'application/vnd.ms-excel';
  }
  if (ext === '.tif' || ext === '.tiff') {
    const { stdout } = await execFileAsync('gdalinfo', ['-json', '-if', 'GTiff', filename], {
      timeout: 15000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GDAL_DISABLE_READDIR_ON_OPEN: 'EMPTY_DIR', GDAL_PAM_ENABLED: 'NO' }
    });
    const raster = JSON.parse(stdout);
    if (raster.driverShortName !== 'GTiff' || !raster.size?.every(value => Number.isInteger(value) && value > 0) ||
        !raster.bands?.length) throw invalid();
  }
  if (['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext)) {
    await sharp(filename, { limitInputPixels: 40000000, failOn: 'warning' }).stats();
  }
  return detected.mime;
}

const callbackValue = (fn, req, file) => new Promise((resolve, reject) => {
  fn(req, file, (error, value) => error ? reject(error) : resolve(value));
});

export async function cleanupUploads(files = []) {
  const failed = [];
  await Promise.all(files.map(async file => {
    const target = resolveStoragePath(file.path);
    if (!target) return;
    try { await fs.rm(target, { force: true }); }
    catch (error) {
      failed.push(target);
      log.error('Failed upload cleanup requires retry', { storagePath: target, error });
    }
  }));
  return failed;
}

// Validate in a private staging directory, before any file reaches served storage.
export default function secureMulter(options) {
  const original = options.storage;
  const storage = Object.create(original);
  storage._removeFile = (req, file, callback) => {
    // Multer also removes truncated files that never left private staging.
    if (!file.path) return callback(null);
    return original._removeFile(req, file, callback);
  };
  storage._handleFile = (req, file, callback) => {
    (async () => {
      const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-upload-'));
      const staged = path.join(staging, 'content');
      try {
        await pipeline(file.stream, createWriteStream(staged, { flags: 'wx', mode: 0o600 }));
        if (file.stream.truncated) throw new multer.MulterError('LIMIT_FILE_SIZE');
        try { file.mimetype = await validateUploadContent(staged, file.originalname); }
        catch { throw invalid(); }
        const destination = await callbackValue(original.getDestination.bind(original), req, file);
        const filename = await callbackValue(original.getFilename.bind(original), req, file);
        const target = path.join(destination, filename);
        if (!resolveStoragePath(target)) throw Object.assign(new Error('不允許存取此路徑'), { status: 403 });
        const { size } = await fs.stat(staged);
        await fs.copyFile(staged, target, constants.COPYFILE_EXCL);
        return { destination, filename, path: target, size };
      } finally { await fs.rm(staging, { recursive: true, force: true }); }
    })().then(result => callback(null, result), callback);
  };
  return multer({ ...options, storage, limits: { files: 20, fields: 100, parts: 120, ...options.limits } });
}

secureMulter.diskStorage = multer.diskStorage;
