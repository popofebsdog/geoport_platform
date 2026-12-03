import dotenv from 'dotenv';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { assertPrivateWarningBackupPath } from './warning-backup-path.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)) });
const args = process.argv.slice(2);
const backupIndex = args.indexOf('--backup-dir');
if (!args.includes('--apply') || !args.includes('--writes-quiesced') || backupIndex < 0 || !args[backupIndex + 1] ||
    args.some((arg, index) => !['--apply', '--writes-quiesced', '--backup-dir'].includes(arg) && index !== backupIndex + 1)) {
  console.error('請先暫停應用程式寫入，再執行 --apply --writes-quiesced --backup-dir <私人備份目錄>');
  process.exit(1);
}
process.umask(0o077);
const run = promisify(execFile);
const { sequelize, pool } = await import('../src/config/database.js');
const { storageConfig } = await import('../src/services/storageService.js');
const backupDir = path.resolve(args[backupIndex + 1]);

async function oldDataDigest() {
  const qi = sequelize.getQueryInterface();
  const known = new Set(await qi.showAllTables());
  const result = {};
  for (const table of ['warning_regions', 'warning_region_layers', 'warning_region_data', 'warning_region_alert_lights', 'warning_region_point_colors', 'inspection_records']) {
    if (!known.has(table)) continue;
    const description = await qi.describeTable(table);
    const keys = Object.keys(description).filter(key => description[key].primaryKey);
    const rows = await qi.select(null, table, { raw: true, ...(keys.length ? { order: keys.map(key => [key, 'ASC']) } : {}) });
    const serialized = rows.map(row => JSON.stringify(row));
    if (!keys.length) serialized.sort();
    result[table] = { count: rows.length, sha256: createHash('sha256').update(serialized.join('\n')).digest('hex') };
  }
  return result;
}

try {
  await sequelize.authenticate();
  assertPrivateWarningBackupPath(backupDir, storageConfig);
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
  const physical = await fs.realpath(backupDir);
  if (physical !== backupDir || (await fs.lstat(backupDir)).isSymbolicLink()) throw new Error('備份目錄不能透過符號連結');
  await fs.chmod(backupDir, 0o700);
  const before = await oldDataDigest();
  const filename = path.join(backupDir, `warning-before-${new Date().toISOString().replace(/[:.]/g, '-')}.dump`);
  const config = sequelize.config;
  const settings = { timeout: 120000, maxBuffer: 1024 * 1024, env: { ...process.env,
    PGPASSWORD: config.password || '', PGSSLMODE: process.env.DB_SSL === 'true' ? 'verify-full' : 'disable' } };
  await run('pg_dump', ['--host', config.host, '--port', String(config.port), '--username', config.username,
    '--dbname', config.database, '--format=custom', '--no-owner', '--no-privileges', '--file', filename], settings);
  await fs.chmod(filename, 0o600);
  await run('pg_restore', ['--list', filename], settings);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  const { ensureWarningManagementSchema } = await import('./warning-management-schema.js');
  const schema = await ensureWarningManagementSchema();
  const after = await oldDataDigest();
  const preserved = JSON.stringify(before) === JSON.stringify(after);
  const manifest = { createdAt: new Date().toISOString(), backup: path.basename(filename), backupSHA256: hash.digest('hex'),
    originalData: before, afterMigration: after, preserved, ...schema };
  await fs.writeFile(`${filename}.json`, JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
  if (!preserved) throw new Error('既有資料摘要有異動，請保留備份並確認是否有其他程序寫入；未自動回復或刪除資料');
  console.log(JSON.stringify({ success: true, createdTables: schema.created, originalDataPreserved: true, backup: filename }));
} catch (error) {
  console.error('預警管理結構未完成：', error.code || (error.message?.startsWith('備份') || error.message?.startsWith('既有') || error.message?.startsWith('管理') ? error.message : '請檢查資料庫、備份目錄及 PostgreSQL 工具；不輸出連線憑證'));
  process.exitCode = 1;
} finally { await sequelize.close(); await pool.end(); }
