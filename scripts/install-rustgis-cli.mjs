import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const run = promisify(execFile);
export const CLI_VERSION = '0.9.0';
const packages = {
  'darwin-arm64': { name: 'rustgis-cli-0.9.0-macos-aarch64.tar.gz', sha256: '4aba8c0d6faaac8d2bb76c409548bcfd4e9b536a6afe791358cc9b6f2b159e6c' },
  'darwin-x64': { name: 'rustgis-cli-0.9.0-macos-x86_64.tar.gz', sha256: '24d5de872bed71314e529fffb77c7db592cb7f22ba96e1d81eca1af56d7d98fd' }
};
export const cliRoot = fileURLToPath(new URL(`../.Codex/vendor/rustgis-cli/${CLI_VERSION}/${process.platform}-${process.arch}/`, import.meta.url));
export const cliPath = path.join(cliRoot, 'rustgis-cli');

export async function installCLI(archivePath) {
  const pkg = packages[`${process.platform}-${process.arch}`];
  if (!pkg) throw new Error('Install RustGIS CLI 0.9.0 for this platform and configure RUSTGIS_CLI_PATH.');
  if (await fs.stat(cliPath).catch(() => null)) return cliPath;
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'geoport-rustgis-cli-'));
  try {
    let bytes;
    if (archivePath) bytes = await fs.readFile(archivePath);
    else {
      const response = await fetch(`https://github.com/opengeos/RustGIS/releases/download/v${CLI_VERSION}/${pkg.name}`, { signal: AbortSignal.timeout(180000) });
      if (!response.ok) throw new Error(`CLI download failed (${response.status})`);
      bytes = Buffer.from(await response.arrayBuffer());
    }
    if (createHash('sha256').update(bytes).digest('hex') !== pkg.sha256) throw new Error('CLI checksum mismatch');
    const archive = path.join(temporary, 'cli.tar.gz');
    await fs.writeFile(archive, bytes);
    const { stdout } = await run('tar', ['-tzf', archive]);
    if (stdout.split('\n').some(entry => path.posix.isAbsolute(entry) || entry.split('/').includes('..'))) throw new Error('Unsafe archive');
    const extracted = path.join(temporary, 'cli');
    await fs.mkdir(extracted);
    await run('tar', ['-xzf', archive, '-C', extracted, '--strip-components=1']);
    await fs.access(path.join(extracted, 'rustgis-cli'));
    await fs.access(path.join(extracted, 'LICENSE'));
    await fs.access(path.join(extracted, 'THIRD-PARTY-LICENSES.txt'));
    await fs.writeFile(path.join(extracted, 'geoport-runtime.json'), JSON.stringify({ version: CLI_VERSION, sha256: pkg.sha256 }));
    await fs.mkdir(path.dirname(cliRoot), { recursive: true });
    await fs.rename(extracted, cliRoot);
    return cliPath;
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  installCLI(process.argv[2]).then(filename => process.stdout.write(`RustGIS CLI verified: ${filename}\n`), error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
