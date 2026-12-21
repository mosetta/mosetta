import { openSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activateTransfer, exportTransfer, prepareTransfer } from '../src/transfer.mjs';

// Simulate the native calls only. All paths, manifests, descriptors and copies
// use the real filesystem. The Node suite exercises the actual kernel locks.
const binding = vi.hoisted(() => ({
  lockTransfer: vi.fn((path: string) => openSync(path, 'r')),
  fence: vi.fn((path: string, id: string) => writeFileSync(join(path, '.mosetta-fenced'), id, { flag: 'wx' })),
}));
vi.mock('../src/host/binary.mjs', () => ({ loadBinding: () => binding }));

describe('offline primary transfer', () => {
  let root: string;
  let source: string;
  let target: string;
  let output: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    root = await mkdtemp(join(tmpdir(), 'transfer-'));
    source = join(root, 'owner');
    target = join(root, 'reserved');
    output = join(root, 'export');
    await mkdir(join(source, 'metastore'), { recursive: true });
    await mkdir(join(source, 'empty'));
    await writeFile(join(source, '.mosetta-role'), 'primary\n');
    await writeFile(join(source, 'metastore/data'), 'original');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('only activates a complete verified snapshot for its designated receiver', async () => {
    const id = await prepareTransfer({ path: target });
    const digest = await exportTransfer({ path: source, output, id });
    expect(await readFile(join(source, '.mosetta-fenced'), 'utf8')).toBe(id);
    const input = join(root, 'input');
    await cp(output, input, { recursive: true });
    const activate = () => activateTransfer({ path: target, input, digest });
    await writeFile(join(input, 'metastore/data'), 'tampered');
    await expect(activate()).rejects.toThrow(/digest/);
    await writeFile(join(input, 'metastore/data'), 'original');
    await mkdir(join(target, 'unexpected'));
    await expect(activate()).rejects.toThrow(/Unexpected/);
    await rm(join(target, 'unexpected'), { recursive: true });
    // Resume a partially installed snapshot without replacing existing files.
    await mkdir(join(target, 'empty'));
    await writeFile(join(target, '.mosetta-transfer-tmp'), 'partial');
    await activate();
    expect(await readFile(join(target, 'metastore/data'), 'utf8')).toBe('original');
    await expect(activate()).rejects.toThrow();
    await expect(exportTransfer({ path: target, output: join(root, 'replay'), id })).rejects.toThrow(/consumed/);
    await expect(readFile(join(target, '.mosetta-fenced'))).rejects.toMatchObject({ code: 'ENOENT' });
    const other = join(root, 'other');
    await prepareTransfer({ path: other });
    await expect(activateTransfer({ path: other, input, digest })).rejects.toThrow(/reserved/);
  });

  it('never publishes a copy if another writer committed just before the native fence', async () => {
    const id = await prepareTransfer({ path: target });
    binding.fence.mockImplementationOnce((path, value) => {
      writeFileSync(join(path, 'metastore/data'), 'new owner state');
      writeFileSync(join(path, '.mosetta-fenced'), value);
    });
    await expect(exportTransfer({ path: source, output, id })).rejects.toThrow(/digest/);
    expect(await readFile(join(output, '.mosetta-fenced'), 'utf8')).toBe('incomplete');
    expect(await readFile(join(source, 'metastore/data'), 'utf8')).toBe('new owner state');
  });

  it('rejects invalid paths, symlinks, dirty data and replicas before retiring the owner', async () => {
    const id = await prepareTransfer({ path: target });
    const run = (name: string) => exportTransfer({ path: source, output: join(root, name), id });
    await expect(prepareTransfer({ path: '' })).rejects.toThrow(/directory/);
    await expect(prepareTransfer({ path: '/' })).rejects.toThrow(/directory/);
    await expect(exportTransfer({ path: source, output, id: '' })).rejects.toThrow(/ID/);
    await expect(activateTransfer({ path: target, input: source, digest: '' })).rejects.toThrow(/digest/);
    await expect(exportTransfer({ path: source, output: join(source, 'copy'), id })).rejects.toThrow(/nested/);
    await symlink('../empty', join(source, 'metastore/link'));
    await expect(run('linked')).rejects.toThrow(/linked/);
    await unlink(join(source, 'metastore/link'));
    await writeFile(join(source, '.sentinel'), '');
    await expect(run('dirty')).rejects.toThrow(/clean shutdown/);
    await unlink(join(source, '.sentinel'));
    await unlink(join(source, 'metastore/data'));
    await expect(run('missing')).rejects.toThrow(/metastore/);
    await writeFile(join(source, '.mosetta-role'), 'replica\n');
    await expect(run('replica')).rejects.toThrow(/primary/);
    expect(binding.fence).not.toHaveBeenCalled();
  });
});
