import { afterEach, describe, expect, it } from 'vitest';
import { SqlRegistry } from '@mosetta/tenancy';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import { E2ePool } from '../src/http/e2ePool';

const databases: ReturnType<typeof migrated>[] = [];
afterEach(() => {
  for (const raw of databases.splice(0)) raw.close();
});

function fixture() {
  const raw = migrated();
  databases.push(raw);
  const db = d1Like(raw);
  let now = Date.now();
  const client = () => new E2ePool(db, () => now);
  const pool = client();
  const ids = () => raw.prepare('SELECT owner_id,editor_id FROM e2e_pairs ORDER BY created_at,rowid').all();
  const advance = (ms: number) => {
    now += ms;
  };
  const registry = new SqlRegistry(db);
  return { client, raw, ids, pool, advance, registry };
}

describe('stage account pool', () => {
  it('requires maintenance first and rotates the oldest five idle pairs only', async () => {
    const { pool, raw, registry, ids, advance } = fixture();
    const ordinary = await registry.signIn({ issuer: 'other', subject: 'test', login: 'other@pool.invalid' });
    expect(await pool.acquire()).toBeNull();
    expect(await pool.person('unknown', 'owner')).toBeNull();
    expect(await pool.release('unknown')).toBe(false);
    expect(await pool.rotate()).toEqual({ created: 30, removed: 0, active: 0, available: 30 });
    const first = ids();
    const ticket = (await pool.acquire())!;
    const owner = await pool.person(ticket.lease, 'owner');
    expect(owner).toBe(first[0].owner_id);
    expect(raw.prepare('SELECT lease FROM e2e_pairs WHERE owner_id=?').get(owner)?.lease).not.toBe(ticket.lease);
    advance(100);
    expect(await pool.rotate()).toEqual({ created: 5, removed: 5, active: 1, available: 29 });
    expect(ids().slice(0, 25)).toEqual([first[0], ...first.slice(6)]);
    expect(await pool.person(ticket.lease, 'owner')).toBe(owner);
    expect(raw.prepare('SELECT count(*) AS n FROM users').get()?.n).toBe(61);
    expect(await registry.user(ordinary)).toEqual(ordinary);
  });

  it('leases distinct users to parallel callers and restores the normal size after a burst', async () => {
    const { pool, client, ids } = fixture();
    await pool.rotate();
    const active = await Promise.all(Array.from({ length: 31 }, async () => {
      const other = client();
      const { lease } = (await other.acquire())!;
      return { lease, owner: await other.person(lease, 'owner'), editor: await other.person(lease, 'editor') };
    }));
    const users = active.flatMap(t => [t.owner, t.editor]);
    expect(users.every(Boolean)).toBe(true);
    expect(new Set(users).size).toBe(62);
    expect(ids()).toHaveLength(40);
    await Promise.all(active.map(async t => expect(await client().release(t.lease)).toBe(true)));
    expect(await pool.rotate()).toMatchObject({ active: 0, available: 30 });
  });

  it('requires the current lease and isolates projects and quotas across suites', async () => {
    const { pool, registry, raw } = fixture();
    await pool.rotate();
    const tickets = await Promise.all([pool.acquire(), pool.acquire(), pool.acquire()]);
    const owners = await Promise.all(tickets.map(async t => ({ id: (await pool.person(t!.lease, 'owner'))! })));
    await Promise.all(owners.map(async (owner, i) => {
      const input = { owner, subdomain: 'e2e-first-' + i, newcomerLimit: 10 };
      expect((await registry.create(input)).ok).toBe(true);
      expect(await registry.create({ ...input, subdomain: 'e2e-extra-' + i })).toMatchObject({ code: 'LIMIT_REACHED' });
      expect((await registry.listFor(owner)).map(item => item.project.subdomain)).toEqual([input.subdomain]);
    }));
    await Promise.all(tickets.map(t => pool.release(t!.lease)));
    const held = await pool.acquire();
    expect(await pool.release(tickets[0]!.lease)).toBe(false);
    expect(await pool.person(tickets[0]!.lease, 'owner')).toBeNull();
    expect(owners.map(o => o.id)).not.toContain(await pool.person(held!.lease, 'owner'));
    expect(await pool.rotate()).toMatchObject({ active: 1, available: 29 });
    expect(raw.prepare('SELECT count(*) AS n FROM projects').get()?.n).toBe(3);
    for (const owner of owners) expect(await registry.listFor(owner)).toHaveLength(1);
  });

  it('expires a lost lease and prevents a late release from revoking its successor', async () => {
    const { pool, advance, raw } = fixture();
    await pool.rotate();
    const old = (await pool.acquire())!;
    const person = await pool.person(old.lease, 'owner');
    advance(3_600_000);
    expect(await pool.person(old.lease, 'owner')).toBeNull();
    // Force the expired pair to the front of the eligible queue.
    raw.prepare('UPDATE e2e_pairs SET last_used=? WHERE owner_id<>?').run(old.expiresAt, person);
    const fresh = (await pool.acquire())!;
    expect(await pool.person(fresh.lease, 'owner')).toBe(person);
    expect(await pool.release(old.lease)).toBe(false);
    expect(await pool.person(fresh.lease, 'owner')).toBe(person);
  });

  it('rolls back all retirements when a replacement cannot be created', async () => {
    const { pool, raw, ids } = fixture();
    await pool.rotate();
    const before = ids();
    raw.exec('CREATE TRIGGER stop_seed BEFORE INSERT ON users BEGIN SELECT RAISE(ABORT,\'seed failed\'); END');
    await expect(pool.rotate()).rejects.toThrow('seed failed');
    expect(ids()).toEqual(before);
    expect(raw.prepare('SELECT count(*) AS n FROM identities').get()?.n).toBe(60);
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
