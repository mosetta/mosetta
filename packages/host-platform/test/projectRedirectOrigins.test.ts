import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { CachedRegistry, MemoryRegistry, REGISTRY_MIGRATIONS, SqlRegistry } from '@mosetta/tenancy';
import type { ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { handleProjectRedirectOrigins, REDIRECT_ORIGINS_PATH } from '../src/platform/projectRedirectOriginsHttp';

function openSqliteRegistry(): { readonly db: ISqlDatabase; readonly raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  for (const step of REGISTRY_MIGRATIONS) raw.exec(step.sql);

  const prepare = (sql: string): ISqlStatement => {
    const stmt = raw.prepare(sql);
    let bound: unknown[] = [];
    const handle: ISqlStatement = {
      bind(...params: unknown[]) {
        bound = params;
        return handle;
      },
      first<T>() {
        return Promise.resolve((stmt.get(...(bound as never[])) as T | undefined) ?? null);
      },
      all<T>() {
        return Promise.resolve({ results: stmt.all(...(bound as never[])) as T[] });
      },
      run() {
        const res = stmt.run(...(bound as never[]));
        return Promise.resolve({ meta: { changes: Number(res.changes) } });
      },
    };
    return handle;
  };

  return {
    raw,
    db: {
      prepare,
      async batch(statements: readonly ISqlStatement[]) {
        raw.exec('BEGIN');
        try {
          const out = [];
          for (const st of statements) out.push(await st.run());
          raw.exec('COMMIT');
          return out;
        } catch (err) {
          raw.exec('ROLLBACK');
          throw err;
        }
      },
    },
  };
}

describe('PM-0135 project allowedRedirectOrigins persistence & HTTP API', () => {
  it('persists, normalizes, and validates allowedRedirectOrigins across SqlRegistry, MemoryRegistry, and CachedRegistry', async () => {
    const { db, raw } = openSqliteRegistry();
    try {
      const sqlReg = new SqlRegistry(db);
      const cached = new CachedRegistry(sqlReg);
      const memReg = new MemoryRegistry();

      for (const reg of [cached, memReg]) {
        const user = await reg.signIn({ issuer: 'https://idp.test', subject: 'owner-1', login: 'owner' });
        const created = await reg.create({ subdomain: 'acme', owner: user, newcomerLimit: 5, status: 'active' });
        expect(created.ok).toBe(true);
        if (!created.ok) throw new Error('expected created project');

        expect((await reg.bySubdomain('acme'))?.allowedRedirectOrigins).toEqual([]);

        // Reject invalid rules (http, wildcard TLD, path)
        expect(await reg.setAllowedRedirectOrigins(created.project.id, ['http://evil.com'])).toBe(false);
        expect(await reg.setAllowedRedirectOrigins(created.project.id, ['https://*.com'])).toBe(false);
        expect(await reg.setAllowedRedirectOrigins(created.project.id, ['https://login.example.com/path'])).toBe(false);
        expect(await reg.setAllowedRedirectOrigins('missing-project', ['https://login.example.com'])).toBe(false);

        // Save valid exact + wildcard rules (deduped & sorted)
        expect(await reg.setAllowedRedirectOrigins(created.project.id, [
          'HTTPS://Login.MyCompany.com',
          'https://*.clerk.accounts.dev',
          'https://login.mycompany.com',
        ])).toBe(true);

        expect((await reg.bySubdomain('acme'))?.allowedRedirectOrigins).toEqual([
          'https://*.clerk.accounts.dev',
          'https://login.mycompany.com',
        ]);

        // Clearing back to empty array works
        expect(await reg.setAllowedRedirectOrigins(created.project.id, [])).toBe(true);
        expect((await reg.bySubdomain('acme'))?.allowedRedirectOrigins).toEqual([]);
      }
    } finally {
      raw.close();
    }
  });

  it('enforces owner-only mutations, validates origins, and invalidates public project cache on /__mosetta__/redirect-origins', async () => {
    let stored: string[] = ['https://login.mycompany.com'];
    const invalidate = vi.fn();
    const here = {
      list: () => stored,
      set: (next: readonly string[]) => {
        stored = [...next];
        return Promise.resolve(true);
      },
      canonicalOrigin: 'https://acme.mosetta.dev',
      authOrigin: 'https://auth.mosetta.dev',
      invalidate,
    };

    // 501 when unavailable
    const unavail = await handleProjectRedirectOrigins(new Request(`https://acme.mosetta.dev${REDIRECT_ORIGINS_PATH}`), null, true);
    expect(unavail.status).toBe(501);

    // 405 on POST/DELETE
    const wrongMethod = await handleProjectRedirectOrigins(
      new Request(`https://acme.mosetta.dev${REDIRECT_ORIGINS_PATH}`, { method: 'POST' }),
      here,
      true,
    );
    expect(wrongMethod.status).toBe(405);

    // Non-owner can GET
    const memberGet = await handleProjectRedirectOrigins(
      new Request(`https://acme.mosetta.dev${REDIRECT_ORIGINS_PATH}`),
      here,
      false,
    );
    expect(memberGet.status).toBe(200);
    expect(await memberGet.json()).toEqual({
      origins: ['https://login.mycompany.com'],
      owner: false,
      canonicalOrigin: 'https://acme.mosetta.dev',
      authOrigin: 'https://auth.mosetta.dev',
    });

    // Non-owner PUT -> 403 OWNER_ONLY
    const memberPut = await handleProjectRedirectOrigins(
      new Request(`https://acme.mosetta.dev${REDIRECT_ORIGINS_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ origins: ['https://*.clerk.accounts.dev'] }),
      }),
      here,
      false,
    );
    expect(memberPut.status).toBe(403);
    expect(await memberPut.json()).toMatchObject({ error: { code: 'OWNER_ONLY' } });
    expect(invalidate).not.toHaveBeenCalled();

    // Owner PUT with invalid origin -> 400 INVALID_REDIRECT_ORIGIN
    const badPut = await handleProjectRedirectOrigins(
      new Request(`https://acme.mosetta.dev${REDIRECT_ORIGINS_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ origins: ['https://*.com'] }),
      }),
      here,
      true,
    );
    expect(badPut.status).toBe(400);
    expect(await badPut.json()).toMatchObject({ error: { code: 'INVALID_REDIRECT_ORIGIN' } });

    // Owner PUT with valid origins -> 200 + invalidated
    const okPut = await handleProjectRedirectOrigins(
      new Request(`https://acme.mosetta.dev${REDIRECT_ORIGINS_PATH}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ origins: ['https://*.clerk.accounts.dev', 'https://auth.acme.io'] }),
      }),
      here,
      true,
    );
    expect(okPut.status).toBe(200);
    expect(await okPut.json()).toEqual({
      origins: ['https://*.clerk.accounts.dev', 'https://auth.acme.io'],
      owner: true,
      canonicalOrigin: 'https://acme.mosetta.dev',
      authOrigin: 'https://auth.mosetta.dev',
    });
    expect(stored).toEqual(['https://*.clerk.accounts.dev', 'https://auth.acme.io']);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });
});
