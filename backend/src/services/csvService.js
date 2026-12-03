import fs from 'node:fs';
import csv from 'csv-parser';
import { Transform } from 'node:stream';

// Opt-in bounds and lexical validation run before csv-parser allocates a row object.
function boundedCSV(options) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const fault = status => Object.assign(new Error('Invalid or oversized CSV'), { status });
  let bytes = 0, state = 'start', columns = 1, first = true, afterCR = false;
  const scan = text => {
    for (const character of text) {
      if (first) { first = false; if (character === '\uFEFF') continue; }
      if (options.strict && /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(character)) throw fault(422);
      if (state === 'quoted') { if (character === '"') state = 'closed'; continue; }
      if (character === '"') {
        if (state === 'closed') state = 'quoted';
        else if (state === 'start') state = 'quoted';
        else if (options.strict) throw fault(422);
        afterCR = false; continue;
      }
      if (character === ',') {
        if (++columns > (options.maxColumns ?? Infinity)) throw fault(413);
        state = 'start'; afterCR = false; continue;
      }
      if (character === '\r' || character === '\n') {
        if (character === '\n' && afterCR) { afterCR = false; continue; }
        columns = 1; state = 'start'; afterCR = character === '\r'; continue;
      }
      if (state === 'closed' && options.strict) throw fault(422);
      state = 'unquoted'; afterCR = false;
    }
  };
  return new Transform({
    transform(chunk, _encoding, done) {
      try {
        bytes += chunk.length;
        if (bytes > (options.maxBytes ?? Infinity)) throw fault(413);
        scan(decoder.decode(chunk, { stream: true })); done(null, chunk);
      } catch (error) { done(error.status ? error : fault(422)); }
    },
    flush(done) {
      try { scan(decoder.decode()); if (options.strict && state === 'quoted') throw fault(422); done(); }
      catch (error) { done(error.status ? error : fault(422)); }
    }
  });
}

export function readCSV(filePath, columns = [], headersOnly = false, options = {}) {
  return new Promise((resolve, reject) => {
    const source = fs.createReadStream(filePath);
    const parser = csv({ headers: false, maxRowBytes: options.maxBytes ?? 16 * 1024 * 1024 });
    const guard = Object.keys(options).length ? boundedCSV(options) : null;
    const rows = [];
    let headers = [];
    const stop = () => { source.unpipe(); guard?.unpipe(); source.destroy(); guard?.destroy(); parser.destroy(); };
    source.on('error', error => { stop(); reject(error); });
    guard?.on('error', error => { stop(); reject(error); });
    parser.on('error', error => { stop(); reject(Object.assign(error, { status: options.strict ? 422 : 400 })); });
    parser.on('data', record => {
      const values = Object.values(record);
      if (values.every(value => !value.trim())) return;
      if (!headers.length) {
        if (values.length > (options.maxColumns ?? Infinity)) {
          stop(); reject(Object.assign(new Error('CSV exceeds column limit'), { status: 413 })); return;
        }
        headers = values.map(header => header.replace(/^\uFEFF/, '').trim());
        if (new Set(headers).size !== headers.length || headers.some(name => !name)) {
          stop(); reject(Object.assign(new Error('CSV 欄位名稱不可空白或重複'), { status: 400 })); return;
        }
        const missing = columns.filter(name => !headers.includes(name));
        if (missing.length) {
          stop(); reject(Object.assign(new Error(`CSV 缺少欄位：${missing.join(', ')}`), { status: 400 })); return;
        }
        if (headersOnly) { stop(); resolve({ headers, rows }); }
        return;
      }
      if (values.length !== headers.length) {
        stop(); reject(Object.assign(new Error('CSV 資料列欄數與標題不一致'), { status: 400 })); return;
      }
      const row = Object.fromEntries(headers.map((header, index) => [header, values[index]]));
      if (rows.length >= (options.maxRows ?? Infinity)) {
        stop(); reject(Object.assign(new Error('CSV exceeds row limit'), { status: 413 })); return;
      }
      rows.push(columns.length ? Object.fromEntries(columns.map(name => [name, row[name]])) : row);
    });
    parser.on('end', () => resolve({ headers, rows }));
    if (guard) source.pipe(guard).pipe(parser);
    else source.pipe(parser);
  });
}

export async function readCSVColumns(filePath) {
  return (await readCSV(filePath, [], true)).headers;
}

export function parseCSVNumber(value) {
  if (value == null || String(value).trim() === '') return null;
  let text = String(value).trim();
  if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text)) text = text.replaceAll(',', '');
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}
