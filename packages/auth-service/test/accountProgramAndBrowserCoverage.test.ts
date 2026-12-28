import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AccessKeyRepository,
  AccessPassPolicy,
  CurrentProjectAccessCache,
  IdentityAuthorizationCodes,
  IdentityError,
  IdentitySecrets,
} from '../../identity/src/identity';
import type { IIdentityDelegatedAccess } from '../../identity/src/identity';
import {
  INTERNAL_SECRET_HEADER,
  ProjectAuthorizationHttp,
  ProjectAuthorizationHttpClient,
  ProjectPermissionCatalogues,
  RegistryIdentityConsent,
  RegistryProjectAuthorization,
} from '../../host-platform/src/host-platform';
import { BROWSER_SESSION_COOKIE, IDENTITY_COOKIE_PREFIX, IDENTITY_HEADER, SITE_HEADER } from '@mosetta/server-action/core';
import { SqlRegistry } from '../../tenancy/src/tenancy';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import { BrowserSessionCas } from '../src/browser/browserSessionCas';
import {
  AUTH_INTERNAL_PREFIX,
  AuthHttpClient,
  AuthInternalHttp,
  AuthServiceHttp,
  BROWSER_IDENTITY_PATH,
  BrowserSessionLocator,
  IdentityAccountProgramAttempts,
  IdentityApiAccess,
  IdentityBrowserHttp,
  IdentityDeviceHttp,
  MemoryAccountAttemptStorage,
  MemoryBrowserSessionSlotStorage,
  MemoryBrowserSessionStore,
  SqlBrowserSessionStore,
  SqlAccountAttemptStorage,
  SyncSqlAccountAttemptStorage,
  WorkosUserIdentities,
  createIdentityRuntime,
  createInvitationRuntime,
  createSignInConfig,
  normalizeIdentityOrigin,
} from '../src/auth-service';
import { IdentityHostAccess } from '../src/consumer/hostAccess';
import type {
  IAccountAttemptRow,
  IBrowserLoginRow,
  IBrowserSessionRow,
  IIdentityServiceBinding,
  ISyncSqlAccountAttemptStorage,
} from '../src/auth-service';

afterEach(() => vi.restoreAllMocks());

async function createTestStack(options: {
  internalSecret?: string;
  bindingFails?: boolean;
} = {}) {
  const raw = migrated();
  const db = d1Like(raw);
  const registry = new SqlRegistry(db);
  const owner = await registry.signIn({ issuer: 'https://oidc.example', subject: 'sub-alice', login: 'alice' });
  await registry.setProjectLimit(owner, 5);
  const created = await registry.create({ subdomain: 'shop', owner });
  if (!created.ok) throw new Error('expected project');
  const project = created.project;
  await registry.setStatus(project.id, 'active');
  raw.prepare('UPDATE projects SET ready = 1 WHERE id = ?').run(project.id);

  const catalogues = new ProjectPermissionCatalogues(
    () => Promise.resolve(Response.json({ version: 1, palettes: {} })),
    Date.now,
    0,
  );
  const providers = () => [{
    name: 'pub',
    source: 'host',
    store: 'public-code' as const,
    intent: 'read' as const,
    connector: { transport: 'web' as const, url: 'https://cdn.example/' },
  }];
  const authzSource = new RegistryProjectAuthorization(registry, providers, catalogues);
  const consentSource = new RegistryIdentityConsent(registry, providers, catalogues, {
    projectsDomain: 'mosetta.app',
    platformDomain: 'mosetta.org',
    cabinetOrigin: 'https://platform.mosetta.org',
  });

  const internalSecret = options.internalSecret ?? 'test-internal-secret-123456';
  const projectAuthHttp = new ProjectAuthorizationHttp({
    snapshot: (personId, projectId, fresh) => authzSource.read(personId, projectId, fresh),
    consentTemplates: (personId, resource) => consentSource.templates(personId, resource),
    browserOrigin: (origin, projectId) => consentSource.browser(origin, projectId),
  }, internalSecret);
  const projectAuthClient = new ProjectAuthorizationHttpClient({
    baseUrl: 'https://platform.internal',
    secret: internalSecret,
    fetch: {
      fetch: async (request) => {
        if (options.bindingFails) throw new Error('upstream boom');
        return (await projectAuthHttp.handle(request)) ?? new Response(null, { status: 404 });
      },
    },
  });

  const generated = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privateKey = { ...await crypto.subtle.exportKey('jwk', generated.privateKey), kid: 'cov-k1' };
  const issuer = 'https://auth.example.test';
  const audience = 'mosetta:cov';
  const config = {
    db,
    binding: projectAuthClient,
    keys: new AccessKeyRepository({ keys: [privateKey] }, 'cov-k1'),
    policy: new AccessPassPolicy({ issuer, audience }),
    cache: new CurrentProjectAccessCache(null, Date.now, 0),
    ttlMs: 0,
  };

  const runtimeOf = () => createIdentityRuntime(config);
  const sessions = new MemoryBrowserSessionStore(runtimeOf, () => issuer);
  const server = new AuthServiceHttp({
    origin: issuer,
    internalSecret,
    runtime: runtimeOf,
    sessions: () => sessions,
    invitations: (token) => createInvitationRuntime(config, token, 60_000),
    signInConfig: (current) => createSignInConfig(config, current, {
      issuer: 'https://idp.example',
      clientId: 'client-123',
      clientSecret: 'secret-456',
      cabinetOrigin: 'https://platform.mosetta.org',
      sessions,
    }),
  });
  const authFetcher = { fetch: (request: Request) => server.handle(request) };
  const client = new AuthHttpClient({ baseUrl: issuer, secret: internalSecret, fetch: authFetcher });

  return { raw, db, registry, owner, project, issuer, audience, internalSecret, config, runtimeOf, sessions, server, authFetcher, client };
}

function createFakeSyncSqlStorage(withInitialSlotId: boolean): {
  storage: ISyncSqlAccountAttemptStorage;
  alterCalls: number;
} {
  const rows = new Map<string, IAccountAttemptRow>();
  let hasSlotId = withInitialSlotId;
  const state = { alterCalls: 0 };

  const storage: ISyncSqlAccountAttemptStorage = {
    sql: {
      exec<T = Record<string, unknown>>(sql: string, ...params: unknown[]): { toArray(): T[] } {
        if (sql.startsWith('CREATE TABLE')) return { toArray: () => [] };
        if (sql.startsWith('PRAGMA table_info')) {
          const cols = hasSlotId ? [{ name: 'state_hash' }, { name: 'slot_id' }] : [{ name: 'state_hash' }];
          return { toArray: () => cols as unknown as T[] };
        }
        if (sql.startsWith('ALTER TABLE')) {
          hasSlotId = true;
          state.alterCalls += 1;
          return { toArray: () => [] };
        }
        if (sql.startsWith('SELECT count(*)')) {
          const [slotId, nowSec] = params as [string, number];
          let n = 0;
          for (const row of rows.values()) {
            if (row.slot_id === slotId && row.status === 'pending' && row.expires_at > nowSec) n += 1;
          }
          return { toArray: () => [{ n }] as unknown as T[] };
        }
        if (sql.startsWith('INSERT INTO')) {
          const [state_hash, slot_id, person_id, session_id, client_id, redirect_uri, verifier, expires_at] = params as [
            string, string, string, string, string, string, string, number,
          ];
          rows.set(`${slot_id}:${state_hash}`, {
            state_hash, slot_id, person_id, session_id, client_id, redirect_uri, verifier, expires_at, status: 'pending', code_hash: null,
          });
          return { toArray: () => [] };
        }
        if (sql.startsWith('SELECT *')) {
          const [slotId, stateHash] = params as [string, string];
          const found = rows.get(`${slotId}:${stateHash}`);
          return { toArray: () => (found ? [{ ...found }] : []) as unknown as T[] };
        }
        if (sql.includes('SET status = \'uncertain\'')) {
          const [codeHash, slotId, stateHash] = params as [string | null, string, string];
          const key = `${slotId}:${stateHash}`;
          const found = rows.get(key);
          if (!found || found.status !== 'pending') return { toArray: () => [] };
          rows.set(key, { ...found, status: 'uncertain', verifier: null, code_hash: codeHash });
          return { toArray: () => [{ state_hash: stateHash }] as unknown as T[] };
        }
        if (sql.includes('SET status = \'consumed\'')) {
          const [slotId, stateHash] = params as [string, string];
          const key = `${slotId}:${stateHash}`;
          const found = rows.get(key);
          if (found) rows.set(key, { ...found, status: 'consumed' });
          return { toArray: () => [] };
        }
        return { toArray: () => [] };
      },
    },
  };

  return {
    storage,
    get alterCalls() {
      return state.alterCalls;
    },
  };
}

describe('Account program storage adapters (Memory, Sql, SyncSql)', () => {
  it('exercises MemoryAccountAttemptStorage lifecycle, slot isolation, and single-use CAS claim', async () => {
    const store = new MemoryAccountAttemptStorage();
    await store.ensureSchema();
    expect(await store.countPending('slot-a', 100)).toBe(0);
    expect(await store.readAttempt('slot-a', 'missing')).toBeNull();
    expect(await store.claimAttempt('slot-a', 'missing', 'c1')).toBe(false);
    await store.markConsumed('slot-a', 'missing');

    await store.insertAttempt('slot-a', {
      state_hash: 'h1',
      person_id: 'p1',
      session_id: 's1',
      client_id: 'c1',
      redirect_uri: 'https://auth.example.test/account/program/callback',
      verifier: 'v1',
      expires_at: 200,
    });
    await store.insertAttempt('slot-b', {
      state_hash: 'h1',
      person_id: 'p1',
      session_id: 's1',
      client_id: 'c1',
      redirect_uri: 'https://auth.example.test/account/program/callback',
      verifier: 'v2',
      expires_at: 200,
    });

    expect(await store.countPending('slot-a', 100)).toBe(1);
    expect(await store.countPending('slot-a', 200)).toBe(0);
    const read = await store.readAttempt('slot-a', 'h1');
    expect(read?.verifier).toBe('v1');
    expect(read?.status).toBe('pending');

    expect(await store.claimAttempt('slot-a', 'h1', 'codehash')).toBe(true);
    expect(await store.claimAttempt('slot-a', 'h1', 'codehash')).toBe(false);
    const afterClaim = await store.readAttempt('slot-a', 'h1');
    expect(afterClaim?.status).toBe('uncertain');
    expect(afterClaim?.verifier).toBeNull();
    expect(afterClaim?.code_hash).toBe('codehash');

    await store.markConsumed('slot-a', 'h1');
    expect((await store.readAttempt('slot-a', 'h1'))?.status).toBe('consumed');
    expect(await store.countPending('slot-b', 100)).toBe(1);
  });

  it('exercises SqlAccountAttemptStorage over SQLite and retries schema initialization after failure', async () => {
    const raw = migrated();
    const db = d1Like(raw);
    let failOnce = true;
    const flakyDb = {
      ...db,
      prepare(sql: string) {
        if (failOnce) {
          failOnce = false;
          return {
            bind: () => flakyDb.prepare(sql),
            run: () => Promise.reject(new Error('transient init failure')),
            first: () => Promise.reject(new Error('transient init failure')),
            all: () => Promise.reject(new Error('transient init failure')),
          };
        }
        return db.prepare(sql);
      },
    };
    const store = new SqlAccountAttemptStorage(flakyDb);
    await expect(store.ensureSchema()).rejects.toThrow('transient init failure');
    await store.ensureSchema();

    expect(await store.countPending('s1', 100)).toBe(0);
    await store.insertAttempt('s1', {
      state_hash: 'sh1',
      person_id: 'p1',
      session_id: 'sess1',
      client_id: 'cli1',
      redirect_uri: 'https://auth.example.test/account/program/callback',
      verifier: 'ver1',
      expires_at: 500,
    });
    expect(await store.countPending('s1', 100)).toBe(1);
    expect((await store.readAttempt('s1', 'sh1'))?.verifier).toBe('ver1');
    expect(await store.claimAttempt('s1', 'sh1', 'ch1')).toBe(true);
    expect(await store.claimAttempt('s1', 'sh1', 'ch1')).toBe(false);
    await store.markConsumed('s1', 'sh1');
    expect((await store.readAttempt('s1', 'sh1'))?.status).toBe('consumed');
  });

  it('exercises SyncSqlAccountAttemptStorage including legacy slot_id migration', async () => {
    const fake = createFakeSyncSqlStorage(false);
    const store = new SyncSqlAccountAttemptStorage(fake.storage);
    expect(fake.alterCalls).toBe(1);
    await store.ensureSchema();
    expect(await store.countPending('default', 10)).toBe(0);
    await store.insertAttempt('default', {
      state_hash: 'sync-h1',
      person_id: 'p1',
      session_id: 's1',
      client_id: 'c1',
      redirect_uri: 'https://auth.example.test/account/program/callback',
      verifier: 'v1',
      expires_at: 999,
    });
    expect(await store.countPending('default', 10)).toBe(1);
    expect((await store.readAttempt('default', 'sync-h1'))?.status).toBe('pending');
    expect(await store.claimAttempt('default', 'sync-h1', null)).toBe(true);
    expect(await store.claimAttempt('default', 'sync-h1', null)).toBe(false);
    await store.markConsumed('default', 'sync-h1');
    expect((await store.readAttempt('default', 'sync-h1'))?.status).toBe('consumed');
  });
});

describe('IdentityAccountProgramAttempts prepare and complete flows', () => {
  it('validates origin, labels, pending cap, opaque tokens, denial, and full PKCE token exchange', async () => {
    const s = await createTestStack();
    const runtime = s.runtimeOf();
    const session = await runtime.manager.open({ personId: s.owner.id, kind: 'session', label: 'Test' });

    expect(() => new IdentityAccountProgramAttempts(new MemoryAccountAttemptStorage(), runtime, `${s.issuer}/extra`))
      .toThrow(IdentityError);

    const storage = new MemoryAccountAttemptStorage();
    let nowSec = Math.floor(Date.now() / 1000);
    const attempts = new IdentityAccountProgramAttempts(storage, runtime, s.issuer, () => nowSec, 'slot-main');

    // Invalid label rejected
    await expect(attempts.prepare(session.accessToken, '')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // Prepare + complete with denial (code === null)
    const deniedPrep = await attempts.prepare(session.accessToken, 'CLI key denied');
    const deniedNonce = new URL(deniedPrep.authorizationUrl).searchParams.get('request');
    expect(deniedNonce).toBeTruthy();
    const deniedPreview = await runtime.authorization.view(deniedNonce!, session.accessToken);
    const deniedRedirect = await runtime.authorization.deny(deniedNonce!, session.accessToken);
    const deniedState = new URL(deniedRedirect).searchParams.get('state')!;
    expect(deniedPreview.mode).toBe('program');

    // Malformed state or code rejected
    await expect(attempts.complete(session.accessToken, 'bad state!', null)).rejects.toMatchObject({ code: 'INVALID_PASS' });
    await expect(attempts.complete(session.accessToken, deniedState, 'bad code!')).rejects.toMatchObject({ code: 'INVALID_PASS' });

    const deniedResult = await attempts.complete(session.accessToken, deniedState, null);
    expect(deniedResult).toEqual({ denied: true });
    // Replaying consumed attempt fails with IDENTITY_UNAVAILABLE
    await expect(attempts.complete(session.accessToken, deniedState, null)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });

    // Full approved PKCE flow
    const okPrep = await attempts.prepare(session.accessToken, 'CLI key approved');
    const okNonce = new URL(okPrep.authorizationUrl).searchParams.get('request')!;
    const okView = await runtime.authorization.view(okNonce, session.accessToken);
    const templateIds = okView.view?.templates.map((t) => t.id) ?? [];
    expect(templateIds.length).toBeGreaterThan(0);
    const approvedRedirect = await runtime.authorization.approve(okNonce, session.accessToken, [templateIds[0]]);
    const approvedUrl = new URL(approvedRedirect);
    const okState = approvedUrl.searchParams.get('state')!;
    const okCode = approvedUrl.searchParams.get('code')!;

    // Wrong code binding fails with INVALID_PASS without consuming the pending attempt
    await expect(attempts.complete(session.accessToken, okState, IdentitySecrets.random()))
      .rejects.toMatchObject({ code: 'INVALID_PASS' });

    const okResult = await attempts.complete(session.accessToken, okState, okCode);
    expect(okResult.denied).toBe(false);
    if (!okResult.denied) {
      expect(okResult.issuer).toBe(s.issuer);
      expect(okResult.tokens.accessToken).toBeTruthy();
      // Program token cannot call prepare() (requires kind === 'session')
      await expect(attempts.prepare(okResult.tokens.accessToken, 'Nested program'))
        .rejects.toMatchObject({ code: 'FORBIDDEN' });
    }

    // Expired attempt fails with INVALID_PASS
    const expPrep = await attempts.prepare(session.accessToken, 'Expiring key');
    const expNonce = new URL(expPrep.authorizationUrl).searchParams.get('request')!;
    await runtime.authorization.view(expNonce, session.accessToken);
    const expRedirect = await runtime.authorization.deny(expNonce, session.accessToken);
    const expState = new URL(expRedirect).searchParams.get('state')!;
    nowSec += 3600;
    await expect(attempts.complete(session.accessToken, expState, null)).rejects.toMatchObject({ code: 'INVALID_PASS' });

    // SyncSql storage constructor branch + 16 pending attempts cap
    const syncFake = createFakeSyncSqlStorage(true);
    const capped = new IdentityAccountProgramAttempts(syncFake.storage, runtime, s.issuer, () => Math.floor(Date.now() / 1000));
    for (let i = 0; i < 16; i += 1) {
      await capped.prepare(session.accessToken, `Key ${i}`);
    }
    await expect(capped.prepare(session.accessToken, 'Key 17')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });
});

describe('MemoryBrowserSessionSlotStorage CAS transitions', () => {
  const sampleSession: IBrowserSessionRow = {
    origin: 'https://site.example',
    session_id: 'sess-1',
    access_token: 'at-1',
    refresh_token: 'rt-1',
    access_expires: 200,
    session_expires: 1000,
    status: 'ready',
    revision: 1,
    claim_token: null,
    claim_expires_at: null,
  };

  const sampleLogin: IBrowserLoginRow = {
    origin: 'https://site.example',
    state_hash: 'state-h',
    verifier: 'ver-1',
    return_to: '/workbench',
    expires_at: 500,
    status: 'pending',
    code_hash: null,
    claim_token: null,
    claim_expires_at: null,
  };

  it('exercises session CAS claim, commit, settle, expire, and delete guards', async () => {
    const slot = new MemoryBrowserSessionSlotStorage('slot-1');
    expect(await slot.readSession()).toBeNull();
    expect(await slot.claimSessionRefresh(1, 'c1', 100)).toBeNull();
    expect(await slot.commitSessionRefresh('c1', sampleSession)).toBe(false);
    expect(await slot.settleSessionUncertain('c1')).toBe(false);
    expect(await slot.expireSessionClaim('c1', 200)).toBe(false);
    expect(await slot.deleteSessionIfClaimed('c1')).toBe(false);

    expect(await slot.insertSessionIfEmpty(sampleSession)).toBe(true);
    expect(await slot.insertSessionIfEmpty(sampleSession)).toBe(false);
    expect((await slot.readSession())?.session_id).toBe('sess-1');

    // Wrong revision fails
    expect(await slot.claimSessionRefresh(99, 'c1', 500)).toBeNull();
    const claimed = await slot.claimSessionRefresh(1, 'c1', 500);
    expect(claimed?.status).toBe('uncertain');
    expect(await slot.claimSessionRefresh(1, 'c2', 500)).toBeNull();

    // Expire before deadline fails, after deadline succeeds
    expect(await slot.expireSessionClaim('wrong', 600)).toBe(false);
    expect(await slot.expireSessionClaim('c1', 400)).toBe(false);
    expect(await slot.expireSessionClaim('c1', 500)).toBe(true);

    // Re-insert fresh session to test commit & settle & delete
    await slot.deleteSessionAndLogin();
    await slot.insertSessionIfEmpty(sampleSession);
    await slot.claimSessionRefresh(1, 'c2', 500);
    expect(await slot.commitSessionRefresh('wrong', sampleSession)).toBe(false);
    expect(await slot.commitSessionRefresh('c2', { ...sampleSession, revision: 2, access_token: 'at-2' })).toBe(true);
    expect((await slot.readSession())?.revision).toBe(2);

    await slot.claimSessionRefresh(2, 'c3', 500);
    expect(await slot.settleSessionUncertain('wrong')).toBe(false);
    expect(await slot.settleSessionUncertain('c3')).toBe(true);

    await slot.deleteSessionAndLogin();
    await slot.insertSessionIfEmpty(sampleSession);
    await slot.claimSessionRefresh(1, 'c4', 500);
    expect(await slot.deleteSessionIfClaimed('wrong')).toBe(false);
    expect(await slot.deleteSessionIfClaimed('c4')).toBe(true);
    expect(await slot.readSession()).toBeNull();
  });

  it('exercises login CAS create, claim, complete, settle, and expire guards', async () => {
    const slot = new MemoryBrowserSessionSlotStorage('slot-2');
    expect(await slot.readLogin()).toBeNull();
    expect(await slot.claimLogin('state-h', 'code-h', 'c1', 500)).toBeNull();
    expect(await slot.completeLoginAndWriteSession('c1', sampleSession)).toBe(false);
    expect(await slot.settleLoginUncertain('c1')).toBe(false);
    expect(await slot.expireLoginClaim('c1', 600)).toBe(false);

    expect(await slot.createLoginIfEmpty(sampleLogin)).toBe(true);
    expect(await slot.createLoginIfEmpty(sampleLogin)).toBe(false);
    expect((await slot.readLogin())?.status).toBe('pending');

    expect(await slot.claimLogin('wrong', 'code-h', 'c1', 500)).toBeNull();
    const claimed = await slot.claimLogin('state-h', 'code-h', 'c1', 500);
    expect(claimed?.status).toBe('uncertain');

    expect(await slot.expireLoginClaim('c1', 400)).toBe(false);
    expect(await slot.expireLoginClaim('c1', 500)).toBe(true);

    await slot.deleteSessionAndLogin();
    await slot.createLoginIfEmpty(sampleLogin);
    await slot.claimLogin('state-h', 'code-h', 'c2', 500);
    expect(await slot.settleLoginUncertain('wrong')).toBe(false);
    expect(await slot.settleLoginUncertain('c2')).toBe(true);

    await slot.deleteSessionAndLogin();
    await slot.createLoginIfEmpty(sampleLogin);
    await slot.claimLogin('state-h', 'code-h', 'c3', 500);
    expect(await slot.completeLoginAndWriteSession('wrong', sampleSession)).toBe(false);
    expect(await slot.completeLoginAndWriteSession('c3', sampleSession)).toBe(true);
    expect((await slot.readLogin())?.status).toBe('complete');
    expect((await slot.readSession())?.status).toBe('ready');
    // Cannot create new login when session exists
    expect(await slot.createLoginIfEmpty(sampleLogin)).toBe(false);
  });
});

describe('IdentityBrowserHttp BFF routes and cookie recovery', () => {
  const validToken = 'a'.repeat(43);
  const validToken2 = 'b'.repeat(43);
  const validState = 's'.repeat(43);
  const validCode = 'c'.repeat(43);

  function mockAuthority(overrides: Partial<IIdentityServiceBinding> = {}): IIdentityServiceBinding {
    return {
      publicKeys: () => Promise.resolve({ ok: true, value: { keys: [] } }),
      current: () => Promise.resolve({ ok: false, code: 'INVALID_PASS' }),
      profile: () => Promise.resolve({ ok: false, code: 'INVALID_PASS' }),
      refresh: () => Promise.resolve({ ok: false, code: 'INVALID_PASS' }),
      redeemBrowser: () => Promise.resolve({ ok: false, code: 'INVALID_PASS' }),
      delegate: () => Promise.resolve({ ok: false, code: 'INVALID_PASS' }),
      prepareBrowser: () => Promise.resolve({
        ok: true,
        value: {
          cookie: validToken,
          state: validState,
          expiresAt: Math.floor(Date.now() / 1000) + 300,
          authorizationUrl: 'https://auth.example.test/authorize?request=req1',
        },
      }),
      completeBrowser: () => Promise.resolve({
        ok: true,
        value: { returnTo: '/workbench', sessionExpiresAt: Math.floor(Date.now() / 1000) + 3600 },
      }),
      browserAccess: () => Promise.resolve({ ok: true, value: 'jwt-access-token' }),
      revokeBrowser: () => Promise.resolve({ ok: true, value: true }),
      ...overrides,
    };
  }

  it('validates origin, routes, methods, start returnTo sanitization, callback, signed-out, logout, and access()', async () => {
    expect(() => new IdentityBrowserHttp({ origin: 'http://insecure.example', authority: mockAuthority() }))
      .toThrow(IdentityError);
    expect(() => new IdentityBrowserHttp({ origin: 'https://site.example/path', authority: mockAuthority() }))
      .toThrow(IdentityError);

    const prepareCalls: string[] = [];
    const revokedCookies: string[] = [];
    const browser = new IdentityBrowserHttp({
      origin: 'https://site.example',
      projectId: 'proj-1',
      authority: mockAuthority({
        prepareBrowser: (input) => {
          prepareCalls.push(input.returnTo);
          return Promise.resolve({
            ok: true,
            value: {
              cookie: validToken,
              state: validState,
              expiresAt: Math.floor(Date.now() / 1000) + 300,
              authorizationUrl: 'https://auth.example.test/authorize?request=req1',
            },
          });
        },
        revokeBrowser: (_origin, cookie) => {
          revokedCookies.push(cookie);
          return Promise.resolve({ ok: true, value: true });
        },
      }),
    });

    // Non-browser route -> null, wrong origin -> 404, wrong method -> 405
    expect(await browser.handle(new Request('https://site.example/other'))).toBeNull();
    expect((await browser.handle(new Request(`https://evil.example${BROWSER_IDENTITY_PATH}/start`)))?.status).toBe(404);
    expect((await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/start`, { method: 'POST' })))?.status).toBe(405);
    expect((await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/logout`, { method: 'GET' })))?.status).toBe(405);

    // Start with valid relative return, cross-origin return, identity-prefix return, and overlong return
    const start1 = await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/start?return=%2Fdocs%3Fa%3D1`));
    expect(start1?.status).toBe(302);
    expect(start1?.headers.get('location')).toBe('https://auth.example.test/authorize?request=req1');
    expect(start1?.headers.get('set-cookie')).toContain(`${IDENTITY_COOKIE_PREFIX}login-${validState}=${validToken}`);

    await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/start?return=https%3A%2F%2Fevil.example%2Fp`));
    await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/start?return=${encodeURIComponent(BROWSER_IDENTITY_PATH + '/logout')}`));
    await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/start?return=${'a'.repeat(4100)}`));
    await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/start?return=${encodeURIComponent('https://site.example//evil.com/phish')}`));
    await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/start?return=${encodeURIComponent('https://site.example//__mosetta__/identity/logout')}`));
    await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/start?return=${encodeURIComponent('https://site.example/\\evil.com')}`));
    expect(prepareCalls).toEqual(['/docs?a=1', '/workbench', '/workbench', '/workbench', '/workbench', '/workbench', '/workbench']);

    // Direct BrowserSessionCas validation rejects protocol-relative, backslash, and double-slash identity paths
    for (const badReturn of [
      'https://site.example//evil.com/phish',
      'https://site.example///evil.com/phish',
      '//evil.com/phish',
      'https://site.example//__mosetta__/identity/logout',
      'https://site.example/\\evil.com',
      '/\\evil.com',
      '',
    ]) {
      expect(() => BrowserSessionCas.validateLoginReturnPath({ origin: 'https://site.example', returnTo: badReturn }))
        .toThrow(IdentityError);
    }
    expect(BrowserSessionCas.validateLoginReturnPath({
      origin: 'https://site.example',
      returnTo: 'https://site.example/editor?tab=1#top',
    })).toBe('/editor?tab=1#top');

    // Callback defense-in-depth: unsafe returnTo in completeBrowser falls back to /workbench instead of redirecting off-origin
    const unsafeReturnBrowser = new IdentityBrowserHttp({
      origin: 'https://site.example',
      authority: mockAuthority({
        completeBrowser: () => Promise.resolve({
          ok: true,
          value: { returnTo: '//evil.com/phish', sessionExpiresAt: Math.floor(Date.now() / 1000) + 60 },
        }),
      }),
    });
    const safeCb = await unsafeReturnBrowser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/callback?state=${validState}&code=${validCode}`, {
      headers: { cookie: `${IDENTITY_COOKIE_PREFIX}login-${validState}=${validToken}` },
    }));
    expect(safeCb?.status).toBe(302);
    expect(safeCb?.headers.get('location')).toBe('/workbench');

    // Callback: invalid query keys / tokens -> 401 HTML page
    const badCb1 = await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/callback?state=${validState}&code=${validCode}&extra=1`));
    expect(badCb1?.status).toBe(401);
    const badCb2 = await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/callback?state=short&code=short`));
    expect(badCb2?.status).toBe(401);

    // Callback: happy path using login cookie
    const okCb = await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/callback?state=${validState}&code=${validCode}`, {
      headers: { cookie: `${IDENTITY_COOKIE_PREFIX}login-${validState}=${validToken}` },
    }));
    expect(okCb?.status).toBe(302);
    expect(okCb?.headers.get('location')).toBe('/workbench');
    const setCookies = okCb?.headers.getSetCookie() ?? [];
    expect(setCookies.some((c) => c.startsWith(`${BROWSER_SESSION_COOKIE}=${validToken}`))).toBe(true);
    expect(setCookies.some((c) => c.startsWith(`${IDENTITY_COOKIE_PREFIX}login-${validState}=;`))).toBe(true);

    // Callback: first cookie fails INVALID_PASS, second (session cookie) succeeds
    const fallbackBrowser = new IdentityBrowserHttp({
      origin: 'https://site.example',
      authority: mockAuthority({
        completeBrowser: (input) => input.cookie === validToken2
          ? Promise.resolve({ ok: true, value: { returnTo: '/ok', sessionExpiresAt: Math.floor(Date.now() / 1000) + 60 } })
          : Promise.resolve({ ok: false, code: 'INVALID_PASS' }),
      }),
    });
    const fbCb = await fallbackBrowser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/callback?state=${validState}&code=${validCode}`, {
      headers: { cookie: `${IDENTITY_COOKIE_PREFIX}login-${validState}=${validToken}; ${BROWSER_SESSION_COOKIE}=${validToken2}` },
    }));
    expect(fbCb?.status).toBe(302);
    expect(fbCb?.headers.get('location')).toBe('/ok');

    // Callback: non-INVALID_PASS error propagates as 503 sign-in failed page
    const unavailBrowser = new IdentityBrowserHttp({
      origin: 'https://site.example',
      authority: mockAuthority({
        completeBrowser: () => Promise.resolve({ ok: false, code: 'IDENTITY_UNAVAILABLE' }),
      }),
    });
    const unavailCb = await unavailBrowser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/callback?state=${validState}&code=${validCode}`, {
      headers: { cookie: `${IDENTITY_COOKIE_PREFIX}login-${validState}=${validToken}` },
    }));
    expect(unavailCb?.status).toBe(503);

    // Callback: no valid cookies -> 401
    const noCookieCb = await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/callback?state=${validState}&code=${validCode}`));
    expect(noCookieCb?.status).toBe(401);

    // Signed-out page with and without return
    const so1 = await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/signed-out`));
    expect(so1?.status).toBe(200);
    const so2 = await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/signed-out?return=%2Feditor`));
    expect(await so2?.text()).toContain(encodeURIComponent('/editor'));

    // Logout: missing origin -> 403, valid origin -> revokes & redirects
    const badLogout = await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/logout`, { method: 'POST' }));
    expect(badLogout?.status).toBe(403);
    const okLogout = await browser.handle(new Request(`https://site.example${BROWSER_IDENTITY_PATH}/logout`, {
      method: 'POST',
      headers: {
        origin: 'https://site.example',
        referer: 'https://site.example/page',
        cookie: `${BROWSER_SESSION_COOKIE}=short; ${BROWSER_SESSION_COOKIE}=${validToken}`,
      },
    }));
    expect(okLogout?.status).toBe(302);
    expect(okLogout?.headers.get('location')).toBe(`${BROWSER_IDENTITY_PATH}/signed-out?return=%2Fpage`);
    expect(revokedCookies).toEqual([validToken]);

    // access(): skips non-opaque and INVALID_PASS, returns valid token, re-throws IDENTITY_UNAVAILABLE
    const accessBrowser = new IdentityBrowserHttp({
      origin: 'https://site.example',
      authority: mockAuthority({
        browserAccess: (_o, cookie) => cookie === validToken2
          ? Promise.resolve({ ok: true, value: 'tok-2' })
          : Promise.resolve({ ok: false, code: 'INVALID_PASS' }),
      }),
    });
    expect(await accessBrowser.access(new Request('https://site.example/'))).toBeNull();
    expect(await accessBrowser.access(new Request('https://site.example/', {
      headers: { cookie: `${BROWSER_SESSION_COOKIE}=short; ${BROWSER_SESSION_COOKIE}=${validToken}; ${BROWSER_SESSION_COOKIE}=${validToken2}` },
    }))).toBe('tok-2');

    const failAccessBrowser = new IdentityBrowserHttp({
      origin: 'https://site.example',
      authority: mockAuthority({
        browserAccess: () => Promise.resolve({ ok: false, code: 'IDENTITY_UNAVAILABLE' }),
      }),
    });
    await expect(failAccessBrowser.access(new Request('https://site.example/', {
      headers: { cookie: `${BROWSER_SESSION_COOKIE}=${validToken}` },
    }))).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });
});

describe('IdentityDeviceHttp and AuthServiceHttp dispatch', () => {
  it('handles /device form, submission, /device/complete, validation errors, and AuthServiceHttp routes', async () => {
    const s = await createTestStack();
    const runtime = s.runtimeOf();
    const ips: (string | undefined)[] = [];
    const deviceHttp = new IdentityDeviceHttp(s.issuer, runtime.devices, (req) => {
      const ip = req.headers.get('x-real-ip') ?? undefined;
      ips.push(ip);
      return ip;
    });

    // Non-device path & wrong origin & wrong method
    expect(await deviceHttp.handle(new Request(`${s.issuer}/other`))).toBeNull();
    expect((await deviceHttp.handle(new Request('https://other.test/device')))?.status).toBe(404);
    expect((await deviceHttp.handle(new Request(`${s.issuer}/device`, { method: 'PUT' })))?.status).toBe(405);
    expect((await deviceHttp.handle(new Request(`${s.issuer}/device/complete`, { method: 'POST' })))?.status).toBe(405);

    // GET /device form with valid, empty, and invalid user_code / extra param
    const emptyForm = await deviceHttp.handle(new Request(`${s.issuer}/device`));
    expect(emptyForm?.status).toBe(200);
    expect(await emptyForm?.text()).toContain('Connect Mosetta CLI');
    const prefilledForm = await deviceHttp.handle(new Request(`${s.issuer}/device?user_code=ABCD-EFGH`));
    expect(prefilledForm?.status).toBe(200);
    expect(await prefilledForm?.text()).toContain('ABCD-EFGH');
    expect((await deviceHttp.handle(new Request(`${s.issuer}/device?user_code=bad!`)))?.status).toBe(400);
    expect((await deviceHttp.handle(new Request(`${s.issuer}/device?user_code=ABCD-EFGH&extra=1`)))?.status).toBe(400);

    // POST /device errors: wrong origin, extra form field
    expect((await deviceHttp.handle(new Request(`${s.issuer}/device`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'user_code=ABCD-EFGH',
    })))?.status).toBe(403);
    expect((await deviceHttp.handle(new Request(`${s.issuer}/device`, {
      method: 'POST',
      headers: { origin: s.issuer, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'user_code=ABCD-EFGH&extra=1',
    })))?.status).toBe(400);

    // Real device start -> POST /device -> /device/complete (decline & approve)
    const cliClient = await runtime.clients.register({
      name: 'CLI',
      redirectUris: [`${s.issuer}/device/complete`],
      grantTypes: ['authorization_code', 'urn:ietf:params:oauth:grant-type:device_code', 'refresh_token'],
    });
    const devVerifier = IdentitySecrets.random();
    const started = await runtime.devices.start({
      clientId: cliClient.id,
      challenge: await IdentityAuthorizationCodes.challenge(devVerifier),
    });
    const verifyRes = await deviceHttp.handle(new Request(`${s.issuer}/device`, {
      method: 'POST',
      headers: {
        origin: s.issuer,
        'x-real-ip': '203.0.113.5',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: `user_code=${encodeURIComponent(started.user_code)}`,
    }));
    expect(verifyRes?.status).toBe(302);
    expect(ips).toEqual(['203.0.113.5']);

    // /device/complete query validation errors
    expect((await deviceHttp.handle(new Request(`${s.issuer}/device/complete?state=abc`)))?.status).toBe(400);
    expect((await deviceHttp.handle(new Request(`${s.issuer}/device/complete?state=abc&code=1&error=access_denied`)))?.status).toBe(400);
    expect((await deviceHttp.handle(new Request(`${s.issuer}/device/complete?state=abc&error=other`)))?.status).toBe(400);

    // Deny device request and hit /device/complete
    const session = await runtime.manager.open({ personId: s.owner.id, kind: 'session', label: 'Test' });
    const reqNonce = new URL(verifyRes!.headers.get('location')!).searchParams.get('request')!;
    await runtime.authorization.view(reqNonce, session.accessToken);
    const deniedRedirect = await runtime.authorization.deny(reqNonce, session.accessToken);
    const completeDenied = await deviceHttp.handle(new Request(deniedRedirect));
    expect(completeDenied?.status).toBe(200);
    expect(await completeDenied?.text()).toContain('Device connection declined');

    // AuthServiceHttp: favicon GET/HEAD, /device dispatch, /v1/invitations, 404, top-level catch
    const favGet = await s.server.handle(new Request(`${s.issuer}/favicon.svg`));
    expect(favGet.status).toBe(200);
    expect(await favGet.text()).toContain('<svg');
    const favHead = await s.server.handle(new Request(`${s.issuer}/favicon.ico`, { method: 'HEAD' }));
    expect(favHead.status).toBe(200);
    expect(await favHead.text()).toBe('');

    const devViaServer = await s.server.handle(new Request(`${s.issuer}/device`));
    expect(devViaServer.status).toBe(200);

    const invViaServer = await s.server.handle(new Request(`${s.issuer}/v1/invitations`, { method: 'POST' }));
    expect(invViaServer.status).toBe(401);

    const notFound = await s.server.handle(new Request(`${s.issuer}/does-not-exist`));
    expect(notFound.status).toBe(404);

    const brokenServer = new AuthServiceHttp({
      origin: s.issuer,
      internalSecret: s.internalSecret,
      runtime: () => {
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      },
      sessions: () => s.sessions,
      invitations: (token) => createInvitationRuntime(s.config, token, 60_000),
      signInConfig: () => {
        throw new IdentityError('INVALID_CONFIG');
      },
    });
    expect((await brokenServer.handle(new Request(`${s.issuer}/unknown`))).status).toBe(503);
  });
});

describe('IdentityHostAccess and IdentityApiAccess', () => {
  it('exercises IdentityHostAccess anonymous, browser first-party, edit-page navigation, recovery, forward, and invitationCommand', async () => {
    const s = await createTestStack();
    const runtime = s.runtimeOf();
    const session = await runtime.manager.open({ personId: s.owner.id, kind: 'session', label: 'Test' });

    const env = {
      IDENTITY_ISSUER: s.issuer,
      IDENTITY_AUDIENCE: s.audience,
      IDENTITY_INTERNAL_SECRET: s.internalSecret,
      IDENTITY_AUTHORITY: s.authFetcher,
      AUTHORIZATION_TTL_MS: '0',
    };

    // Anonymous request
    const anonHost = new IdentityHostAccess(new Request('https://shop.mosetta.app/page'), s.project.id, env);
    expect(await anonHost.handleBrowser()).toBeNull();
    expect(await anonHost.caller()).toBeNull();
    expect(await anonHost.callbackCaller()).toBeNull();
    expect(await anonHost.browserSession()).toBeNull();
    expect(await anonHost.interactive()).toBeNull();
    expect(await anonHost.bindInvocation(() => ({ ok: true }))).toBeNull();
    await expect(anonHost.delegate({ via: 'service:assistant', projects: [{ projectId: s.project.id }] }))
      .rejects.toMatchObject({ code: 'INVALID_PASS' });

    const strippedHeaders: Headers[] = [];
    await anonHost.forward(
      new Request('https://worker.internal/op', { headers: { authorization: 'Bearer leak', cookie: 'a=b', 'x-keep': '1' } }),
      (req) => {
        strippedHeaders.push(req.headers);
        return Promise.resolve(new Response('ok'));
      },
    );
    expect(strippedHeaders[0]?.has('authorization')).toBe(false);
    expect(strippedHeaders[0]?.has('cookie')).toBe(false);
    expect(strippedHeaders[0]?.get('x-keep')).toBe('1');

    // handleBrowser() on /__mosetta__/identity/signed-out
    const bffHost = new IdentityHostAccess(
      new Request(`https://shop.mosetta.app${BROWSER_IDENTITY_PATH}/signed-out`),
      s.project.id,
      env,
    );
    expect((await bffHost.handleBrowser())?.status).toBe(200);

    // Explicit Bearer request: caller, bounded, inward, invitationCommand
    const bearerReq = new Request('https://shop.mosetta.app/workbench', {
      headers: { authorization: `Bearer ${session.accessToken}` },
    });
    const bearerHost = new IdentityHostAccess(bearerReq, s.project.id, env);
    const caller = await bearerHost.caller();
    expect(caller?.person.id).toBe(s.owner.id);
    expect(await bearerHost.browserSession()).toBeNull();
    expect((await bearerHost.interactive())?.person.id).toBe(s.owner.id);

    const bounded = await bearerHost.bounded({ projectId: s.project.id, people: new Map(), scopeIds: [] });
    expect(bounded.people.has(s.owner.id)).toBe(true);
    await expect(bearerHost.bounded({ projectId: 'other-project', people: new Map(), scopeIds: [] }))
      .rejects.toMatchObject({ code: 'INVALID_CONFIG' });

    const inwardReq = await bearerHost.inward(new Request('https://shop.mosetta.app/action'));
    expect(inwardReq).toBeInstanceOf(Request);

    // invitationCommand validation: 405, 403 on wrong origin POST, 503 when authority missing
    expect((await bearerHost.invitationCommand(new Request('https://shop.mosetta.app/inv', { method: 'DELETE' }))).status).toBe(405);
    await expect(bearerHost.invitationCommand(new Request('https://shop.mosetta.app/inv', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    }))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const noAuthHost = new IdentityHostAccess(bearerReq, s.project.id, { IDENTITY_ISSUER: s.issuer, IDENTITY_AUDIENCE: s.audience });
    await expect(noAuthHost.invitationCommand(new Request('https://shop.mosetta.app/inv'))).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });

    // Cross-site edit-page navigation with browser cookie
    const cookieVal = IdentitySecrets.random();
    const navReq = new Request('https://shop.mosetta.app/edit/home', {
      method: 'GET',
      headers: {
        cookie: `${BROWSER_SESSION_COOKIE}=${cookieVal}`,
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
    });
    const navHost = new IdentityHostAccess(navReq, s.project.id, env, { editPages: ['/edit'] });
    // Cookie is unknown -> browserRecover catches INVALID_PASS and returns null
    expect(await navHost.caller()).toBeNull();
    // Cross-site edit navigation cannot use callbackCaller, bindInvocation (without opt-in), or delegate
    expect(await navHost.callbackCaller()).toBeNull();
    expect(await navHost.bindInvocation(() => ({ ok: true }))).toBeNull();
    await expect(navHost.delegate({ via: 'service:assistant', projects: [{ projectId: s.project.id }] }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });

    // First-party browser cookie recovery + failure helper
    const fpReq = new Request('https://shop.mosetta.app/api', {
      headers: {
        origin: 'https://shop.mosetta.app',
        cookie: `${BROWSER_SESSION_COOKIE}=${cookieVal}`,
      },
    });
    const fpHost = new IdentityHostAccess(fpReq, s.project.id, env);
    expect(await fpHost.browserSession()).toBeNull();
    expect(IdentityHostAccess.failure(new IdentityError('FORBIDDEN')).status).toBe(403);
  });

  it('exercises IdentityApiAccess person, caller, bindInvocation, sites, hasSiteAccess, and forward', async () => {
    const s = await createTestStack();
    const runtime = s.runtimeOf();
    const session = await runtime.manager.open({ personId: s.owner.id, kind: 'session', label: 'Test' });

    // Add an inactive project to verify filtering in sites() and hasSiteAccess()
    const inactive = await s.registry.create({ subdomain: 'draft-site', owner: s.owner });
    if (!inactive.ok) throw new Error('expected draft project');

    const env = {
      IDENTITY_ISSUER: s.issuer,
      IDENTITY_AUDIENCE: s.audience,
      IDENTITY_INTERNAL_SECRET: s.internalSecret,
      IDENTITY_AUTHORITY: s.authFetcher,
      AUTHORIZATION_TTL_MS: '0',
    };

    const anonApi = new IdentityApiAccess(new Request('https://api.mosetta.org/v1/sites'), env);
    await expect(anonApi.person()).rejects.toMatchObject({ code: 'INVALID_PASS' });
    await expect(anonApi.caller(s.project.id)).rejects.toMatchObject({ code: 'INVALID_PASS' });

    const api = new IdentityApiAccess(
      new Request('https://api.mosetta.org/v1/sites', { headers: { authorization: `Bearer ${session.accessToken}` } }),
      env,
      { projectsDomain: 'mosetta.app' },
    );

    const person = await api.person();
    expect(person.id).toBe(s.owner.id);
    const caller = await api.caller(s.project.id);
    expect(caller.current.projectId).toBe(s.project.id);

    const bound = await api.bindInvocation((ctx) => ({ pid: ctx.person.id }));
    expect(bound).toEqual({ pid: s.owner.id });

    // sites() and hasSiteAccess()
    await expect(api.sites(s.registry, { id: 'wrong-user' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const listed = await api.sites(s.registry, { id: s.owner.id });
    expect(listed.map((m) => m.project.id)).toEqual([s.project.id]);
    expect(listed[0]?.grants).toEqual([]);

    await expect(api.hasSiteAccess(s.registry, { id: 'wrong-user' }, 'shop')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await api.hasSiteAccess(s.registry, { id: s.owner.id }, 'shop')).toBe(true);
    expect(await api.hasSiteAccess(s.registry, { id: s.owner.id }, 'draft-site')).toBe(false);
    expect(await api.hasSiteAccess(s.registry, { id: s.owner.id }, 'nonexistent')).toBe(false);

    // forward(): rejects untrusted host, http, credentials; allows *.projectsDomain and strips routing headers
    expect(() => api.forward(new Request('https://evil.example/x'), () => Promise.resolve(new Response())))
      .toThrow(IdentityError);
    expect(() => api.forward(new Request('http://shop.mosetta.app/x'), () => Promise.resolve(new Response())))
      .toThrow(IdentityError);

    let forwardedHeaders: Headers | null = null;
    const fwdRes = await api.forward(
      new Request('https://shop.mosetta.app/internal', {
        headers: { [IDENTITY_HEADER]: 'spoof', [SITE_HEADER]: 'spoof', 'x-ok': 'yes' },
      }),
      (req) => {
        forwardedHeaders = req.headers;
        return Promise.resolve(new Response('forwarded', { status: 200 }));
      },
    );
    expect(fwdRes.status).toBe(200);
    expect(forwardedHeaders!.has(IDENTITY_HEADER)).toBe(false);
    expect(forwardedHeaders!.has(SITE_HEADER)).toBe(false);
    expect(forwardedHeaders!.get('x-ok')).toBe('yes');
  });
});

describe('runtime.ts and AuthInternalHttp validation and error paths', () => {
  it('validates normalizeIdentityOrigin, createSignInConfig options, WorkOS upstream revoker, and binding error wrapping', async () => {
    expect(normalizeIdentityOrigin('https://auth.example.test')).toBe('https://auth.example.test');
    expect(normalizeIdentityOrigin('http://localhost:8787')).toBe('http://localhost:8787');
    expect(() => normalizeIdentityOrigin(123)).toThrow(IdentityError);
    expect(() => normalizeIdentityOrigin('http://remote.example')).toThrow(IdentityError);
    expect(() => normalizeIdentityOrigin('https://auth.example.test/path')).toThrow(IdentityError);
    expect(() => normalizeIdentityOrigin('https://user:pass@auth.example.test')).toThrow(IdentityError);

    const s = await createTestStack({ bindingFails: true });
    const runtime = s.runtimeOf();
    const session = await runtime.manager.open({ personId: s.owner.id, kind: 'session', label: 'Test' });

    // Binding failures are mapped to IDENTITY_UNAVAILABLE
    await expect(runtime.service.current(session.accessToken, s.project.id, { fresh: true }))
      .rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });

    // createSignInConfig validation branches
    expect(() => createSignInConfig(s.config, runtime, {
      issuer: '',
      clientId: 'c',
      clientSecret: 's',
      sessions: s.sessions,
    })).toThrow(IdentityError);
    expect(() => createSignInConfig(s.config, runtime, {
      issuer: 'https://idp.example',
      clientId: 'c',
      clientSecret: 's',
      clientAuthentication: 'invalid_auth' as 'client_secret_post',
      sessions: s.sessions,
    })).toThrow(IdentityError);
    expect(() => createSignInConfig(s.config, runtime, {
      issuer: 'https://idp.example',
      clientId: 'c',
      clientSecret: 's',
      identityAdapter: 'unknown' as 'none',
      sessions: s.sessions,
    })).toThrow(IdentityError);
    expect(() => createSignInConfig(s.config, runtime, {
      issuer: 'https://idp.example',
      clientId: 'c',
      clientSecret: 's',
      verifiedIdentities: {} as WorkosUserIdentities,
      sessions: s.sessions,
    })).toThrow(IdentityError);

    // WorkOS adapter + longSessionSubjects + revokeUpstream execution against DB identities
    const revokedUrls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      revokedUrls.push(url);
      if (url.includes('/sessions?limit=50')) {
        return Promise.resolve(Response.json({ data: [{ id: 'sess_1', status: 'active', ended_at: null }] }));
      }
      return Promise.resolve(Response.json({}));
    });
    const signInCfg = createSignInConfig(s.config, runtime, {
      issuer: 'https://oidc.example',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      identityAdapter: 'workos',
      workosApiKey: 'sk_test_key',
      fetchImpl: fetchMock,
      longSessionSubjects: 'sub-alice, , sub-bob',
      sessions: s.sessions,
    });
    const workosUser = await s.registry.signIn({ issuer: 'https://oidc.example', subject: 'user_01ALICE', login: 'alice-workos' });
    expect(signInCfg.longSessionSubjects?.has('sub-alice')).toBe(true);
    expect(signInCfg.revokeUpstream).toBeTypeOf('function');
    await signInCfg.revokeUpstream!(workosUser.id);
    expect(revokedUrls.some((u) => u.includes('/sessions/revoke'))).toBe(true);
  });

  it('exercises AuthInternalHttp method, body, token, delegate, redeem-browser, and revokeUpstream paths', async () => {
    const s = await createTestStack();
    const runtime = s.runtimeOf();
    const sqlSessions = new SqlBrowserSessionStore(s.db, () => runtime, () => s.issuer);
    const revokedPeople: string[] = [];
    const internal = new AuthInternalHttp({
      origin: s.issuer,
      runtime: () => runtime,
      sessions: () => sqlSessions,
      invitations: (token) => createInvitationRuntime(s.config, token, 60_000),
      revokeUpstream: (personId) => {
        revokedPeople.push(personId);
        return Promise.resolve();
      },
    }, s.internalSecret);

    const headers = { [INTERNAL_SECRET_HEADER]: s.internalSecret, 'content-type': 'application/json' };

    // Non-internal / unknown subroute -> null
    expect(await internal.handle(new Request(`${s.issuer}/public`))).toBeNull();
    expect(await internal.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/nope`))).toBeNull();

    // Non-POST -> 405
    expect((await internal.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/profile`, { method: 'GET', headers })))?.status).toBe(405);

    // Non-object JSON body -> 400
    expect((await internal.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/profile`, {
      method: 'POST',
      headers,
      body: JSON.stringify([1, 2, 3]),
    })))?.status).toBe(400);

    // Missing/bad params on /current, /profile, /browser/access, /invitations
    expect((await internal.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/current`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ token: 't', projectId: 123, fresh: 'no' }),
    })))?.status).toBe(400);
    expect((await internal.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/profile`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })))?.status).toBe(401);
    expect((await internal.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/browser/access`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ origin: 1, cookie: 2 }),
    })))?.status).toBe(400);
    expect((await internal.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/invitations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ token: 't', projectId: 99 }),
    })))?.status).toBe(400);

    // /delegate happy path
    const session = await runtime.manager.open({ personId: s.owner.id, kind: 'session', label: 'Test' });
    const delegateRes = await internal.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/delegate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        token: session.accessToken,
        request: { via: 'service:assistant', projects: [{ projectId: s.project.id }] },
      }),
    }));
    expect(delegateRes?.status).toBe(200);
    const delegated = await delegateRes!.json() as IIdentityDelegatedAccess;
    expect(delegated.accessToken).toBeTruthy();

    // /browser/revoke triggers revokeUpstream directly from slot owner on active, expired-access, and uncertain slots without refresh
    const refreshSpy = vi.spyOn(runtime.service, 'refresh');
    const cookie = IdentitySecrets.random();
    const held = await BrowserSessionLocator.open(sqlSessions, 'https://shop.mosetta.app', cookie);
    await held.install(session);
    const revokeRes = await internal.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/browser/revoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ origin: 'https://shop.mosetta.app', cookie }),
    }));
    expect(revokeRes?.status).toBe(200);
    expect(revokedPeople).toEqual([s.owner.id]);

    const expiredSession = await runtime.manager.open({ personId: s.owner.id, kind: 'session', label: 'Idle' });
    const idleCookie = IdentitySecrets.random();
    const idleHeld = await BrowserSessionLocator.open(sqlSessions, 'https://shop.mosetta.app', idleCookie);
    await idleHeld.install(expiredSession);
    const idleSlotId = await IdentitySecrets.hash(JSON.stringify(['https://shop.mosetta.app', idleCookie]));
    s.raw.prepare('UPDATE browser_session SET access_expires = 0 WHERE slot_id = ?').run(idleSlotId);
    const idleRevoke = await internal.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/browser/revoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ origin: 'https://shop.mosetta.app', cookie: idleCookie }),
    }));
    expect(idleRevoke?.status).toBe(200);
    expect(await idleRevoke?.json()).toEqual({ revoked: true });

    const uncertainSession = await runtime.manager.open({ personId: s.owner.id, kind: 'session', label: 'Uncertain' });
    const uncertainCookie = IdentitySecrets.random();
    const uncertainHeld = await BrowserSessionLocator.open(sqlSessions, 'https://shop.mosetta.app', uncertainCookie);
    await uncertainHeld.install(uncertainSession);
    const uncertainSlotId = await IdentitySecrets.hash(JSON.stringify(['https://shop.mosetta.app', uncertainCookie]));
    s.raw.prepare('UPDATE browser_session SET status = \'uncertain\', claim_token = NULL, claim_expires_at = NULL WHERE slot_id = ?')
      .run(uncertainSlotId);
    const uncertainRevoke = await internal.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/browser/revoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ origin: 'https://shop.mosetta.app', cookie: uncertainCookie }),
    }));
    expect(uncertainRevoke?.status).toBe(200);
    expect(await uncertainRevoke?.json()).toEqual({ revoked: true });
    expect(revokedPeople).toEqual([s.owner.id, s.owner.id, s.owner.id]);
    expect(refreshSpy).not.toHaveBeenCalled();

    // /redeem-browser with invalid code returns 401 JSON
    const verifier = IdentitySecrets.random();
    const redeemRes = await internal.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/redeem-browser`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        input: {
          code: IdentitySecrets.random(),
          origin: 'https://shop.mosetta.app',
          verifier,
          challenge: await IdentityAuthorizationCodes.challenge(verifier),
        },
      }),
    }));
    expect(redeemRes?.status).toBe(401);
  });
});
