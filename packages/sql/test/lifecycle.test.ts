import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../src/sql.mjs';

const binding = vi.hoisted(() => ({
  start: vi.fn(() => 0),
  stop: vi.fn(() => 0),
  create: vi.fn(async (_name: string) => {}),
  query: vi.fn((..._args: unknown[]) => Promise.resolve({ rows: [[1n]] })),
  release: vi.fn(),
}));

vi.mock('../src/host/binary.mjs', () => ({ loadBinding: () => binding }));

describe('embedded server ownership', () => {
  beforeEach(() => vi.clearAllMocks());

  it('validates paths, local replication, database names and statement shapes', async () => {
    await expect(createServer({ path: '' })).rejects.toThrow(/path/);
    await expect(createServer({ path: 'a', shutdownTimeoutMs: -1 })).rejects.toThrow(/timeout/);
    await expect(createServer({ path: 'a', primaryPort: 12, listen: true })).rejects.toThrow(/replication/);
    expect(binding.start).not.toHaveBeenCalled();
    const server = await createServer({ path: 'a', primaryPort: 12 });
    expect(() => server.database('../invalid')).toThrow(/name/);
    await expect(server.createDatabase('alpha')).rejects.toThrow(/primary/);
    await expect(server.database('alpha').execute('')).rejects.toThrow(/statement/);
    await server.close();
  });

  it('reserves a name during creation and releases it even on failure', async () => {
    const server = await createServer({ path: 'data' });
    binding.create.mockRejectedValueOnce(new Error('unavailable'));
    const first = server.createDatabase('alpha');
    const second = server.createDatabase('alpha');
    await Promise.all([expect(first).rejects.toThrow('unavailable'), expect(second).rejects.toThrow(/progress/)]);
    const db = await server.createDatabase('alpha');
    expect((await db.execute('select ?', [1n])).rows).toEqual([[1n]]);
    expect(binding.query).toHaveBeenCalledWith('alpha', 'select ?', [1n]);
    await server.close();
  });

  it('drains a session and prevents reentrant shutdown or access after release', async () => {
    const server = await createServer({ path: 'data' });
    const db = server.database('shop');
    const work = db.withSession(async session => {
      await expect(server.close()).rejects.toThrow(/outside/);
      const query = session.execute('select 1');
      await expect(session.execute('select 2')).rejects.toThrow(/previous/);
      await query;
      expect(binding.stop).not.toHaveBeenCalled();
      return session;
    });
    const closed = server.close();
    expect(server.close()).toBe(closed);
    await expect(db.execute('select 2')).rejects.toThrow(/closed/);
    const expired = await work;
    await closed;
    expect(binding.release).toHaveBeenCalledWith(0);
    expect(binding.stop).toHaveBeenCalledTimes(1);
    await expect(expired.execute('select 3')).rejects.toThrow(/closed/);
  });

  it('bounds submissions and keeps a failed close terminal', async () => {
    const server = await createServer({ path: 'data' });
    const db = server.database('shop');
    const accepted = Promise.all(Array.from({ length: 128 }, () => db.execute('select 1')));
    await expect(db.execute('select 1')).rejects.toThrow(/request limit/);
    await accepted;
    const leases = Array.from({ length: 8 }, () => db.withSession(() => 1));
    await expect(db.withSession(() => 0)).rejects.toThrow(/session limit/);
    await Promise.all(leases);
    binding.stop.mockReturnValueOnce(-1);
    await expect(server.close()).rejects.toThrow(/shutdown failed/);
    await expect(server.close()).rejects.toThrow(/shutdown failed/);
    expect(binding.stop).toHaveBeenCalledTimes(1);
  });
});
