import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AccessKeyRepository,
  AccessPassPolicy,
  AccessPassVerifier,
  IdentityError,
  IdentitySessionManager,
} from '@mosetta/identity';
import type { IIdentityPrivatePort } from '@mosetta/identity';
import type { IExecutionTarget, IRequestExecution } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { PROJECT_ACCESS_HEADER, ProjectAccess } from '@mosetta/server-action/access';
import { HostContextCodec, IDENTITY_HEADER } from '@mosetta/server-action/core';
import { PLATFORM_CONTROL_ORIGIN } from '@mosetta/server-action/server';
import type { IStoreConnector } from '@mosetta/stores';
import {
  REGISTRY_MIGRATIONS,
  SqlIdentitySessions,
  SqlProjectResourceCatalogues,
  SqlRegistry,
  SqlRootSourcePolicies,
  rootSourcePinId,
} from '@mosetta/tenancy';
import type {
  IPerson,
  IProjectRecord,
  IProjectRegistry,
  IRootSourcePin,
  ISqlDatabase,
  ISqlStatement,
} from '@mosetta/tenancy';
import { RootSourcePolicies } from '../src/authorities/sourcePolicy';
import type { IRootPlatformInvocationProps } from '../src/bridges/platformAuthorityPort';
import type { IPersonalInvocationIdentity } from '../src/host/personalExecution';
import { platformAttachmentOf, platformAuthorityFetch } from '../src/host/platformExecution';
import { PortablePlatformAuthority } from '../src/orchestrators/platformAuthority';
import { portablePlatformRuntimeOf } from '../src/orchestrators/platformRuntime';
import type { IPortablePlatformRuntime } from '../src/orchestrators/platformRuntime';
import { ProjectPermissionCatalogues } from '../src/permissions/projectPermissions';

const openDbs: DatabaseSync[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const db of openDbs.splice(0)) {
    try {
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string } | undefined)?.integrity_check).toBe('ok');
    } finally {
      db.close();
    }
  }
});

function sqliteAdapter(db: DatabaseSync): ISqlDatabase {
  const makeStmt = (query: string, params: unknown[] = []): ISqlStatement & { sync(): { meta: { changes: number } } } => ({
    bind: (...next: unknown[]) => makeStmt(query, next),
    first: <T>(): Promise<T | null> => Promise.resolve().then(() => {
      const row = db.prepare(query).get(...params as never[]);
      return (row ?? null) as T | null;
    }),
    all: <T>(): Promise<{ results: T[] }> => Promise.resolve().then(() => ({
      results: db.prepare(query).all(...params as never[]) as T[],
    })),
    run: () => Promise.resolve().then(() => {
      const res = db.prepare(query).run(...params as never[]);
      return { meta: { changes: Number(res.changes) } };
    }),
    sync: () => {
      const res = db.prepare(query).run(...params as never[]);
      return { meta: { changes: Number(res.changes) } };
    },
  });
  return {
    prepare: (query: string) => makeStmt(query),
    batch: (stmts: readonly ISqlStatement[]) => Promise.resolve().then(() => {
      db.exec('BEGIN');
      try {
        const out = stmts.map((s) => ({
          results: [],
          meta: (s as ISqlStatement & { sync(): { meta: { changes: number } } }).sync().meta,
        }));
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }),
  };
}

function sriFromByte(ch: string): string {
  return `sha256-${Buffer.from(ch.repeat(32), 'utf8').toString('base64')}`;
}

function versionedUrl(sourceUrl: string, integrity: string): string {
  const token = integrity.slice('sha256-'.length).replace(/\+/g, '-').replace(/\//g, '_').slice(0, 16);
  return `${sourceUrl}?v=${token}`;
}

function controlRequest(pathname: string, body: Record<string, unknown> = {}): Request {
  return new Request(`${PLATFORM_CONTROL_ORIGIN}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function targetOf(pin: IRootSourcePin, overrides: Partial<IExecutionTarget> = {}): IExecutionTarget {
  return {
    moduleId: pin.moduleId,
    source: {
      store: 'provider-private',
      path: pin.path,
      ...(pin.provider === undefined ? {} : { provider: pin.provider }),
      integrity: pin.integrity,
    },
    endpoint: null,
    sourceUrl: pin.sourceUrl,
    ...overrides,
  };
}

async function createBoundaryFixture(options: {
  readonly registryWrap?: (registry: SqlRegistry) => IProjectRegistry;
} = {}) {
  const db = new DatabaseSync(':memory:');
  openDbs.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  for (const migration of REGISTRY_MIGRATIONS) db.exec(migration.sql);
  const sql = sqliteAdapter(db);

  const rawRegistry = new SqlRegistry(sql);
  const person = await rawRegistry.signIn({
    issuer: 'https://oidc.mosetta.test',
    subject: 'alice-sub',
    login: 'alice',
  });
  await rawRegistry.setProjectLimit(person, 4);

  const cabinetMade = await rawRegistry.create({ subdomain: 'cab-host', owner: person, mode: 'dedicated' });
  const otherMade = await rawRegistry.create({ subdomain: 'other-site', owner: person, mode: 'shared' });
  if (!cabinetMade.ok || !otherMade.ok) throw new Error('Expected active cabinet and sibling projects');
  const cabinet = cabinetMade.project;
  const other = otherMade.project;
  db.prepare('UPDATE projects SET status = ?, ready = 1 WHERE id IN (?, ?)').run('active', cabinet.id, other.id);

  const catalogues = new SqlProjectResourceCatalogues(sql);
  const sourceKey = 'c'.repeat(64);
  for (const projectId of [cabinet.id, other.id]) {
    const src = await catalogues.source(projectId);
    await catalogues.bindSource(projectId, src.sourceGeneration, sourceKey);
  }

  // Real ES256 signing & verification keypair (no stubbed verifier or synthetic JWTs).
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privateJwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);
  const keys = new AccessKeyRepository({ keys: [{ ...privateJwk, kid: 'boundary-k1' }] }, 'boundary-k1');
  const passPolicy = new AccessPassPolicy({ issuer: 'https://auth.mosetta.test', audience: 'mosetta:boundary', ttlSeconds: 600 });
  const verifier = new AccessPassVerifier(passPolicy, new AccessKeyRepository(keys.jwks()));
  const sessions = new SqlIdentitySessions(sql);
  const sessionManager = new IdentitySessionManager(passPolicy, keys, sessions);
  const tokens = await sessionManager.open({ personId: person.id, kind: 'session', label: 'browser' });
  const proof = await verifier.verify(tokens.accessToken);

  const deploymentId = 'platform-boundary-dep-1';
  const trustedPin: IRootSourcePin = {
    moduleId: '@mosetta/cabinet@1.0.0/projects/server',
    path: 'projects.js',
    provider: 'cabinet',
    integrity: sriFromByte('a'),
    sourceUrl: 'https://code.mosetta.test/cabinet/projects.js',
  };
  const personalPin: IRootSourcePin = {
    moduleId: '@mosetta/assistant@1.0.0/memory/server',
    path: 'memory.js',
    provider: 'assistant',
    integrity: sriFromByte('b'),
    sourceUrl: 'https://code.mosetta.test/assistant/memory.js',
  };
  const trustedPinId = await rootSourcePinId(trustedPin);
  const personalPinId = await rootSourcePinId(personalPin);

  db.prepare('INSERT INTO root_source_deployments (deployment_id, revision, enabled) VALUES (?, ?, ?)').run(deploymentId, 1, 1);
  db.prepare(
    'INSERT INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(deploymentId, 'platform', trustedPinId, trustedPin.moduleId, trustedPin.path, trustedPin.provider, trustedPin.integrity, trustedPin.sourceUrl, 1);
  db.prepare(
    'INSERT INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(deploymentId, 'personal', personalPinId, personalPin.moduleId, personalPin.path, personalPin.provider, personalPin.integrity, personalPin.sourceUrl, 1);

  const policies = new RootSourcePolicies(() => new SqlRootSourcePolicies(sql), {
    deploymentId,
    pins: { platform: [trustedPin], personal: [personalPin] },
  });

  const codeProviders: readonly IStoreConnector[] = [
    { name: 'code', source: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.mosetta.test/' } },
  ];
  const permissions = new ProjectPermissionCatalogues(
    () => Promise.resolve(Response.json({ version: 1, palettes: {} })),
    Date.now,
    0,
  );
  const removeProject = vi.fn().mockResolvedValue(undefined);
  const registry: IProjectRegistry = options.registryWrap ? options.registryWrap(rawRegistry) : rawRegistry;

  const runtimeConfig: IPortablePlatformRuntime = {
    database: sql,
    verifier,
    ttlMs: 0,
    providers: () => codeProviders,
    permissions,
    internalDatabase: () => null,
    sourcePolicy: policies,
    fetch: () => Promise.resolve(Response.json({ version: 1, palettes: {} })),
    creation: () => {
      throw new Error('Unexpected creation call');
    },
    cabinetProjectId: cabinet.id,
    provisioning: {
      registry,
      templateSubdomain: 'project',
      projectsDomain: 'sites.mosetta.test',
      platformDomain: 'mosetta.test',
      newcomerLimit: 3,
      contentOf: () => ({
        list: () => Promise.resolve([]),
        get: () => Promise.resolve(new Response(null, { status: 404 })),
        put: () => Promise.reject(new Error('Unexpected put')),
        delete: () => Promise.reject(new Error('Unexpected delete')),
      }),
    },
    setting: () => Promise.resolve(null),
    removeProject,
  };

  const authority = new PortablePlatformAuthority(() => policies, () => runtimeConfig);
  const capturedProps: IRootPlatformInvocationProps[] = [];
  const ctx: IHostContext = {
    exports: {
      PlatformControl: ({ props }: { readonly props: IRootPlatformInvocationProps }): IIdentityPrivatePort => {
        capturedProps.push(props);
        return { fetch: (req: Request) => platformAuthorityFetch(req, authority, props) };
      },
    },
  };

  const identityFor = (
    request: Request,
    beforeCreate?: () => Promise<void> | void,
  ): IPersonalInvocationIdentity => ({
    bindInvocation: async (create) => {
      const auth = request.headers.get('authorization');
      if (!auth) return null;
      const match = /^Bearer\s+(.+)$/i.exec(auth);
      if (!match) throw new IdentityError('INVALID_PASS');
      const token = match[1];
      const verified = await verifier.verify(token);
      const user = await rawRegistry.user({ id: verified.personId });
      if (!user) throw new IdentityError('INVALID_PASS');
      const resolvedPerson: IPerson = { id: user.id, via: user.via, login: user.login };
      if (beforeCreate) await beforeCreate();
      return create({ credential: token, proof: verified, person: resolvedPerson });
    },
  });

  const actionRequest = (
    pathname: string,
    init: {
      readonly host?: string;
      readonly token?: string | null;
      readonly extraHeaders?: Record<string, string>;
      readonly body?: string;
    } = {},
  ): Request => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(init.extraHeaders ?? {}),
    };
    if (init.token !== null && init.token !== undefined) {
      headers.authorization = `Bearer ${init.token}`;
    }
    return new Request(`https://${init.host ?? 'cabinet.mosetta.test'}${pathname}`, {
      method: 'POST',
      headers,
      body: init.body ?? '{}',
    });
  };

  return {
    db,
    sql,
    registry: rawRegistry,
    person,
    cabinet,
    other,
    tokens,
    proof,
    sessionManager,
    deploymentId,
    trustedPin,
    personalPin,
    trustedPinId,
    policies,
    runtimeConfig,
    authority,
    ctx,
    capturedProps,
    removeProject,
    identityFor,
    actionRequest,
  };
}

describe('platform authority boundary: platformAttachmentOf & portablePlatformRuntimeOf (PM-0175)', () => {
  it('binds host-owned project ID and admits only the exact trusted release through the standard path', async () => {
    const f = await createBoundaryFixture();
    const spoofedProjectHeader = JSON.stringify({ projectId: f.other.id, scopeIds: ['*'] });
    const spoofedIdentityHeader = JSON.stringify({ id: 'spoofed-user', via: 'github', login: 'mallory' });
    const req = f.actionRequest('/api/server-action/myAccount', {
      token: f.tokens.accessToken,
      extraHeaders: {
        [PROJECT_ACCESS_HEADER]: spoofedProjectHeader,
        [IDENTITY_HEADER]: spoofedIdentityHeader,
      },
    });

    const attach = platformAttachmentOf(f.identityFor(req), f.cabinet.id, f.authority, f.ctx, () => '198.51.100.7')!;
    const execution = await attach(req, targetOf(f.trustedPin));
    expect(execution).not.toBeNull();
    expect(execution).not.toBeInstanceOf(Response);
    const exec = execution as IRequestExecution;

    // Host project ID & verified identity win; raw Authorization and spoofed headers are stripped.
    expect(exec.request.headers.get('authorization')).toBeNull();
    expect(ProjectAccess.read(exec.request)).toEqual({ projectId: f.cabinet.id, scopeIds: [] });
    expect(HostContextCodec.parseCaller(exec.request.headers.get(IDENTITY_HEADER))).toMatchObject({
      id: f.person.id,
      login: f.person.login,
      sessionId: f.proof.sessionId,
      tokenId: f.proof.tokenId,
    });
    expect(exec.personal).toBeNull();
    expect(exec.callerOutbound).toBeNull();
    expect(exec.secrets).toBeNull();
    expect(exec.database).toBeNull();
    expect(exec.store?.('content')).toBeNull();

    // Props received by PlatformControl carry host projectId, real client IP, and sealed release admission.
    expect(f.capturedProps).toHaveLength(1);
    expect(f.capturedProps[0].projectId).toBe(f.cabinet.id);
    expect(f.capturedProps[0].clientAddress).toBe('198.51.100.7');
    expect(f.capturedProps[0].sourcePolicy.slot).toBe('platform');
    expect(f.capturedProps[0].sourcePolicy.seal).toEqual({
      deploymentId: f.deploymentId,
      revision: (f.db.prepare('SELECT revision FROM root_source_deployments WHERE deployment_id = ?').get(f.deploymentId) as { revision: number }).revision,
      pinId: f.trustedPinId,
    });

    // Standard platform port executes /account and /github/status end-to-end through portablePlatformRuntimeOf.
    const accountRes = await exec.platform!.fetch(controlRequest('/account'));
    expect(accountRes.status).toBe(200);
    const accountBody = await accountRes.json() as { id: string; login: string; projects: { id: string }[] };
    expect(accountBody.id).toBe(f.person.id);
    expect(accountBody.login).toBe(f.person.login);
    expect(accountBody.projects.map((p) => p.id)).toContain(f.cabinet.id);

    const ghRes = await exec.platform!.fetch(controlRequest('/github/status'));
    expect(ghRes.status).toBe(200);
    expect(await ghRes.json()).toMatchObject({ configured: false });

    // Direct portablePlatformRuntimeOf verifies the same host-bound props.
    const runtime = await portablePlatformRuntimeOf(f.capturedProps[0], f.runtimeConfig);
    expect(runtime.hostProjectId).toBe(f.cabinet.id);
    expect(runtime.cabinetProjectId).toBe(f.cabinet.id);
    expect(await runtime.canCreateSite!()).toBe(true);
    expect((await runtime.interactiveQuota!()).limit).toBe(4);

    // Exact versioned cache query matches; arbitrary query, wrong integrity, wrong store, wrong URL, or endpoint fail.
    const versionedExec = await attach(
      f.actionRequest('/api/server-action/myAccount', { token: f.tokens.accessToken }),
      targetOf(f.trustedPin, { sourceUrl: versionedUrl(f.trustedPin.sourceUrl, f.trustedPin.integrity) }),
    );
    expect(versionedExec).not.toBeNull();
    expect((versionedExec as IRequestExecution).platform).not.toBeNull();

    const rejectedTargets: readonly IExecutionTarget[] = [
      targetOf(f.trustedPin, { sourceUrl: `${f.trustedPin.sourceUrl}?v=forged` }),
      targetOf(f.trustedPin, { sourceUrl: 'https://evil.mosetta.test/cabinet/projects.js' }),
      targetOf(f.trustedPin, {
        source: { store: 'provider-private', path: f.trustedPin.path, provider: f.trustedPin.provider, integrity: sriFromByte('z') },
      }),
      targetOf(f.trustedPin, {
        source: { store: 'public-code', path: f.trustedPin.path, provider: f.trustedPin.provider, integrity: f.trustedPin.integrity },
      }),
      targetOf(f.trustedPin, { endpoint: 'handler' }),
    ];
    for (const badTarget of rejectedTargets) {
      const denied = await attach(f.actionRequest('/api/server-action/myAccount', { token: f.tokens.accessToken }), badTarget);
      expect(denied).toBeNull();
    }

    // Direct portablePlatformRuntimeOf rejects tampered admission or development mode.
    await expect(portablePlatformRuntimeOf({
      ...f.capturedProps[0],
      admission: { ...f.capturedProps[0].admission, moduleId: '@mosetta/cabinet@9.9.9/projects/server' },
    }, f.runtimeConfig)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(portablePlatformRuntimeOf({
      ...f.capturedProps[0],
      admission: { ...f.capturedProps[0].admission, mode: 'development' },
      sourcePolicy: {
        ...f.capturedProps[0].sourcePolicy,
        admission: { ...f.capturedProps[0].sourcePolicy.admission, mode: 'development' },
      },
    }, f.runtimeConfig)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('denies platform authority to another project running the exact same trusted release code', async () => {
    const f = await createBoundaryFixture();
    // Even if the request targets cabinet hostname and spoofs cabinet's projectId header,
    // actualHostProjectId from the host is `f.other.id`.
    const req = f.actionRequest('/api/server-action/myAccount', {
      host: 'cabinet.mosetta.test',
      token: f.tokens.accessToken,
      extraHeaders: {
        [PROJECT_ACCESS_HEADER]: JSON.stringify({ projectId: f.cabinet.id, scopeIds: ['*'] }),
      },
    });

    const attachForOther = platformAttachmentOf(f.identityFor(req), f.other.id, f.authority, f.ctx)!;
    const execution = await attachForOther(req, targetOf(f.trustedPin));
    expect(execution).not.toBeNull();
    const exec = execution as IRequestExecution;

    expect(ProjectAccess.read(exec.request)).toEqual({ projectId: f.other.id, scopeIds: [] });
    expect(f.capturedProps).toHaveLength(1);
    expect(f.capturedProps[0].projectId).toBe(f.other.id);

    // Calling the platform port or portablePlatformRuntimeOf directly fails closed with FORBIDDEN.
    const accountRes = await exec.platform!.fetch(controlRequest('/account'));
    expect(accountRes.status).toBe(403);
    expect(await accountRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

    const ghRes = await exec.platform!.fetch(controlRequest('/github/status'));
    expect(ghRes.status).toBe(403);
    expect(await ghRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

    await expect(portablePlatformRuntimeOf(f.capturedProps[0], f.runtimeConfig))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects foreign palettes, foreign providers, and non-platform slots even with matching integrity', async () => {
    const f = await createBoundaryFixture();
    const req = f.actionRequest('/api/server-action/myAccount', { token: f.tokens.accessToken });
    const attach = platformAttachmentOf(f.identityFor(req), f.cabinet.id, f.authority, f.ctx)!;

    // 1. Foreign palette module ID carrying the exact same SHA-256 integrity as the trusted cabinet release.
    const foreignPalette = targetOf(f.trustedPin, {
      moduleId: '@foreign/palette@1.0.0/projects/server',
    });
    expect(await attach(req, foreignPalette)).toBeNull();

    // 2. Foreign provider name with otherwise identical moduleId, path, and integrity.
    const foreignProvider = targetOf(f.trustedPin, {
      source: { store: 'provider-private', path: f.trustedPin.path, provider: 'foreign-brand', integrity: f.trustedPin.integrity },
    });
    expect(await attach(req, foreignProvider)).toBeNull();

    // 3. Real pinned module from the 'personal' slot (not 'platform') is not admitted by platformAttachmentOf...
    expect(await attach(req, targetOf(f.personalPin))).toBeNull();
    expect(f.capturedProps).toHaveLength(0);

    // ...and even a genuine RootSourcePolicies admission for 'personal' is rejected by portablePlatformRuntimeOf.
    const personalAdmission = await f.policies.bind(targetOf(f.personalPin), 'personal');
    expect(personalAdmission).not.toBeNull();
    await expect(portablePlatformRuntimeOf({
      credential: f.tokens.accessToken,
      expiresAtMs: f.proof.expiresAt * 1000,
      projectId: f.cabinet.id,
      personId: f.person.id,
      sessionId: f.proof.sessionId,
      tokenId: f.proof.tokenId,
      admission: personalAdmission!.admission,
      sourcePolicy: personalAdmission!,
    }, f.runtimeConfig)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('gives guests zero platform authority on myAccount and rejects other platform actions or forged credentials', async () => {
    const f = await createBoundaryFixture();

    // 1. Signed-out guest on /api/server-action/myAccount: allowed only to render sign-in UI with platform: null.
    const guestMyAccountReq = f.actionRequest('/api/server-action/myAccount', {
      token: null,
      extraHeaders: {
        [IDENTITY_HEADER]: JSON.stringify({ id: f.person.id, via: 'github', login: f.person.login }),
        [PROJECT_ACCESS_HEADER]: JSON.stringify({ projectId: f.other.id, scopeIds: ['*'] }),
      },
    });
    const guestAttach = platformAttachmentOf(f.identityFor(guestMyAccountReq), f.cabinet.id, f.authority, f.ctx)!;
    const guestExec = await guestAttach(guestMyAccountReq, targetOf(f.trustedPin));
    expect(guestExec).not.toBeNull();
    expect(guestExec).not.toBeInstanceOf(Response);
    const exec = guestExec as IRequestExecution;
    expect(exec.platform).toBeNull();
    expect(exec.personal).toBeNull();
    expect(exec.callerOutbound).toBeNull();
    expect(exec.secrets).toBeNull();
    expect(exec.database).toBeNull();
    expect(exec.store?.('content')).toBeNull();
    expect(exec.request.headers.get(IDENTITY_HEADER)).toBeNull();
    expect(ProjectAccess.read(exec.request)).toEqual({ projectId: f.cabinet.id, scopeIds: [] });
    expect(f.capturedProps).toHaveLength(0);

    // 2. Signed-out guest on any privileged cabinet action is rejected with INVALID_PASS.
    const guestDeleteReq = f.actionRequest('/api/server-action/deleteSite', { token: null });
    const guestDeleteAttach = platformAttachmentOf(f.identityFor(guestDeleteReq), f.cabinet.id, f.authority, f.ctx)!;
    await expect(guestDeleteAttach(guestDeleteReq, targetOf(f.trustedPin)))
      .rejects.toMatchObject({ code: 'INVALID_PASS' });

    // 3. Forged/invalid Bearer credential from guest is rejected by both platformAttachmentOf and portablePlatformRuntimeOf.
    const forgedReq = f.actionRequest('/api/server-action/myAccount', { token: 'forged.jwt.token' });
    const forgedAttach = platformAttachmentOf(f.identityFor(forgedReq), f.cabinet.id, f.authority, f.ctx)!;
    await expect(forgedAttach(forgedReq, targetOf(f.trustedPin)))
      .rejects.toMatchObject({ code: 'INVALID_PASS' });

    const validAdmission = await f.policies.bind(targetOf(f.trustedPin), 'platform');
    expect(validAdmission).not.toBeNull();
    await expect(portablePlatformRuntimeOf({
      credential: 'forged.jwt.token',
      expiresAtMs: f.proof.expiresAt * 1000,
      projectId: f.cabinet.id,
      personId: f.person.id,
      sessionId: f.proof.sessionId,
      tokenId: f.proof.tokenId,
      admission: validAdmission!.admission,
      sourcePolicy: validAdmission!,
    }, f.runtimeConfig)).rejects.toMatchObject({ code: 'INVALID_PASS' });
  });

  it('rejects stale release admission or revoked/expired grants across await boundaries', async () => {
    // A. Release revision bumped during the await between policies.bind() and policies.check() inside platformAttachmentOf.
    const f1 = await createBoundaryFixture();
    const req1 = f1.actionRequest('/api/server-action/myAccount', { token: f1.tokens.accessToken });
    const attachMidRevoke = platformAttachmentOf(
      f1.identityFor(req1, () => {
        f1.db.prepare('UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = ?').run(f1.deploymentId);
      }),
      f1.cabinet.id,
      f1.authority,
      f1.ctx,
    )!;
    await expect(attachMidRevoke(req1, targetOf(f1.trustedPin))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f1.capturedProps).toHaveLength(0);

    // B. Already-attached port & portablePlatformRuntimeOf fail closed after release revision bump post-await.
    const f2 = await createBoundaryFixture();
    const req2 = f2.actionRequest('/api/server-action/myAccount', { token: f2.tokens.accessToken });
    const exec2 = await platformAttachmentOf(f2.identityFor(req2), f2.cabinet.id, f2.authority, f2.ctx)!(req2, targetOf(f2.trustedPin)) as IRequestExecution;
    const runtime2 = await portablePlatformRuntimeOf(f2.capturedProps[0], f2.runtimeConfig);

    expect((await exec2.platform!.fetch(controlRequest('/account'))).status).toBe(200);
    expect((await runtime2.identity())?.person.id).toBe(f2.person.id);

    // Supersede the deployment revision after await; cached actor proof must NOT bypass primary SQL source guard.
    f2.db.prepare('UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = ?').run(f2.deploymentId);

    const staleReleaseRes = await exec2.platform!.fetch(controlRequest('/account'));
    expect(staleReleaseRes.status).toBe(403);
    expect(await staleReleaseRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    await expect(runtime2.identity()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(runtime2.interactiveQuota!()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const targetProject = (await f2.registry.byId(f2.other.id)) as IProjectRecord;
    await expect(runtime2.remove!(
      { proof: f2.proof, person: f2.person },
      targetProject,
      targetProject.subdomain,
    )).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f2.removeProject).not.toHaveBeenCalled();

    // C. Already-attached port & runtime fail closed after session revocation post-await.
    const f3 = await createBoundaryFixture();
    const req3 = f3.actionRequest('/api/server-action/myAccount', { token: f3.tokens.accessToken });
    const exec3 = await platformAttachmentOf(f3.identityFor(req3), f3.cabinet.id, f3.authority, f3.ctx)!(req3, targetOf(f3.trustedPin)) as IRequestExecution;
    const runtime3 = await portablePlatformRuntimeOf(f3.capturedProps[0], f3.runtimeConfig);

    expect((await exec3.platform!.fetch(controlRequest('/github/status'))).status).toBe(200);
    f3.db.prepare('UPDATE identity_sessions SET revoked_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000), f3.proof.sessionId);

    const revokedRes = await exec3.platform!.fetch(controlRequest('/github/status'));
    expect(revokedRes.status).toBe(401);
    expect(await revokedRes.json()).toMatchObject({ error: { code: 'INVALID_PASS' } });
    await expect(runtime3.identity()).rejects.toMatchObject({ code: 'INVALID_PASS' });
    await expect(runtime3.canCreateSite!()).rejects.toMatchObject({ code: 'INVALID_PASS' });

    // D. Session revoked mid-flight during async account listing inside PlatformControl#handleAccount -> post-await recheck fails closed.
    let revokedInFlight = false;
    let revokeNow: (() => void) | null = null;
    const f4 = await createBoundaryFixture({
      registryWrap: (raw) => new Proxy(raw, {
        get(target, prop, receiver) {
          if (prop === 'listFor') {
            return async (p: IPerson) => {
              const rows = await raw.listFor(p);
              if (!revokedInFlight) {
                revokedInFlight = true;
                revokeNow?.();
              }
              return rows;
            };
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    });
    revokeNow = () => {
      f4.db.prepare('UPDATE identity_sessions SET revoked_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000), f4.proof.sessionId);
    };
    const req4 = f4.actionRequest('/api/server-action/myAccount', { token: f4.tokens.accessToken });
    const exec4 = await platformAttachmentOf(f4.identityFor(req4), f4.cabinet.id, f4.authority, f4.ctx)!(req4, targetOf(f4.trustedPin)) as IRequestExecution;
    const midFlightRes = await exec4.platform!.fetch(controlRequest('/account'));
    expect(revokedInFlight).toBe(true);
    expect(midFlightRes.status).toBe(401);
    expect(await midFlightRes.json()).toMatchObject({ error: { code: 'INVALID_PASS' } });

    // E. Access pass expiring after await is rejected on cached runtime and on fresh platformAttachmentOf.
    const f5 = await createBoundaryFixture();
    const req5 = f5.actionRequest('/api/server-action/myAccount', { token: f5.tokens.accessToken });
    const exec5 = await platformAttachmentOf(f5.identityFor(req5), f5.cabinet.id, f5.authority, f5.ctx)!(req5, targetOf(f5.trustedPin)) as IRequestExecution;
    const runtime5 = await portablePlatformRuntimeOf(f5.capturedProps[0], f5.runtimeConfig);
    expect((await runtime5.identity())?.person.id).toBe(f5.person.id);

    vi.useFakeTimers();
    vi.setSystemTime(f5.proof.expiresAt * 1000 + 1_000);

    await expect(runtime5.identity()).rejects.toMatchObject({ code: 'INVALID_PASS' });
    const expiredRes = await exec5.platform!.fetch(controlRequest('/account'));
    expect(expiredRes.status).toBe(401);
    expect(await expiredRes.json()).toMatchObject({ error: { code: 'INVALID_PASS' } });
    await expect(
      platformAttachmentOf(f5.identityFor(req5), f5.cabinet.id, f5.authority, f5.ctx)!(req5, targetOf(f5.trustedPin)),
    ).rejects.toMatchObject({ code: 'INVALID_PASS' });
  });
});
