// A HOST's secrets: kept by any installation — in an object store with no database, in
// any SQL — under a root key the host keeps wherever it keeps it; never a key made up.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { aesGcmSealer, HOST_HELD_SCOPE, ProjectSecrets, secretScopeIssue, SECRETS_TABLE_SQL, secretsKeyOf, SqlSecrets, StoreSecrets } from '../src/secrets';
import type { ISecretsObjects, ISqlDatabase, ISqlStatement } from '../src/secrets';

const KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => (i * 13) % 256)));

function objects(): ISecretsObjects & { held: Map<string, string> } {
  const held = new Map<string, string>();
  return {
    held,
    get: (key) => Promise.resolve(held.has(key) ? new Response(held.get(key)) : new Response('none', { status: 404 })),
    put: (key, body) => {
      held.set(key, body);
      return Promise.resolve(new Response('ok'));
    },
  };
}

type TValue = string | number | bigint | null | Uint8Array;
function sqlite(): ISqlDatabase {
  const db = new DatabaseSync(':memory:');
  db.exec(SECRETS_TABLE_SQL);
  const statement = (sql: string, values: TValue[] = []): ISqlStatement => ({
    bind: (...next: unknown[]) => statement(sql, next as TValue[]),
    first: <T>() => Promise.resolve((db.prepare(sql).get(...values) as T | undefined) ?? null),
    all: <T>() => Promise.resolve({ results: db.prepare(sql).all(...values) as T[] }),
    run: () => Promise.resolve({ meta: { changes: Number(db.prepare(sql).run(...values).changes) } }),
  });
  return { prepare: (sql) => statement(sql), batch: () => Promise.reject(new Error('not used')) };
}

describe('a host\'s secrets', () => {
  it('in an object store: one object a project, the secrets sealed in it — set, resolved by the narrowest scope, removed', async () => {
    const store = objects();
    const secrets = new ProjectSecrets(new StoreSecrets(store), aesGcmSealer(() => Promise.resolve(KEY)));
    expect(await secrets.list('site')).toEqual([]);
    expect(await secrets.set('site', { scope: '/', name: 'MAIL_KEY', value: 'k-wide', secret: true }, 'github:octocat')).toEqual({ ok: true });
    await secrets.set('site', { scope: '/shop/booking', name: 'MAIL_KEY', value: 'k-narrow', secret: true }, null);
    await secrets.set('site', { scope: '/', name: 'MAIL_FROM', value: 'hi@acme.test', secret: false }, null);
    const kept = store.held.get('secrets/site.json')!;
    expect(kept, 'nothing secret written in the clear').not.toContain('k-wide');
    expect(kept).toContain('hi@acme.test');
    expect(await secrets.resolve('site', 'shop', 'booking', 'MAIL_KEY')).toBe('k-narrow');
    expect(await secrets.resolve('site', 'shop', 'cart', 'MAIL_KEY')).toBe('k-wide');
    expect((await secrets.list('site')).map((v) => [v.scope, v.name, v.secret, v.value])).toEqual([
      ['/', 'MAIL_FROM', false, 'hi@acme.test'],
      ['/', 'MAIL_KEY', true, undefined],
      ['/shop/booking', 'MAIL_KEY', true, undefined],
    ]);
    expect(await secrets.remove('site', '/shop/booking', 'MAIL_KEY')).toBe(true);
    expect(await secrets.remove('site', '/shop/booking', 'MAIL_KEY')).toBe(false);
    expect(await secrets.resolve('site', 'shop', 'booking', 'MAIL_KEY')).toBe('k-wide');
    await expect(new StoreSecrets(store).list('../etc')).rejects.toThrow(/not a project/);
  });

  it('in any SQL: the table a host of its own creates takes the same store', async () => {
    const secrets = new ProjectSecrets(new SqlSecrets(sqlite()), aesGcmSealer(() => Promise.resolve(KEY)));
    await secrets.set('site', { scope: '/', name: 'DB_TOKEN', value: 't0ken', secret: true }, null);
    expect(await secrets.resolve('site', 'shop', 'booking', 'DB_TOKEN')).toBe('t0ken');
  });

  it('the root key: a key service\'s binding first, else a secret of the host\'s own — never one made up', async () => {
    const service = { get: () => Promise.resolve('from-the-service') };
    expect(await secretsKeyOf({ SECRETS_KEK: service, SECRETS_KEY: 'own' })!()).toBe('from-the-service');
    expect(await secretsKeyOf({ SECRETS_KEY: '  own-key  ' })!()).toBe('own-key');
    expect(secretsKeyOf({})).toBeNull();
    expect(secretsKeyOf({ SECRETS_KEY: '   ' })).toBeNull();
  });

  it('supports scoped @scope/pkg and nested tile secret scopes while rejecting /@host', async () => {
    expect(secretScopeIssue('/')).toBeNull();
    expect(secretScopeIssue('/@acme/shop')).toBeNull();
    expect(secretScopeIssue('/@acme/shop/forms/booking')).toBeNull();
    expect(secretScopeIssue(HOST_HELD_SCOPE)).not.toBeNull();
    expect(secretScopeIssue(`${HOST_HELD_SCOPE}/tile`)).not.toBeNull();
    expect(secretScopeIssue('/@acme/shop/')).not.toBeNull();
    expect(secretScopeIssue('/@acme/shop/../evil')).not.toBeNull();

    const secrets = new ProjectSecrets(new StoreSecrets(objects()), aesGcmSealer(() => Promise.resolve(KEY)));
    expect(await secrets.set('site', { scope: '/@acme/shop', name: 'API_KEY', value: 'pkg-wide', secret: true }, null)).toEqual({ ok: true });
    expect(await secrets.set('site', { scope: '/@acme/shop/forms/booking', name: 'API_KEY', value: 'tile-narrow', secret: true }, null)).toEqual({ ok: true });
    expect(await secrets.resolve('site', '@acme/shop', 'forms/booking', 'API_KEY')).toBe('tile-narrow');
    expect(await secrets.resolve('site', '@acme/shop', 'cart', 'API_KEY')).toBe('pkg-wide');

    await secrets.hold('site', 'SERVICE_KEY', 'host-only-secret', 'system');
    expect(await secrets.held('site', 'SERVICE_KEY')).toBe('host-only-secret');
    expect(await secrets.resolve('site', '@host', 'x', 'SERVICE_KEY')).toBeNull();
    expect(await secrets.resolve('site', '@host/tile', 'x', 'SERVICE_KEY')).toBeNull();
    expect(await secrets.resolve('site', 'Bad Pkg', 'x', 'SERVICE_KEY')).toBeNull();
  });
});
