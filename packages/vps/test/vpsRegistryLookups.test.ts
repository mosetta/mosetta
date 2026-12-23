import { channel } from 'node:diagnostics_channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqlBrowserSessionStore } from '@mosetta/auth-service';
import { SqlRegistry } from '@mosetta/tenancy';
import { VpsMutableObjects } from '../src/vpsMutableObjects';
import { VpsEmbeddedSql } from '../src/vpsEmbeddedSql';
import type { IVpsEmbeddedSql } from '../src/vpsEmbeddedSql';
import { VpsRegistryLookups } from '../src/vpsRegistryLookups';

function server(role: IVpsEmbeddedSql['role'] = 'primary') {
  let version = 0;
  const execute = vi.fn(() => Promise.resolve({
    columns: ['value'], rows: [[++version]], affected: 0n, lastInsertId: null,
  }));
  let slots = 0;
  const sessions: string[] = [];
  const backend: IVpsEmbeddedSql = {
    role,
    database: name => ({
      execute,
      async withSession(callback) {
        slots++;
        sessions.push(name);
        try {
          return await callback({ execute });
        } finally {
          slots--;
        }
      },
    }),
  };
  return { sql: new VpsEmbeddedSql(backend), sessions, execute, active: () => slots };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('short primary registry lookup series', () => {
  it('shares only the connection, always executes the latest lookup and releases after idle', async () => {
    vi.useFakeTimers();
    const { sql, active, sessions, execute } = server();
    const local = sql.open('default').database;
    const strong = sql.open('default', true).database;
    const session = strong.prepare(SqlBrowserSessionStore.lookupStatement).bind('slot-a');
    expect(await session.first()).toEqual({ value: 1 });
    await local.prepare('UPDATE browser_session SET status = ?').bind('uncertain').run();
    expect(await session.first()).toEqual({ value: 3 });
    for (const lookup of SqlRegistry.lookupStatements) await local.prepare(lookup).bind('site').all();
    expect(sessions).toEqual(['default']);
    expect(execute).toHaveBeenCalledTimes(6);
    expect(active()).toBe(1);
    await vi.advanceTimersByTimeAsync(51);
    expect(active()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allows only the exact six-parameter primary manifest lookup and forwards each project separately', async () => {
    vi.useFakeTimers();
    const { sql, sessions, execute, active } = server();
    const db = sql.open('default', true);
    const query = VpsMutableObjects.manifestLookup;
    const args = (site: string) => ['b', site + '/manifest.json', site, site + '/', 'b', 'b'];
    await db.query(query, args('rpc'));
    await db.database.prepare(query).bind('short').first();
    await db.database.prepare(query).bind(...args('x').slice(0, 5), 1).first();
    await db.database.prepare(query + ' ').bind(...args('other')).first();
    expect(sessions).toEqual([]);
    const read = (id: string) => db.database.prepare(query).bind(...args(id)).first();
    expect(await Promise.all([read('a'), read('b')])).toEqual([{ value: 5 }, { value: 6 }]);
    expect(execute).toHaveBeenNthCalledWith(5, query, args('a'));
    expect(execute).toHaveBeenNthCalledWith(6, query, args('b'));
    expect(sessions).toEqual(['default']);
    await vi.advanceTimersByTimeAsync(51);
    expect(active()).toBe(0);
  });

  it('never waits for another read slot inside four simultaneous guards', async () => {
    const { sql, sessions, active } = server();
    const db = sql.open('default', true).database;
    const gate = Promise.withResolvers<void>();
    const readers = Array.from({ length: 4 }, (_, i) => sql.withResourceDatabase(db, async () => {
      await gate.promise;
      return db.prepare(SqlBrowserSessionStore.lookupStatement).bind('s-' + i).first();
    }));
    gate.resolve();
    expect(await Promise.all(readers)).toHaveLength(4);
    expect(sessions).toHaveLength(4);
    expect(active()).toBe(0);
  });

  it('excludes other namespaces, replicas, SQL scripts, arbitrary queries and lookalikes', async () => {
    const { sql, sessions } = server();
    const replica = server('replica');
    const select = SqlBrowserSessionStore.lookupStatement;
    const root = sql.open('default', true);
    await sql.open('app-shop').database.prepare(select).bind('id').first();
    await replica.sql.open('default', true).database.prepare(select).bind('id').first();
    await root.query(select, ['id']);
    await root.database.prepare(select + ' LIMIT 1').bind('id').all();
    await root.database.prepare('PRAGMA temp_store').first();
    expect(sessions).toEqual([]);
    expect(replica.sessions).toEqual([]);
    await root.query('SELECT 1; SELECT 2', []);
    await root.batch([{ sql: select, params: ['id'] }]);
    expect(sessions).toEqual(['default', 'default']);
  });

  it('starts a new series after failure, never replays a read, and preserves result ownership', async () => {
    vi.useFakeTimers();
    const keys: string[] = [];
    let leases = 0;
    const queue = new VpsRegistryLookups<string>(run => {
      leases++;
      return run((_sql, [key]) => {
        keys.push(key);
        return key === 'a' ? Promise.reject(new Error('expired')) : Promise.resolve(key);
      });
    });
    const first = queue.execute('trusted', ['a']);
    const rest = ['b', 'c'].map(key => queue.execute('trusted', [key]));
    await expect(first).rejects.toThrow('expired');
    expect(await Promise.all(rest)).toEqual(['b', 'c']);
    expect(keys).toEqual(['a', 'b', 'c']);
    expect(leases).toBe(2);
    await vi.advanceTimersByTimeAsync(51);
  });

  it('surrenders an idle lookup slot immediately when the fourth guard needs it', async () => {
    vi.useFakeTimers();
    const { sql, active } = server();
    const strong = sql.open('default', true).database;
    await strong.prepare(SqlBrowserSessionStore.lookupStatement).bind('id').first();
    const wait = Promise.withResolvers<void>();
    const readers = Array.from({ length: 3 }, () => sql.withResourceDatabase(strong, () => wait.promise));
    expect(active()).toBe(4);
    await expect(sql.withResourceDatabase(strong, () => Promise.resolve(42))).resolves.toBe(42);
    expect(active()).toBe(3);
    wait.resolve();
    await Promise.all(readers);
    expect(active()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('borrows only one spare slot after sustained waiting and releases it without an idle timer', async () => {
    vi.useFakeTimers();
    const held = Promise.withResolvers<string>();
    const next = Promise.withResolvers<string>();
    const keys: string[] = [];
    let active = 0;
    let peak = 0;
    let slots = false;
    const queue = new VpsRegistryLookups<string>(async run => {
      peak = Math.max(peak, ++active);
      try {
        await run((_sql, [key]) => {
          keys.push(key);
          if (key === 'a') return held.promise;
          if (key === 'b') return next.promise;
          return Promise.resolve(key);
        });
      } finally {
        active--;
      }
    }, () => slots);
    const send = (key: string) => queue.execute('trusted', [key]);
    const pending = ['a', 'b', 'c', 'd', 'e'].map(send);
    await vi.advanceTimersByTimeAsync(33);
    pending.push(send('f'));
    expect(active).toBe(1);
    slots = true;
    pending.push(send('g'), send('h'));
    expect(keys).toEqual(['a', 'b']);
    expect(peak).toBe(2);
    next.resolve('b');
    await vi.advanceTimersByTimeAsync(0);
    expect(active).toBe(1);
    held.resolve('a');
    expect(await Promise.all(pending)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
    expect(keys.join('')).toBe('abcdefgh');
    await vi.advanceTimersByTimeAsync(51);
    expect(active).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the original reader and every queued job when acquiring a spare fails', async () => {
    vi.useFakeTimers();
    let leases = 0;
    const held = Promise.withResolvers<string>();
    const keys: string[] = [];
    const queue = new VpsRegistryLookups<string>(async run => {
      if (++leases === 2) throw new Error('unavailable');
      await run((_sql, [key]) => {
        keys.push(key);
        return key === 'a' ? held.promise : Promise.resolve(key);
      });
    }, () => true);
    const send = (key: string) => queue.execute('trusted', [key]);
    const pending = ['a', 'b', 'c', 'd', 'e'].map(send);
    expect(leases).toBe(1);
    await vi.advanceTimersByTimeAsync(35);
    pending.push(send('f'));
    expect(leases).toBe(2);
    held.resolve('a');
    expect(await Promise.all(pending)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(keys.join('')).toBe('abcdef');
    await vi.advanceTimersByTimeAsync(51);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds pending requests and rejects overdue lookups before executing them', async () => {
    vi.useFakeTimers();
    const block = Promise.withResolvers<void>();
    const read = vi.fn(() => Promise.resolve('ok'));
    const queue = new VpsRegistryLookups<string>(async run => {
      await block.promise;
      await run(read);
    });
    const pending = Promise.allSettled(Array.from({ length: 64 }, () => queue.execute('trusted', ['x'])));
    await expect(queue.execute('trusted', ['x'])).rejects.toThrow(/queue full/);
    await vi.advanceTimersByTimeAsync(2_001);
    expect((await pending).every(r => r.status === 'rejected')).toBe(true);
    block.resolve();
    await vi.advanceTimersByTimeAsync(51);
    expect(read).not.toHaveBeenCalled();
  });
});

it('reports only the lookup class and separates queue wait from the operation duration', async () => {
  vi.useFakeTimers();
  const { sql, execute } = server();
  const gate = Promise.withResolvers<void>();
  const events: unknown[] = [];
  const receive = (event: unknown) => events.push(event);
  const bus = channel('mosetta.vps.lookup');
  bus.subscribe(receive);
  try {
    const db = sql.open('default').database;
    execute.mockImplementationOnce(async () => {
      await gate.promise;
      return { columns: ['value'], rows: [[1]], affected: 0n, lastInsertId: null };
    });
    const first = db.prepare(SqlBrowserSessionStore.lookupStatement).bind('private-slot').first();
    await vi.advanceTimersByTimeAsync(0);
    const second = db.prepare(SqlRegistry.lookupStatements[0]).bind('private-site').first();
    await vi.advanceTimersByTimeAsync(20);
    gate.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual([
      { kind: 'browser', ms: 0, assisting: false },
      { kind: 'project', ms: 20, assisting: false },
    ]);
    await vi.advanceTimersByTimeAsync(100);
  } finally {
    bus.unsubscribe(receive);
  }
});

describe('backlogged primary registry reads', () => {
  it('submits four waiting keys in order without merging identical lookups or joining late arrivals', async () => {
    vi.useFakeTimers();
    const first = Promise.withResolvers<string>();
    const submitted = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<string[]>();
    const seen: string[] = [];
    const queue = new VpsRegistryLookups<string>(run => run(
      (_sql, [key]) => key === 'hold' ? first.promise : Promise.resolve('new-' + key),
      items => {
        seen.push(...items.map(({ key }) => key));
        submitted.resolve();
        return ack.promise;
      },
    ));
    const submit = (value: string) => queue.execute('SELECT test', [value], 'browser');
    const held = submit('hold');
    const earlier = ['a', 'b', 'a', 'c'].map(submit);
    first.resolve('initial');
    await submitted.promise;
    const afterRevocation = submit('a');
    ack.resolve(['old-a', 'old-b', 'revoked-a', 'old-c']);
    expect(await Promise.all([held, ...earlier, afterRevocation])).toEqual(['initial', 'old-a', 'old-b', 'revoked-a', 'old-c', 'new-a']);
    expect(seen).toEqual(['a', 'b', 'a', 'c']);
    await vi.advanceTimersByTimeAsync(51);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles each result once and discards the lease after a failed read', async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    let leases = 0;
    const read = vi.fn((_sql: string, [key]: readonly string[]) => Promise.resolve(key));
    const group = vi.fn(() => Promise.resolve(['a', null, 'c', 'd']));
    const queue = new VpsRegistryLookups<string>(async run => {
      leases++;
      await gate.promise;
      return run(read, group);
    });
    const results = ['a', 'b', 'c', 'd', 'e'].map(key => queue.execute('SELECT test', [key]).catch(() => 'failed'));
    gate.resolve();
    expect(await Promise.all(results)).toEqual(['a', 'failed', 'c', 'd', 'e']);
    expect(group).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(leases).toBe(2);
    await vi.advanceTimersByTimeAsync(51);
  });

  it('never groups across a manifest or starts an expired group', async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    const group = vi.fn(() => Promise.resolve([]));
    const queue = new VpsRegistryLookups<string>(async run => {
      await gate.promise;
      return run((_sql, [key]) => Promise.resolve(key), group);
    });
    const first = ['browser', 'manifest', 'browser', 'project'] as const;
    const pending = first.map(kind => queue.execute('SELECT test', [kind], kind));
    gate.resolve();
    expect(await Promise.all(pending)).toEqual(first);
    await vi.advanceTimersByTimeAsync(51);
    const slow = Promise.withResolvers<void>();
    const read = vi.fn(() => Promise.resolve('late'));
    const stalled = new VpsRegistryLookups<string>(async run => {
      await slow.promise;
      return run(read, group);
    });
    const waiting = Promise.allSettled(first.map(kind => stalled.execute('SELECT test', [kind])));
    await vi.advanceTimersByTimeAsync(2001);
    slow.resolve();
    expect((await waiting).every(item => item.status === 'rejected')).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(group).not.toHaveBeenCalled();
  });
});
