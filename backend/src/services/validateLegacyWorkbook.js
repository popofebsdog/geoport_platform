import fs from 'node:fs/promises';
import CFB from 'cfb';

// Run separately with a time and memory budget: malformed CFB chains must not
// block the API process. This checks structure, not macros or malware.
try {
  const content = await fs.readFile(process.argv[2]);
  const container = CFB.read(content, { type: 'buffer' });
  const workbook = (CFB.find(container, '/Workbook') || CFB.find(container, '/Book'))?.content;
  if (!workbook || workbook.length < 8 || ![0x0009, 0x0209, 0x0409, 0x0809].includes(workbook.readUInt16LE(0))) {
    throw new Error('Missing workbook');
  }
  let offset = 0;
  let eof = false;
  while (offset + 4 <= workbook.length) {
    const record = workbook.readUInt16LE(offset);
    const length = workbook.readUInt16LE(offset + 2);
    offset += 4 + length;
    if (offset > workbook.length) throw new Error('Truncated workbook');
    if (record === 0x000a && length === 0) { eof = true; break; }
  }
  if (!eof) throw new Error('Missing workbook end');
} catch {
  process.exitCode = 1;
}
