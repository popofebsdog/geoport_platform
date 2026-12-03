import { test, expect } from '@jest/globals';
import fs from 'node:fs/promises';

test('new warning routes have an explicit rollback flag, bounded parsers and injected runtime callbacks', async () => {
  const source = await fs.readFile(new URL('../src/app.js', import.meta.url), 'utf8');
  expect(source).toContain('WARNING_MANAGEMENT_ENABLED');
  expect(source).toContain('createWarningManagementRouter');
  expect(source).toContain('warningManagedLayers');
  expect(source.indexOf("app.use('/api/warning-management'")).toBeLessThan(source.indexOf("app.use(express.json({ limit: '50mb'"));
  expect(source).toContain('startWarningMonitoring');
});
