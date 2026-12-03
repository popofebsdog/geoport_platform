import { jest, test, expect } from '@jest/globals';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('backup public directory guard is independent of working directory', async () => {
  const { assertPrivateWarningBackupPath } = await import('../database/warning-backup-path.js');
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const storage = { uploadsRoot: path.join(root, 'backend/uploads'), dataRoot: path.join(root, 'data') };
  const cwd = jest.spyOn(process, 'cwd').mockReturnValue(path.join(root, 'backend'));
  try {
    for (const directory of ['frontend/public/private', 'backend/uploads/private', 'data/private']) {
      expect(() => assertPrivateWarningBackupPath(path.join(root, directory), storage)).toThrow('公開');
    }
    expect(() => assertPrivateWarningBackupPath(path.join(root, '.Codex/checkpoints/private'), storage)).not.toThrow();
  } finally { cwd.mockRestore(); }
});
