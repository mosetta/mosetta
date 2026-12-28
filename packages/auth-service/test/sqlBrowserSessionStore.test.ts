import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AccessKeyRepository,
  AccessPassPolicy,
  CurrentProjectAccessCache,
  IdentityAuthorizationCodes,
  IdentityError,
  IdentityOAuthClients,
  IdentitySecrets,
} from '../../identity/src/identity';
import {
  BrowserSessionLocator,
  IdentityAccountHttp,
  IdentityReplies,
  SqlBrowserSessionStore,
  createIdentityRuntime,
} from '../src/auth-service';
import type { IIdentityRuntime } from '../src/auth-service';
import { IdentitySignIn } from '../src/http/signIn';
import type { IIdentitySignInConfig } from '../src/http/signIn';
import { BROWSER_SESSION_COOKIE } from '@mosetta/server-action/core';
import { SqlIdentityAccount, SqlIdentityOAuthClients, SqlRegistry } from '@mosetta/tenancy';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';

describe('SqlBrowserSessionStore stateless SQL CAS controller', () => {
  const databases: ReturnType<typeof migrated>[] = [];

  afterEach(() => {
    for (const db of databases.splice(0)) db.close();
    vi.restoreAllMocks();
  });

  async function setup(options: {
    nowMs?: () => number;
    leaseMs?: number;
    waitTimeoutMs?: number;
    pollIntervalMs?: number;
    wrapRuntime?: (runtime: IIdentityRuntime) => void;
  } = {}) {
    const raw = migrated();
    databases.push(raw);
    const db = d1Like(raw);
    const generated = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const privateKey = {
      ...await crypto.subtle.exportKey('jwk', generated.privateKey),
      kid: 'sql-browser-cas',
    };
    const issuer = 'https://auth.cas.test';
    const siteOrigin = 'https://site.cas.test';
    const runtime = createIdentityRuntime({
      db,
      binding: {
        snapshot: () => Promise.resolve({
          projectId: 'proj-1',
          accessRevision: 1,
          scopeIds: ['common'],
          may: [{ projectId: 'proj-1', permission: 'content.read', scopeId: 'common' }],
          operations: [{ name: 'content.read', target: 'resource' }],
          checkedAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
        }),
        consentTemplates: () => Promise.resolve([{
          id: 'writer',
          name: 'Writer',
          projectId: 'proj-1',
          projectName: 'Project',
          may: [{ projectId: 'proj-1', permission: 'content.read', scopeId: 'common' }],
        }]),
        browserOrigin: (origin) => Promise.resolve(origin === siteOrigin || origin === issuer),
      },
      keys: new AccessKeyRepository({ keys: [privateKey] }, 'sql-browser-cas'),
      policy: new AccessPassPolicy({ issuer, audience: 'mosetta:cas' }),
      cache: new CurrentProjectAccessCache(null, Date.now, 0),
      ttlMs: 0,
    });
    const person = await runtime.people.signIn({ issuer: 'https://idp.test', subject: 'alice-cas', login: 'alice' });
    const rootTokens = await runtime.manager.open({ personId: person.id, kind: 'session', label: 'Root Browser' });
    if (options.wrapRuntime) options.wrapRuntime(runtime);
    const store = new SqlBrowserSessionStore(
      db,
      () => runtime,
      () => issuer,
      {
        nowMs: options.nowMs,
        leaseMs: options.leaseMs,
        waitTimeoutMs: options.waitTimeoutMs,
        pollIntervalMs: options.pollIntervalMs,
      },
    );

    async function approveLogin(cookie: string, returnTo = '/workbench') {
      const slot = await BrowserSessionLocator.open(store, siteOrigin, cookie);
      const prepared = IdentityReplies.value(await slot.prepare({ origin: siteOrigin, returnTo }));
      const row = raw.prepare('SELECT verifier FROM browser_login WHERE slot_id = ?')
        .get(await IdentitySecrets.hash(JSON.stringify([siteOrigin, cookie]))) as { verifier: string };
      const issued = await runtime.codes.issue({
        mode: 'browser',
        clientId: 'browser:' + siteOrigin,
        redirectUri: siteOrigin + '/__mosetta__/identity/callback',
        personId: person.id,
        sessionId: rootTokens.sessionId,
        label: 'Site Browser',
        challenge: await IdentityAuthorizationCodes.challenge(row.verifier),
        ceiling: null,
      });
      return { slot, state: prepared.state, code: issued.code };
    }

    return { raw, db, runtime, store, issuer, siteOrigin, person, rootTokens, approveLogin };
  }

  it('runs the full lifecycle (prepare -> complete -> access -> refresh -> revoke) across isolated slots in one SQL table', async () => {
    const f = await setup();
    const cookieA = 'a'.repeat(43);
    const cookieB = 'b'.repeat(43);

    const { slot: slotA, state, code } = await f.approveLogin(cookieA, '/editor?tab=1');
    const slotB = await BrowserSessionLocator.open(f.store, f.siteOrigin, cookieB);
    const otherTokens = await f.runtime.manager.open({ personId: f.person.id, kind: 'session', label: 'Other Tab' });
    IdentityReplies.value(await slotB.install(otherTokens));

    // Complete login on slot A and verify both slots remain completely isolated.
    const completed = IdentityReplies.value(await slotA.complete(state, code));
    expect(completed.returnTo).toBe('/editor?tab=1');
    expect(completed.sessionExpiresAt).toBe(f.rootTokens.sessionExpiresAt);

    const initialAccessA = IdentityReplies.value(await slotA.access());
    const initialAccessB = IdentityReplies.value(await slotB.access());
    expect(initialAccessA).not.toBe(initialAccessB);

    // Expire slot A's access token in SQL and verify refresh updates only slot A and bumps revision.
    const slotIdA = await IdentitySecrets.hash(JSON.stringify([f.siteOrigin, cookieA]));
    f.raw.prepare('UPDATE browser_session SET access_expires = 0 WHERE slot_id = ?').run(slotIdA);
    const refreshedA = IdentityReplies.value(await slotA.access());
    expect(refreshedA).not.toBe(initialAccessA);
    expect(IdentityReplies.value(await slotB.access())).toBe(initialAccessB);
    const rowA = f.raw.prepare('SELECT status, revision, claim_token, claim_expires_at FROM browser_session WHERE slot_id = ?').get(slotIdA);
    expect(rowA).toEqual({ status: 'ready', revision: 2, claim_token: null, claim_expires_at: null });

    // Revoke slot A: removes slot A's rows without affecting slot B.
    expect(IdentityReplies.value(await slotA.revoke())).toBe(true);
    expect(await slotA.access()).toEqual({ ok: false, code: 'INVALID_PASS' });
    expect(IdentityReplies.value(await slotB.access())).toBe(initialAccessB);
  });

  it('serializes concurrent double callbacks via SQL CAS without double-exchanging the code', async () => {
    let exchangeCalls = 0;
    let releaseExchange!: () => void;
    const exchangeGate = new Promise<void>((resolve) => {
      releaseExchange = resolve;
    });
    const f = await setup({
      pollIntervalMs: 5,
      waitTimeoutMs: 2_000,
      wrapRuntime: (runtime) => {
        const origBrowser = runtime.exchange.browser.bind(runtime.exchange);
        vi.spyOn(runtime.exchange, 'browser').mockImplementation(async (input) => {
          exchangeCalls += 1;
          await exchangeGate;
          return origBrowser(input);
        });
      },
    });

    const cookie = 'c'.repeat(43);
    const { slot, state, code } = await f.approveLogin(cookie, '/dashboard');
    const wrongCode = 'z'.repeat(43);

    // Launch two concurrent callbacks with the same code and one with a mismatched code.
    const first = slot.complete(state, code);
    const second = slot.complete(state, code);
    const third = slot.complete(state, wrongCode);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(exchangeCalls).toBe(1);

    releaseExchange();
    const [res1, res2, res3] = await Promise.all([first, second, third]);
    expect(exchangeCalls).toBe(1);
    expect(res1).toEqual({ ok: true, value: { returnTo: '/dashboard', sessionExpiresAt: f.rootTokens.sessionExpiresAt } });
    expect(res2).toEqual(res1);
    expect(res3).toEqual({ ok: false, code: 'INVALID_PASS' });
  });

  it('coalesces concurrent refresh attempts via SQL CAS so only one caller rotates the refresh token', async () => {
    let refreshCalls = 0;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const f = await setup({
      pollIntervalMs: 5,
      waitTimeoutMs: 2_000,
      wrapRuntime: (runtime) => {
        const origRefresh = runtime.service.refresh.bind(runtime.service);
        vi.spyOn(runtime.service, 'refresh').mockImplementation(async (token) => {
          refreshCalls += 1;
          await refreshGate;
          return origRefresh(token);
        });
      },
    });

    const cookie = 'r'.repeat(43);
    const slot = await BrowserSessionLocator.open(f.store, f.siteOrigin, cookie);
    IdentityReplies.value(await slot.install(f.rootTokens));
    const slotId = await IdentitySecrets.hash(JSON.stringify([f.siteOrigin, cookie]));
    f.raw.prepare('UPDATE browser_session SET access_expires = 0 WHERE slot_id = ?').run(slotId);

    const pending = Array.from({ length: 6 }, () => slot.access());
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(refreshCalls).toBe(1);

    releaseRefresh();
    const replies = await Promise.all(pending);
    expect(refreshCalls).toBe(1);
    expect(replies.every((reply) => reply.ok)).toBe(true);
    const tokens = replies.map((reply) => IdentityReplies.value(reply));
    expect(new Set(tokens).size).toBe(1);
    expect(tokens[0]).not.toBe(f.rootTokens.accessToken);
  });

  it('fails closed and never double-spends a refresh token after a lost refresh error', async () => {
    let refreshCalls = 0;
    const f = await setup({
      pollIntervalMs: 5,
      waitTimeoutMs: 1_000,
      wrapRuntime: (runtime) => {
        vi.spyOn(runtime.service, 'refresh').mockImplementation(async () => {
          refreshCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 15));
          throw new Error('simulated lost response after authority rotation');
        });
      },
    });

    const cookie = 'u'.repeat(43);
    const slot = await BrowserSessionLocator.open(f.store, f.issuer, cookie);
    IdentityReplies.value(await slot.install(f.rootTokens));
    const slotId = await IdentitySecrets.hash(JSON.stringify([f.issuer, cookie]));
    f.raw.prepare('UPDATE browser_session SET access_expires = 0 WHERE slot_id = ?').run(slotId);

    const [first, second] = await Promise.all([slot.access(), slot.access()]);
    expect(first).toEqual({ ok: false, code: 'IDENTITY_UNAVAILABLE' });
    expect(second).toEqual({ ok: false, code: 'IDENTITY_UNAVAILABLE' });
    expect(refreshCalls).toBe(1);

    // Subsequent call immediately fails closed with 503 without retrying refresh.
    expect(await slot.access()).toEqual({ ok: false, code: 'IDENTITY_UNAVAILABLE' });
    expect(refreshCalls).toBe(1);
    const row = f.raw.prepare('SELECT status, claim_token, claim_expires_at FROM browser_session WHERE slot_id = ?').get(slotId);
    expect(row).toEqual({ status: 'uncertain', claim_token: null, claim_expires_at: null });
    const neighbor = await f.runtime.manager.open({ personId: f.person.id, kind: 'session', label: 'Another browser' });
    const revokeUpstream = vi.fn(() => Promise.resolve());
    const signIn = new IdentitySignIn({ origin: f.issuer, home: f.issuer, sessions: f.store, runtime: f.runtime,
      provider: {} as IIdentitySignInConfig['provider'], people: f.runtime.people, revokeUpstream });
    const result = await signIn.handle(new Request(f.issuer + '/logout', { method: 'POST',
      headers: { origin: f.issuer, cookie: BROWSER_SESSION_COOKIE + '=' + cookie } }));
    expect(result?.status).toBe(302);
    expect(result?.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(refreshCalls).toBe(1);
    expect(revokeUpstream).toHaveBeenCalledTimes(1);
    expect(revokeUpstream).toHaveBeenCalledWith(f.person.id);
    await expect(f.runtime.identity.read(await f.runtime.verifier.verify(f.rootTokens.accessToken))).rejects.toMatchObject({ code: 'INVALID_PASS' });
    await expect(f.runtime.identity.read(await f.runtime.verifier.verify(neighbor.accessToken))).resolves.toBeTruthy();
  });

  it('revokes idle sessions without CAS refresh, revokes all duplicate cookies on /logout, and cleans up slot + upstream on self /account/revoke', async () => {
    const f = await setup({});
    const refreshSpy = vi.spyOn(f.runtime.service, 'refresh');
    const revokeUpstream = vi.fn(() => Promise.resolve());
    const signIn = new IdentitySignIn({
      origin: f.issuer,
      home: f.issuer + '/',
      sessions: f.store,
      runtime: f.runtime,
      provider: {} as IIdentitySignInConfig['provider'],
      people: f.runtime.people,
      revokeUpstream,
    });

    // Install two cookies: one idle (expired access token) and one active; POST /logout revokes both without refreshing.
    const cookie1 = 'd'.repeat(43);
    const cookie2 = 'e'.repeat(43);
    const secondTokens = await f.runtime.manager.open({ personId: f.person.id, kind: 'session', label: 'Duplicate cookie' });
    const slot1 = await BrowserSessionLocator.open(f.store, f.issuer, cookie1);
    const slot2 = await BrowserSessionLocator.open(f.store, f.issuer, cookie2);
    IdentityReplies.value(await slot1.install(f.rootTokens));
    IdentityReplies.value(await slot2.install(secondTokens));
    const slotId1 = await IdentitySecrets.hash(JSON.stringify([f.issuer, cookie1]));
    const slotId2 = await IdentitySecrets.hash(JSON.stringify([f.issuer, cookie2]));
    f.raw.prepare('UPDATE browser_session SET access_expires = 0 WHERE slot_id = ?').run(slotId1);

    const logoutRes = await signIn.handle(new Request(f.issuer + '/logout', {
      method: 'POST',
      headers: {
        origin: f.issuer,
        cookie: `${BROWSER_SESSION_COOKIE}=${cookie1}; ${BROWSER_SESSION_COOKIE}=${cookie2}`,
      },
    }));
    expect(logoutRes?.status).toBe(302);
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(revokeUpstream).toHaveBeenCalledTimes(1);
    expect(revokeUpstream).toHaveBeenCalledWith(f.person.id);
    expect(f.raw.prepare('SELECT * FROM browser_session WHERE slot_id = ?').get(slotId1)).toBeUndefined();
    expect(f.raw.prepare('SELECT * FROM browser_session WHERE slot_id = ?').get(slotId2)).toBeUndefined();
    await expect(f.runtime.identity.read(await f.runtime.verifier.verify(f.rootTokens.accessToken))).rejects.toMatchObject({ code: 'INVALID_PASS' });
    await expect(f.runtime.identity.read(await f.runtime.verifier.verify(secondTokens.accessToken))).rejects.toMatchObject({ code: 'INVALID_PASS' });

    // POST /account/revoke for the current session deletes browser_session and calls revokeUpstream.
    revokeUpstream.mockClear();
    const selfTokens = await f.runtime.manager.open({ personId: f.person.id, kind: 'session', label: 'Account Browser' });
    const selfCookie = 's'.repeat(43);
    const selfSlot = await BrowserSessionLocator.open(f.store, f.issuer, selfCookie);
    IdentityReplies.value(await selfSlot.install(selfTokens));
    const selfSlotId = await IdentitySecrets.hash(JSON.stringify([f.issuer, selfCookie]));

    const accountHttp = new IdentityAccountHttp(
      f.issuer,
      f.issuer + '/',
      signIn,
      f.runtime.account,
      f.runtime.accountRecords,
      f.runtime.authorization,
    );
    const selfRevoke = await accountHttp.handle(new Request(f.issuer + '/account/revoke', {
      method: 'POST',
      headers: {
        origin: f.issuer,
        cookie: `${BROWSER_SESSION_COOKIE}=${selfCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ id: selfTokens.sessionId, view: 'session' }),
    }));
    expect(selfRevoke?.status).toBe(303);
    expect(selfRevoke?.headers.get('location')).toBe(f.issuer + '/signed-out');
    expect(selfRevoke?.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(f.raw.prepare('SELECT * FROM browser_session WHERE slot_id = ?').get(selfSlotId)).toBeUndefined();
    expect(revokeUpstream).toHaveBeenCalledTimes(1);
    expect(revokeUpstream).toHaveBeenCalledWith(f.person.id);
  });

  it('fetches project names only for grants on the current account page', async () => {
    const f = await setup({});
    const registry = new SqlRegistry(f.db);
    const create = (subdomain: string) => registry.create({ subdomain, owner: { id: f.person.id }, newcomerLimit: 5 });
    const visible = await create('listed');
    await create('unrelated');
    if (!visible.ok) throw new Error('test project creation failed');
    await f.runtime.manager.open({ personId: f.person.id, kind: 'program', label: 'Limited', grant: {
      id: 'listed-grant', ceiling: [{ projectId: visible.project.id, permission: 'content.read', scopeId: 'common' }],
    } });
    const result = await new SqlIdentityAccount(f.db).list(await f.runtime.verifier.verify(f.rootTokens.accessToken));
    expect(result.projectNames).toEqual({ [visible.project.id]: 'listed' });
  });

  it('paginates browser history independently of program keys with a constant query count', async () => {
    const f = await setup({});
    const tokens = await f.runtime.manager.open({ personId: f.person.id, kind: 'program', label: 'Long-lived key', grant: {
      id: 'key-before-history', ceiling: [{ projectId: 'test-project', permission: 'content.read', scopeId: 'common' }],
    } });
    const proof = await f.runtime.verifier.verify(f.rootTokens.accessToken);
    const sql = vi.spyOn(f.db, 'prepare');
    const small = await f.runtime.accountRecords.list(proof, undefined, 'program');
    const queryCount = sql.mock.calls.length;
    expect(queryCount).toBe(1);

    f.raw.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 105)
      INSERT INTO identity_sessions (id, person_id, kind, label, created_at, expires_at)
      SELECT 'history-' || n, ?, 'session', 'Browser ' || n, ?, ? FROM seq`)
      .run(f.person.id, proof.issuedAt + 1, proof.expiresAt + 3600);

    sql.mockClear();
    const programs = await f.runtime.accountRecords.list(proof, undefined, 'program');
    expect(sql).toHaveBeenCalledTimes(queryCount);
    expect(programs.items).toEqual(small.items);
    expect(programs.items.map(({ id }) => id)).toEqual([tokens.sessionId]);
    expect(programs.next).toBeNull();

    const sessions = await f.runtime.accountRecords.list(proof, undefined, 'session');
    expect(sessions.items).toHaveLength(100);
    expect(sessions.next).not.toBeNull();
    const olderSessions = await f.runtime.accountRecords.list(proof, sessions.next ?? undefined, 'session');
    expect(olderSessions.items).toHaveLength(6);
    expect(olderSessions.items.every(({ kind }) => kind === 'session')).toBe(true);
    expect(olderSessions.next).toBeNull();
  });

  it('removes expired unused OAuth registrations and preserves a program that can still refresh', async () => {
    const f = await setup({});
    const now = Math.floor(Date.now() / 1000);
    let clock = now - 31 * 86400;
    const clients = new IdentityOAuthClients(new SqlIdentityOAuthClients(f.db), () => clock);
    const registration = { name: 'CLI', redirectUris: [f.issuer + '/device/complete'] };
    const unused = await clients.register(registration);
    const active = await clients.register(registration);
    const tokens = await f.runtime.manager.open({ personId: f.person.id, kind: 'program', clientId: active.id, label: 'CLI', grant: {
      id: 'live-program', ceiling: [{ projectId: 'test-project', permission: 'content.read', scopeId: 'common' }],
    } });
    clock = now;
    await clients.register(registration);
    expect(await clients.read(unused.id)).toBeNull();
    expect((await clients.read(active.id))?.id).toBe(active.id);
    expect((await f.runtime.programs.refresh(active.id, tokens.refreshToken)).sessionId).toBe(tokens.sessionId);
  });

  it('recovers cleanly from a stale/crashed uncertain lease without blocking, double-spending, or allowing zombie commits', async () => {
    let now = Date.now();
    let refreshCalls = 0;
    let releaseZombie!: () => void;
    const zombieGate = new Promise<void>((resolve) => {
      releaseZombie = resolve;
    });
    const f = await setup({
      nowMs: () => now,
      leaseMs: 1_000,
      waitTimeoutMs: 500,
      pollIntervalMs: 5,
      wrapRuntime: (runtime) => {
        const origRefresh = runtime.service.refresh.bind(runtime.service);
        vi.spyOn(runtime.service, 'refresh').mockImplementation(async (token) => {
          refreshCalls += 1;
          const rotated = await origRefresh(token);
          await zombieGate;
          return rotated;
        });
      },
    });

    const cookie = 'z'.repeat(43);
    const slot = await BrowserSessionLocator.open(f.store, f.siteOrigin, cookie);
    IdentityReplies.value(await slot.install(f.rootTokens));
    const slotId = await IdentitySecrets.hash(JSON.stringify([f.siteOrigin, cookie]));
    f.raw.prepare('UPDATE browser_session SET access_expires = 0 WHERE slot_id = ?').run(slotId);

    // Worker 1 claims the refresh lease and hangs (simulating a crashed/stalled worker).
    const zombieCall = slot.access();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(refreshCalls).toBe(1);
    const claimedRow = f.raw.prepare('SELECT status, claim_token, claim_expires_at FROM browser_session WHERE slot_id = ?').get(slotId) as {
      status: string;
      claim_token: string | null;
      claim_expires_at: number | null;
    };
    expect(claimedRow.status).toBe('uncertain');
    expect(claimedRow.claim_token).toBeTruthy();
    expect(claimedRow.claim_expires_at).toBe(now + 1_000);

    // Advance virtual clock past lease expiry: Worker 2 immediately sweeps the stale lease and fails closed (no retry).
    now += 1_500;
    const afterExpiry = await slot.access();
    expect(afterExpiry).toEqual({ ok: false, code: 'IDENTITY_UNAVAILABLE' });
    expect(refreshCalls).toBe(1);
    const sweptRow = f.raw.prepare('SELECT status, claim_token, claim_expires_at FROM browser_session WHERE slot_id = ?').get(slotId);
    expect(sweptRow).toEqual({ status: 'uncertain', claim_token: null, claim_expires_at: null });

    // Zombie worker wakes up late and tries to commit: CAS rejects it because claim_token was cleared!
    releaseZombie();
    expect(await zombieCall).toEqual({ ok: false, code: 'IDENTITY_UNAVAILABLE' });
    const postZombieRow = f.raw.prepare('SELECT status, revision FROM browser_session WHERE slot_id = ?').get(slotId);
    expect(postZombieRow).toEqual({ status: 'uncertain', revision: 1 });

    // Revoke recovers the slot cleanly and revokes the family.
    expect(IdentityReplies.value(await slot.revoke())).toBe(true);
    expect(f.raw.prepare('SELECT * FROM browser_session WHERE slot_id = ?').get(slotId)).toBeUndefined();
  });

  it('deletes the session when refresh fails with INVALID_PASS and propagates 401 to waiters', async () => {
    const f = await setup({
      pollIntervalMs: 5,
      waitTimeoutMs: 1_000,
      wrapRuntime: (runtime) => {
        vi.spyOn(runtime.service, 'refresh').mockImplementation(async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          throw new IdentityError('INVALID_PASS');
        });
      },
    });

    const cookie = 'i'.repeat(43);
    const slot = await BrowserSessionLocator.open(f.store, f.siteOrigin, cookie);
    IdentityReplies.value(await slot.install(f.rootTokens));
    const slotId = await IdentitySecrets.hash(JSON.stringify([f.siteOrigin, cookie]));
    f.raw.prepare('UPDATE browser_session SET access_expires = 0 WHERE slot_id = ?').run(slotId);

    const [first, second] = await Promise.all([slot.access(), slot.access()]);
    expect(first).toEqual({ ok: false, code: 'INVALID_PASS' });
    expect(second).toEqual({ ok: false, code: 'INVALID_PASS' });
    expect(f.raw.prepare('SELECT * FROM browser_session WHERE slot_id = ?').get(slotId)).toBeUndefined();
  });

  it('sweeps a stale/crashed uncertain login lease without double-exchanging or allowing a zombie commit', async () => {
    let now = Date.now();
    let exchangeCalls = 0;
    let releaseZombie!: () => void;
    const zombieGate = new Promise<void>((resolve) => {
      releaseZombie = resolve;
    });
    const f = await setup({
      nowMs: () => now,
      leaseMs: 1_000,
      waitTimeoutMs: 500,
      pollIntervalMs: 5,
      wrapRuntime: (runtime) => {
        const origBrowser = runtime.exchange.browser.bind(runtime.exchange);
        vi.spyOn(runtime.exchange, 'browser').mockImplementation(async (input) => {
          exchangeCalls += 1;
          const tokens = await origBrowser(input);
          await zombieGate;
          return tokens;
        });
      },
    });

    const cookie = 'l'.repeat(43);
    const { slot, state, code } = await f.approveLogin(cookie, '/workbench');
    const slotId = await IdentitySecrets.hash(JSON.stringify([f.siteOrigin, cookie]));

    const zombieCall = slot.complete(state, code);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(exchangeCalls).toBe(1);

    // Advance past lease expiry: next callback immediately clears the stale claim and fails closed.
    now += 1_500;
    expect(await slot.complete(state, code)).toEqual({ ok: false, code: 'IDENTITY_UNAVAILABLE' });
    expect(exchangeCalls).toBe(1);
    expect(f.raw.prepare('SELECT status, claim_token, claim_expires_at FROM browser_login WHERE slot_id = ?').get(slotId)).toEqual({
      status: 'uncertain',
      claim_token: null,
      claim_expires_at: null,
    });

    // Zombie callback finishes late: CAS batch rejects it and no session row is written.
    releaseZombie();
    expect(await zombieCall).toEqual({ ok: false, code: 'IDENTITY_UNAVAILABLE' });
    expect(f.raw.prepare('SELECT * FROM browser_session WHERE slot_id = ?').get(slotId)).toBeUndefined();
  });
});
