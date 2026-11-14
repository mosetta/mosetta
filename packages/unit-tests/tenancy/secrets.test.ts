// A project's secrets: sealed under the root key for their place, given to a module by the narrowest
// scope, never shown back; the SQL store against a real SQLite with the real migrations.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { SqlRegistry } from '../../tenancy/src/tenancy';
import type { ISqlDatabase, ISqlStatement } from '../../tenancy/src/tenancy';
import { aesGcmSealer, MemorySecrets, ProjectSecrets, sealPlace, SqlSecrets } from '../../server/src/secrets';
import type { ISecretsStore } from '../../server/src/secrets';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrations = path.join(here, '..', '..', 'tenancy', 'migrations');

const KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i * 7 % 256)));
const OTHER_KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i * 11 % 256)));
const sealer = (key = KEY) => aesGcmSealer(() => Promise.resolve(key));

type TValue = string | number | bigint | null | Uint8Array;

function d1Like(db: DatabaseSync): ISqlDatabase {
  const statement = (sql: string, values: TValue[] = []): ISqlStatement & { runSync(): { meta: { changes: number } } } => ({
    bind: (...next: unknown[]) => statement(sql, next as TValue[]),
    first: <T>() => Promise.resolve((db.prepare(sql).get(...values) as T | undefined) ?? null),
    all: <T>() => Promise.resolve({ results: db.prepare(sql).all(...values) as T[] }),
    run: () => Promise.resolve({ meta: { changes: Number(db.prepare(sql).run(...values).changes) } }),
    runSync: () => ({ meta: { changes: Number(db.prepare(sql).run(...values).changes) } }),
  });
  return {
    prepare: (sql) => statement(sql),
    batch: (statements) => {
      db.exec('BEGIN');
      try {
        const results = statements.map((s) => (s as ReturnType<typeof statement>).runSync());
        db.exec('COMMIT');
        return Promise.resolve(results);
      } catch (e) {
        db.exec('ROLLBACK');
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    },
  };
}

function migrated(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of fs.readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(migrations, file), 'utf8'));
  }
  return db;
}

describe('sealing', () => {
  it('a sealed value opens for its own place only, under its own key, untampered', async () => {
    const place = sealPlace('p-1', '/acme/booking', 'D1_TOKEN');
    const sealed = await sealer().seal('tok-123', place);
    expect(sealed).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(sealed).not.toContain('tok-123');
    expect(await sealer().open(sealed, place)).toBe('tok-123');
    expect(await sealer().seal('tok-123', place), 'a fresh IV each time').not.toBe(sealed);
    await expect(sealer().open(sealed, sealPlace('p-2', '/acme/booking', 'D1_TOKEN')), 'another project').rejects.toThrow();
    await expect(sealer().open(sealed, sealPlace('p-1', '/', 'D1_TOKEN')), 'another scope').rejects.toThrow();
    await expect(sealer().open(sealed, sealPlace('p-1', '/acme/booking', 'MAIL_KEY')), 'another name').rejects.toThrow();
    await expect(sealer(OTHER_KEY).open(sealed, place), 'another key').rejects.toThrow();
    const [v, iv, body] = sealed.split('.');
    const flipped = `${v}.${iv}.${body[0] === 'A' ? 'B' : 'A'}${body.slice(1)}`;
    await expect(sealer().open(flipped, place), 'tampered').rejects.toThrow();
  });

  it('a key that is not 32 bytes is refused, and the refusal is not kept', async () => {
    let material = btoa('short');
    const s = aesGcmSealer(() => Promise.resolve(material));
    await expect(s.seal('x', 'p')).rejects.toThrow(/32 random bytes/);
    material = KEY;
    expect(await s.open(await s.seal('x', 'p'), 'p')).toBe('x');
  });

  it('the key is asked for once for many concurrent seals', async () => {
    let asked = 0;
    const s = aesGcmSealer(() => {
      asked++;
      return Promise.resolve(KEY);
    });
    await Promise.all(Array.from({ length: 5 }, (_, i) => s.seal(String(i), 'p')));
    expect(asked).toBe(1);
  });
});

function describeSecrets(label: string, storeOf: () => ISecretsStore) {
  describe(label, () => {
    it('a module is given the narrowest scope that names a value; a secret never comes back in the listing', async () => {
      const store = storeOf();
      const secrets = new ProjectSecrets(store, sealer());
      expect(await secrets.set('p-1', { scope: '/', name: 'D1_TOKEN', value: 'wide', secret: true }, 'github:octocat')).toEqual({ ok: true });
      await secrets.set('p-1', { scope: '/acme', name: 'D1_TOKEN', value: 'distribution', secret: true }, 'github:octocat');
      await secrets.set('p-1', { scope: '/acme/booking', name: 'D1_TOKEN', value: 'module', secret: true }, 'github:octocat');
      await secrets.set('p-1', { scope: '/acme', name: 'MAIL_FROM', value: 'hello@acme.test', secret: false }, 'github:octocat');
      await secrets.set('p-2', { scope: '/', name: 'D1_TOKEN', value: 'another project', secret: true }, null);

      expect(await secrets.resolve('p-1', 'acme', 'booking', 'D1_TOKEN')).toBe('module');
      expect(await secrets.resolve('p-1', 'acme', 'bookings', 'D1_TOKEN'), 'another module of the distribution').toBe('distribution');
      expect(await secrets.resolve('p-1', 'blog', 'comments', 'D1_TOKEN'), 'another distribution').toBe('wide');
      expect(await secrets.resolve('p-1', 'acme', 'booking', 'MAIL_FROM')).toBe('hello@acme.test');
      expect(await secrets.resolve('p-1', 'blog', 'comments', 'MAIL_FROM'), 'not in its scopes').toBeNull();
      expect(await secrets.resolve('p-1', 'acme', 'booking', 'NOTHING')).toBeNull();
      expect(await secrets.resolve('p-2', 'acme', 'booking', 'D1_TOKEN')).toBe('another project');

      const listed = await secrets.list('p-1');
      expect(listed.map((e) => `${e.scope} ${e.name}`)).toEqual(['/ D1_TOKEN', '/acme D1_TOKEN', '/acme MAIL_FROM', '/acme/booking D1_TOKEN']);
      expect(listed.find((e) => e.name === 'MAIL_FROM')).toMatchObject({ secret: false, value: 'hello@acme.test', updatedBy: 'github:octocat' });
      for (const entry of listed.filter((e) => e.secret)) expect(entry).not.toHaveProperty('value');
      const kept = await store.list('p-1');
      expect(kept.filter((e) => e.secret).every((e) => e.value.startsWith('v1.') && !e.value.includes('module')), 'kept sealed').toBe(true);
    });

    it('a change is seen at once here; a removed value is gone', async () => {
      const secrets = new ProjectSecrets(storeOf(), sealer());
      await secrets.set('p-1', { scope: '/acme', name: 'KEY', value: 'one', secret: true }, null);
      expect(await secrets.resolve('p-1', 'acme', 'booking', 'KEY')).toBe('one');
      await secrets.set('p-1', { scope: '/acme', name: 'KEY', value: 'two', secret: true }, null);
      expect(await secrets.resolve('p-1', 'acme', 'booking', 'KEY')).toBe('two');
      expect(await secrets.remove('p-1', '/acme', 'KEY')).toBe(true);
      expect(await secrets.resolve('p-1', 'acme', 'booking', 'KEY')).toBeNull();
      expect(await secrets.remove('p-1', '/acme', 'KEY')).toBe(false);
    });

    it('names, scopes and sizes are checked', async () => {
      const secrets = new ProjectSecrets(storeOf(), sealer());
      for (const [scope, name] of [['/', 'd1_token'], ['/', '1KEY'], ['acme', 'KEY'], ['/Acme', 'KEY'], ['/acme/booking/x', 'KEY'], ['/acme/Booking', 'KEY']]) {
        expect(await secrets.set('p-1', { scope, name, value: 'v', secret: true }, null), `${scope} ${name}`).toMatchObject({ ok: false, code: 'INVALID_SECRET' });
      }
      expect(await secrets.set('p-1', { scope: '/', name: 'KEY', value: 'x'.repeat(8 * 1024 + 1), secret: false }, null)).toMatchObject({ ok: false });
      await expect(secrets.resolve('p-1', 'acme', 'booking', 'lower')).rejects.toThrow(/UPPER_SNAKE_CASE/);
    });
  });
}

describeSecrets('project secrets in memory', () => new MemorySecrets());
describeSecrets('project secrets over SQLite', () => {
  const db = migrated();
  for (const id of ['p-1', 'p-2']) {
    db.prepare('INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, `site-${id}`, 'active', 'shared', `projects/${id}/`, '2026-10-15T00:00:00Z');
  }
  return new SqlSecrets(d1Like(db));
});

describe('project secrets: kept a short while, gone with the project', () => {
  it('an opened value is kept for 30 s in memory: another Worker\'s change is seen after it', async () => {
    let now = 0;
    const store = new MemorySecrets();
    const reader = new ProjectSecrets(store, sealer(), { now: () => now });
    const writer = new ProjectSecrets(store, sealer(), { now: () => now });
    await writer.set('p-1', { scope: '/', name: 'KEY', value: 'one', secret: true }, null);
    expect(await reader.resolve('p-1', 'acme', 'booking', 'KEY')).toBe('one');
    await writer.set('p-1', { scope: '/', name: 'KEY', value: 'two', secret: true }, null);
    now = 29_999;
    expect(await reader.resolve('p-1', 'acme', 'booking', 'KEY'), 'kept').toBe('one');
    now = 30_000;
    expect(await reader.resolve('p-1', 'acme', 'booking', 'KEY')).toBe('two');
  });

  it('removing a project removes its secrets', async () => {
    const db = d1Like(migrated());
    const registry = new SqlRegistry(db);
    const octocat = await registry.personAt('github', 'octocat');
    await registry.setProjectLimit(octocat, 1);
    const created = await registry.create({ subdomain: 'acme', owner: octocat });
    if (!created.ok) throw new Error(created.code);
    const secrets = new ProjectSecrets(new SqlSecrets(db), sealer());
    await secrets.set(created.project.id, { scope: '/', name: 'KEY', value: 'v', secret: true }, null);
    expect(await secrets.list(created.project.id)).toHaveLength(1);
    expect(await registry.remove(created.project.id)).toBe(true);
    expect(await new SqlSecrets(db).list(created.project.id)).toEqual([]);
  });
});
