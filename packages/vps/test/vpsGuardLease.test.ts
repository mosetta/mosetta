import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqlBrowserSessionStore } from '@mosetta/auth-service';
import { SqlIdentitySessions, SqlResourceReadGuard } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { VpsEmbeddedSql } from '../src/vpsEmbeddedSql';
import type { IVpsEmbeddedSql } from '../src/vpsEmbeddedSql';

const family = SqlIdentitySessions.familyStatement;
const context = new AsyncLocalStorage<string>();

function setup(failRelease = false) {
  let active = 0;
  let opened = 0;
  const calls: [number, string | undefined, string][] = [];
  const backend: IVpsEmbeddedSql = {
    role: 'primary',
    database: name => ({
      execute() {
        throw Error('expected session');
      },
      async withSession(callback) {
        const id = ++opened;
        if (++active > 8) throw Error('overflow');
        try {
          const response = await callback({
            execute(_sql, args) {
              calls.push([id, context.getStore(), name]);
              if (args?.[0] === 'error') return Promise.reject(new Error('sql error'));
              return Promise.resolve({ columns: ['n'], rows: [[id]], affected: 0n, lastInsertId: null });
            },
          });
          if (failRelease && id === 1) throw Error('native details');
          return response;
        } finally {
          active--;
        }
      },
    }),
  };
  const sql = new VpsEmbeddedSql(backend);
  const db = sql.open('default', true).database;
  return {
    sql, calls, active: () => active, opened: () => opened,
    run: <T>(cb: (db: ISqlDatabase) => Promise<T>, signal?: AbortSignal) => sql.withResourceDatabase(db, cb, signal),
  };
}

function read(db: ISqlDatabase) {
  return db.prepare(family).bind(null, 'session').first<{ n: number }>();
}

afterEach(() => {
  vi.useRealTimers();
});

describe('exclusive guard sessions', () => {
  it('uses the current async context and new statement lifetime on every phase', async () => {
    vi.useFakeTimers();
    const { run, calls, active } = setup();
    const first = await context.run('a', () => run(async db => {
      await read(db);
      return db.prepare(family).bind(null, 'session');
    }));
    await context.run('b', () => run(read));
    await expect(first.first()).rejects.toThrow(/closed/);
    expect(calls).toEqual([[1, 'a', 'default'], [1, 'b', 'default']]);
    expect(active()).toBe(1);
    await vi.advanceTimersByTimeAsync(36);
    expect(active()).toBe(0);
    expect(await run(read)).toEqual({ n: 2 });
    await vi.runAllTimersAsync();
  });

  it('alternates host lookups and guards without carrying callers, failures or untrusted state', async () => {
    vi.useFakeTimers();
    const { run, sql, calls, active } = setup();
    const db = sql.open('default').database;
    const lookup = SqlBrowserSessionStore.lookupStatement;
    const send = (key: string) => context.run(key, () => db.prepare(lookup).bind(key).first());
    await send('browser');
    await vi.advanceTimersByTimeAsync(0);
    await context.run('guard', () => run(read));
    await send('next');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([[1, 'browser', 'default'], [1, 'guard', 'default'], [1, 'next', 'default']]);
    await run(scoped => scoped.prepare(lookup).bind(42).first());
    expect(calls.at(-1)?.[0]).toBe(2);
    expect(active()).toBe(0);
    await expect(send('error')).rejects.toThrow('sql error');
    await vi.advanceTimersByTimeAsync(0);
    expect(active()).toBe(0);
    expect(await run(read)).toEqual({ n: 4 });
    await vi.advanceTimersByTimeAsync(36);
    expect(active()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains the session only for exact, trusted browser and ownership reads', async () => {
    vi.useFakeTimers();
    const { run, calls, active } = setup();
    const batch = SqlResourceReadGuard.sessionBatchStatement;
    await run(db => db.prepare(SqlIdentitySessions.sessionStatement).bind('sid').first());
    await run(db => db.prepare(batch).bind('{}', '[]', '', '{}').all());
    await run(db => db.prepare(batch + ' ').bind('{}', '[]', '', '{}').all());
    expect(calls.map(([id]) => id)).toEqual([1, 1, 2]);
    expect(active()).toBe(0);
    await vi.runAllTimersAsync();
  });

  it('starts clean for unknown statements and discards the entire mixed phase', async () => {
    vi.useFakeTimers();
    const { run, calls, active } = setup();
    await run(read);
    await run(async db => {
      await read(db);
      await db.prepare(family + ' ').bind(null, 'session').first();
      await db.prepare('PRAGMA user_version').first();
      await read(db);
    });
    expect(calls.map(([id]) => id)).toEqual([1, 1, 2, 2, 2]);
    expect(active()).toBe(0);
    await run(async db => {
      await expect(db.prepare(family).bind('error', 'session').first()).rejects.toThrow('sql error');
    });
    expect(active()).toBe(0);
    await expect(run(async db => {
      await read(db);
      throw Error('cancel');
    })).rejects.toThrow('cancel');
    expect(active()).toBe(0);
    const abort = new AbortController();
    await run(async db => {
      await read(db);
      abort.abort();
    }, abort.signal);
    expect(active()).toBe(0);
  });

  it('resets before an unknown sibling even after an error on a shared session', async () => {
    vi.useFakeTimers();
    const { run, calls, active } = setup();
    await run(read);
    await run(async db => {
      const [failed, next] = await Promise.allSettled([
        db.prepare(family).bind('error', 'session').first(),
        db.prepare('PRAGMA user_version').first(),
      ]);
      expect(failed.status).toBe('rejected');
      expect(next.status).toBe('fulfilled');
    });
    expect(calls.map(([id]) => id)).toEqual([1, 1, 2]);
    expect(active()).toBe(0);
  });

  it('reports an idle release error once without redirecting it to the next call', async () => {
    vi.useFakeTimers();
    const { run, active } = setup(true);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await run(read);
      await vi.advanceTimersByTimeAsync(40);
      expect(active()).toBe(0);
      expect(log.mock.calls).toEqual([['Failed to release a registry session']]);
      expect(await run(read)).toEqual({ n: 2 });
      await vi.runAllTimersAsync();
    } finally {
      log.mockRestore();
    }
  });

  it('bounds age and phase count, even with no idle gap', async () => {
    vi.useFakeTimers();
    const { run, active, opened } = setup();
    for (let n = 0; n < 32; n++) await run(read);
    expect(opened()).toBe(1);
    expect(active()).toBe(0);
    for (let n = 0; n < 9; n++) {
      await run(read);
      await vi.advanceTimersByTimeAsync(30);
    }
    expect(active()).toBe(0);
    expect(opened()).toBe(2);
  });

  it('lets eight independent writers reclaim idle read slots without crossing namespaces', async () => {
    vi.useFakeTimers();
    const { sql, run, active, opened, calls } = setup();
    await Promise.all(Array.from({ length: 4 }, () => run(read)));
    expect(active()).toBe(4);
    await Promise.all(Array.from({ length: 8 }, (_, i) => sql.open('app-' + i).batch([{ sql: 'SELECT 1', params: [] }])));
    expect(opened()).toBe(12);
    expect(active()).toBe(0);
    for (const [id, , name] of calls) expect(id <= 4).toBe(name === 'default');
    expect(vi.getTimerCount()).toBe(0);
  });
});
