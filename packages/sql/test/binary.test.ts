import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createServer } from '../src/sql.mjs';

it('rejects invalid binary configuration before loading code', async () => {
  const path = mkdtempSync(join(tmpdir(), 'mosetta-sql-digest-'));
  try {
    const binary = join(path, 'untrusted.node');
    writeFileSync(binary, 'not a native module');
    await expect(createServer({ path, binary: 'bad.node' })).rejects.toThrow(/absolute/);
    await expect(createServer({ path, binary, sha256: 'bad' })).rejects.toThrow(/SHA-256/);
    await expect(createServer({ path, binary, sha256: '0'.repeat(64) })).rejects.toThrow(/mismatch/);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});
