import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { createServer } from '../src/sql.mjs';
import { certificates, identity } from './fixtures/certs.mjs';

const binding = vi.hoisted(() => ({
  start: vi.fn(() => 0),
  stop: vi.fn(() => 0),
  health: vi.fn(() => true),
  query: vi.fn(() => Promise.resolve({ rows: [[1n]] })),
  release: vi.fn(),
}));
vi.mock('../src/host/binary.mjs', () => ({ loadBinding: () => binding }));
beforeEach(() => vi.clearAllMocks());

it('routes primary consistency for a whole replica session and single statements', async () => {
  const server = await createServer({ path: 'replica', primaryPort: 5010 });
  expect(server.alive).toBe(true);
  expect(server.role).toBe('replica');
  const db = server.database('default', { consistency: 'primary' });
  await db.execute('select 1');
  expect(binding.query).toHaveBeenLastCalledWith('default', 'select 1', [], '', null, true);
  await db.withSession(tx => tx.execute('select ?', [2]));
  expect(binding.query).toHaveBeenLastCalledWith('default', 'select ?', [2], '', 0, true);
  await server.database('default').execute('select 2');
  expect(binding.query).toHaveBeenLastCalledWith('default', 'select 2', []);
  await server.close();
  expect(server.alive).toBe(false);
});

it('refuses insecure endpoints and ambiguous replication options before opening a directory', async () => {
  const path = 'test';
  const replication = { role: 'primary' as const, host: '0.0.0.0', port: 5001, tls: { ca: '', key: '', cert: '' } };
  await expect(createServer({ path, replication })).rejects.toThrow(/TLS/);
  await expect(createServer({ path, replication, listen: true })).rejects.toThrow(/replication/);
  await expect(createServer({ path, replication: { ...replication, host: 'http://example.org' } })).rejects.toThrow(/hostname/);
  await expect(createServer({ path, replication: { ...replication, port: -1 } })).rejects.toThrow(/port/);
  await expect(createServer({ path, maxActiveNamespaces: 0 })).rejects.toThrow(/namespace/);
  const compatibility = { httpPort: 8080, adminPort: 8080 };
  await expect(createServer({ path, compatibility })).rejects.toThrow(/distinct/);
  await expect(createServer({ path, compatibility, primaryPort: 1 })).rejects.toThrow(/primary/);
  expect(binding.start).not.toHaveBeenCalled();
});

it('passes validated TLS and loopback maintenance settings to the addon', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mosetta-sql-certs-'));
  try {
    certificates(root);
    const tls = identity(root, 'primary');
    const replication = { role: 'primary' as const, host: '127.0.0.1', port: 5001, tls };
    await expect(createServer({ path: root, replication: { ...replication, tls: identity(root, 'worker') } })).rejects.toThrow(/DNS/);
    const compatibility = { httpPort: 18080, adminPort: 18081 };
    const server = await createServer({ path: root, replication, compatibility, maxActiveNamespaces: 512 });
    expect(binding.start).toHaveBeenCalledWith(root, 0, true, 30_000, JSON.stringify({
      host: '127.0.0.1', port: 5001, tls, ...compatibility, maxActiveNamespaces: 512,
    }));
    await server.close();
    const replica = await createServer({ path: root, replication: { ...replication, role: 'replica', tls: identity(root, 'worker') } });
    expect(replica.role).toBe('replica');
    await replica.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
