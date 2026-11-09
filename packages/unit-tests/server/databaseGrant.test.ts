// The project's database as the host grants it (ADR-0087): a stub fixed to the project through
// ctx.exports, put into a server action's isolate alone; the capability behind it reaches the
// project's own object by name, and says so where no namespace is bound.
import { describe, expect, it } from 'vitest';
import { databaseEnv } from '../../server/src/factory/shared';
import { DatabaseCapability, databaseThrough } from '../../server/src/database/projectDatabase';
import type { IDatabaseGrantProps } from '../../server/src/database/projectDatabase';

const iso = (cacheId: string) => ({ cacheId } as unknown as Parameters<typeof databaseEnv>[0]);

describe('the database grant', () => {
  it('a server action\'s isolate gets the stub; a site, a render, or no grant gets nothing', () => {
    const stub = { query: () => Promise.resolve(), batch: () => Promise.resolve() };
    expect(databaseEnv(iso('sa:_ns_acme_t_server_n_booking_v_0_0_1'), () => stub)).toEqual({ DATABASE: stub });
    expect(databaseEnv(iso('site:acme'), () => stub)).toEqual({});
    expect(databaseEnv(iso('sa:_ns_acme_t_server_n_booking_v_0_0_1'), null)).toEqual({});
  });

  it('the grant through ctx.exports fixes the project in the props; none without the export or a project', () => {
    const made: unknown[] = [];
    const ctx = { exports: { DatabaseCapability: (options: unknown) => {
      made.push(options);
      return { stub: true };
    } } };
    const grant = databaseThrough(ctx, 'p-1');
    expect(grant?.()).toEqual({ stub: true });
    expect(made).toEqual([{ props: { project: 'p-1' } }]);
    expect(databaseThrough({ exports: {} }, 'p-1'), 'a Worker that offers no databases').toBeUndefined();
    expect(databaseThrough(ctx, null), 'a project the host does not know').toBeUndefined();
  });

  it('the capability reaches the project\'s own object by its name, and refuses where none is bound', async () => {
    const reached: string[] = [];
    const asked: unknown[] = [];
    const namespace = {
      idFromName: (name: string) => {
        reached.push(name);
        return `id:${name}`;
      },
      get: (id: unknown) => ({
        query: (sql: string, params: readonly unknown[]) => {
          asked.push([id, sql, params]);
          return Promise.resolve({ columns: ['n'], rows: [[1]], changes: 0, lastRowId: 0, rowsRead: 1, rowsWritten: 0 });
        },
        batch: (statements: readonly unknown[]) => {
          asked.push([id, statements]);
          return Promise.resolve([]);
        },
      }),
    };
    const capability = (props: IDatabaseGrantProps, env: object) => new DatabaseCapability({ props }, env);
    const own = capability({ project: 'p-1' }, { PROJECT_DATABASE: namespace });
    expect(await own.query('SELECT 1 AS n', [])).toMatchObject({ columns: ['n'], rows: [[1]] });
    await own.batch([{ sql: 'DELETE FROM t', params: [] }]);
    expect(reached, 'the project named in the props, never by the isolate').toEqual(['p-1', 'p-1']);
    expect(asked).toEqual([['id:p-1', 'SELECT 1 AS n', []], ['id:p-1', [{ sql: 'DELETE FROM t', params: [] }]]]);
    expect(() => capability({ project: 'p-1' }, {}).query('SELECT 1', []), 'no namespace bound').toThrow(/no database here/);
  });
});
