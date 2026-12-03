import path from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDirectory = fileURLToPath(new URL('../../frontend/public/', import.meta.url));

export function assertPrivateWarningBackupPath(target, storage) {
  for (const root of [storage.uploadsRoot, storage.dataRoot, publicDirectory]) {
    const relative = path.relative(root, target);
    if (relative === '' || !relative.startsWith('..') && !path.isAbsolute(relative)) {
      throw new Error('備份不能存放在公開檔案目錄');
    }
  }
}
