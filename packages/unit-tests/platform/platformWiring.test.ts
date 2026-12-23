import { describe, expect, it, vi } from 'vitest';
import { AccessPassIssuer } from '../../identity/src/identity';
import { PlatformActor } from '../../host-platform/src/authorities';
import { extendRootSourceDeployment, OriginSourcePolicies, RootSourcePolicies } from '../../host-platform/src/authorities';
import { providersFor } from '../../host-platform/src/platform';
import { platformOriginRulesOf } from '../../host-platform/src/wiring/platformWiringAuthorities';
import type { IProjectRecord } from '../../tenancy/src/tenancy';
import { SqlPlatformGithub } from '../../tenancy/src/identity/sqlPlatformGithub';
import type { TPlatformIo } from '../../tenancy/src/identity/sqlPlatformGuard';
import { SqlRootSourcePolicies, rootSourcePinId } from '../../tenancy/src/identity/sqlSourcePolicies';
import { ConnectorHandle } from '../../stores/src/stores';
import type { IStoreConnector } from '../../stores/src/stores';
import { authorityFixture } from './contentExecutorFixture';

async function fixture(program = false) {
  const f = await authorityFixture(10_000, program);
  const pin = { moduleId: '@mosetta/platform@0.0.1/github/server', path: 'github.js', provider: 'cabinet',
    integrity: 'sha256-' + btoa('a'.repeat(32)), sourceUrl: 'https://code.test/cabinet/private/github.js' };
  const pinId = await rootSourcePinId(pin);
  f.db.prepare('INSERT INTO root_source_deployments VALUES (?, ?, ?)').run('deployment', 1, 1);
  f.db.prepare('INSERT INTO root_source_pins VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('deployment', 'platform', pinId, pin.moduleId, pin.path, pin.provider, pin.integrity, pin.sourceUrl, 1);
  const policies = new RootSourcePolicies(() => new SqlRootSourcePolicies(f.sql), { deploymentId: 'deployment', pins: { platform: [pin] } });
  const bound = await policies.bind({ moduleId: pin.moduleId, source: { store: 'provider-private', path: pin.path,
    provider: pin.provider, integrity: pin.integrity }, endpoint: null, sourceUrl: pin.sourceUrl }, 'platform');
  if (!bound) throw new Error('Expected a real source admission');
  const actorOf = (token: string) => new PlatformActor(token, f.verifier, f.sql, bound, policies);
  const actor = actorOf(f.tokens.accessToken);
  const store = async (io: TPlatformIo = (operation) => actor.io(operation, true)) => {
    const identity = await actor.identity(true);
    return new SqlPlatformGithub(f.sql, { proof: identity.proof, sourcePolicy: bound.seal }, io);
  };
  const installation = { installationId: 42, account: 'installation-owner', createdAt: '2026-11-17T00:00:00Z' };
  return { ...f, actor, actorOf, store, policies, bound, installation };
}

describe('Root platform global session and private GitHub SQL', () => {
  it('combines only pins belonging to the same operator deployment', () => {
    const old = { moduleId: 'editor-old', path: 'old.js', integrity: 'sha256-old', sourceUrl: 'https://code.test/old.js' };
    const next = { moduleId: 'editor-next', path: 'next.js', integrity: 'sha256-next', sourceUrl: 'https://code.test/next.js' };
    const deployment = { deploymentId: 'release', pins: { content: [old] } };
    const extension = { deploymentId: 'release', pins: { content: [next], personal: [next] } };
    expect(extendRootSourceDeployment(deployment, undefined)).toBe(deployment);
    expect(extendRootSourceDeployment(deployment, extension)).toEqual({
      deploymentId: 'release', pins: { content: [old, next], personal: [next], platform: [] },
    });
    expect(() => extendRootSourceDeployment(undefined, extension)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => extendRootSourceDeployment(deployment, { ...extension, deploymentId: 'other' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('uses global session+self without project roles or a healthy project permission catalogue', async () => {
    const f = await fixture();
    f.db.prepare('DELETE FROM grants WHERE project_id = ?').run(f.projectId);
    f.onFetch(() => Promise.reject(new Error('The project catalogue is unavailable')));
    const store = await f.store();
    await store.add(f.installation);
    expect(await store.list()).toEqual([f.installation]);
    expect(f.fetches()).toBe(0);
  });

  it('never reads another person\'s installations through a module-selected id', async () => {
    const f = await fixture();
    const other = await f.registry.signIn({ issuer: 'https://upstream.invalid', subject: 'other-person', login: 'Other' });
    f.db.prepare('INSERT INTO github_installations VALUES (?, ?, ?, ?)').run(other.id, 99, 'private-other', f.installation.createdAt);
    const store = await f.store();
    expect(await store.list()).toEqual([]);
    await store.add(f.installation);
    expect(await store.list()).toEqual([f.installation]);
    expect(f.db.prepare('SELECT account FROM github_installations WHERE user_id = ?').get(other.id)).toEqual({ account: 'private-other' });
  });

  it('refuses a program before its project privileges can become a personal GitHub right', async () => {
    const f = await fixture(true);
    await expect(f.actor.identity(true)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM github_installations').get()).toEqual({ n: 0 });
  });

  it('refuses a delegated child of an interactive family too', async () => {
    const f = await fixture();
    const parent = await f.verifier.verify(f.tokens.accessToken);
    const id = crypto.randomUUID();
    await f.sessions.createGrant({ id, personId: f.person.id, sessionId: parent.sessionId, kind: 'delegated',
      audience: parent.audience, ceiling: [], issuedAt: parent.issuedAt, expiresAt: parent.expiresAt,
      revokedAt: null, parentTokenId: parent.tokenId });
    const child = await new AccessPassIssuer(f.policy, f.keys).issue({ personId: f.person.id, sessionId: parent.sessionId,
      kind: 'delegated', grantId: id, parent, sessionExpiresAt: f.tokens.sessionExpiresAt, via: ['platform'] });
    await expect(f.actorOf(child).identity(true)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('checks session revocation again inside the actual INSERT transaction', async () => {
    const f = await fixture();
    function perform<T>(operation: () => Promise<T>): Promise<T> {
      return f.actor.io(() => {
        f.db.prepare('UPDATE identity_sessions SET revoked_at = ? WHERE id = ?').run(1, f.tokens.sessionId);
        return operation();
      }, true);
    }
    const store = await f.store(perform);
    await expect(store.add(f.installation)).rejects.toMatchObject({ code: 'INVALID_PASS' });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM github_installations').get()).toEqual({ n: 0 });
  });

  it('checks source revocation again after the last asynchronous preparation', async () => {
    const f = await fixture();
    function perform<T>(operation: () => Promise<T>): Promise<T> {
      return f.actor.io(() => {
        f.db.prepare('UPDATE root_source_pins SET enabled = 0 WHERE pin_id = ?').run(f.bound.seal.pinId);
        return operation();
      }, true);
    }
    const store = await f.store(perform);
    await expect(store.add(f.installation)).rejects.toMatchObject({ code: 'INVALID_PASS' });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM github_installations').get()).toEqual({ n: 0 });
  });

  it('does not report an unauthorized read as a valid empty installation list', async () => {
    const f = await fixture();
    function perform<T>(operation: () => Promise<T>): Promise<T> {
      return f.actor.io(() => {
        f.db.prepare('UPDATE identity_sessions SET revoked_at = ? WHERE id = ?').run(1, f.tokens.sessionId);
        return operation();
      }, true);
    }
    const store = await f.store(perform);
    await expect(store.list()).rejects.toMatchObject({ code: 'INVALID_PASS' });
  });

  it('rechecks the original session after asynchronous source-policy work', async () => {
    const f = await fixture();
    const read = f.policies.check.bind(f.policies);
    vi.spyOn(f.policies, 'check').mockImplementation(async (bound) => {
      const result = await read(bound);
      f.db.prepare('UPDATE identity_sessions SET revoked_at = ? WHERE id = ?').run(1, f.tokens.sessionId);
      return result;
    });
    let calls = 0;
    await expect(f.actor.io(() => {
      calls++; return Promise.resolve();
    }, true)).rejects.toMatchObject({ code: 'INVALID_PASS' });
    expect(calls).toBe(0);
  });

  it('does not reuse an old invocation after a source pin is disabled and enabled again', async () => {
    const f = await fixture();
    await f.actor.identity(true);
    f.db.prepare('UPDATE root_source_pins SET enabled = 0 WHERE pin_id = ?').run(f.bound.seal.pinId);
    f.db.prepare('UPDATE root_source_pins SET enabled = 1 WHERE pin_id = ?').run(f.bound.seal.pinId);
    let writes = 0;
    await expect(f.actor.io(() => {
      writes++; return Promise.resolve();
    }, true)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(writes).toBe(0);
  });

  it('keeps an unknown committed reply and never automatically repeats the mutation', async () => {
    const f = await fixture();
    let calls = 0;
    function perform<T>(operation: () => Promise<T>): Promise<T> {
      return f.actor.io(async () => {
        calls++; await operation(); throw new Error('The committed SQL reply was lost');
      }, true);
    }
    const store = await f.store(perform);
    await expect(store.add(f.installation)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    expect(calls).toBe(1);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM github_installations').get()).toEqual({ n: 1 });
  });

  it('does not start physical I/O after the original pass expires', async () => {
    const f = await fixture();
    const identity = await f.actor.identity(true);
    let calls = 0;
    const time = vi.spyOn(Date, 'now').mockReturnValue(identity.proof.expiresAt * 1000);
    try {
      await expect(f.actor.io(() => {
        calls++; return Promise.resolve();
      }, true)).rejects.toMatchObject({ code: 'INVALID_PASS' });
      expect(calls).toBe(0);
    } finally {
      time.mockRestore();
    }
  });

  it('admits any version of operator modules via OriginSourcePolicies and rejects foreign stores or modules', async () => {
    const f = await authorityFixture(10_000, false);
    const integrity = 'sha256-' + btoa('b'.repeat(32));
    const policies = new OriginSourcePolicies(() => f.sql, [
      { slot: 'content', storePrefix: 'https://r2.test/code-private/platform/', modulePattern: /^@mosetta\/editor@[^/]+\/(?:content|memory)\/server$/ },
      { slot: 'platform', storePrefix: 'https://r2.test/code-private/palettes/cabinet/', provider: 'cabinet', modulePattern: /^@mosetta\/platform@[^/]+\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/server$/ },
    ]);

    const editorId = '@mosetta/editor@0.0.99/content/server';
    const editorPath = '@mosetta/editor@0.0.99/content/content.server.mjs';
    const editorUrl = `https://r2.test/code-private/platform/${editorPath}`;
    const boundEditor = await policies.bind({
      moduleId: editorId,
      source: { store: 'provider-private', path: editorPath, integrity },
      endpoint: null,
      sourceUrl: editorUrl,
    }, 'content');
    expect(boundEditor?.slot).toBe('content');
    expect(boundEditor?.seal.deploymentId).toBe('origin-policy-v1');
    await expect(policies.check(boundEditor!)).resolves.toBeDefined();

    // Foreign palette module must never be admitted
    const foreignId = 'evil@0.0.1/content/server';
    const foreignPath = 'evil@0.0.1/content/content.server.mjs';
    expect(await policies.bind({
      moduleId: foreignId,
      source: { store: 'provider-private', path: foreignPath, provider: 'evil', integrity },
      endpoint: null,
      sourceUrl: `https://r2.test/code-private/palettes/evil/${foreignPath}`,
    }, 'content')).toBeNull();

    // Cabinet module from cabinet private store works end-to-end with PlatformActor + SQL guard
    const cabId = '@mosetta/platform@0.0.99/github/server';
    const cabPath = '@mosetta/platform@0.0.99/github/github.server.mjs';
    const boundCab = await policies.bind({
      moduleId: cabId,
      source: { store: 'provider-private', path: cabPath, provider: 'cabinet', integrity },
      endpoint: null,
      sourceUrl: `https://r2.test/code-private/palettes/cabinet/${cabPath}`,
    }, 'platform');
    expect(boundCab?.slot).toBe('platform');
    const actor = new PlatformActor(f.tokens.accessToken, f.verifier, f.sql, boundCab!, policies);
    const identity = await actor.identity(true);
    const gh = new SqlPlatformGithub(f.sql, { proof: identity.proof, sourcePolicy: boundCab!.seal }, (op) => actor.io(op, true));
    await gh.add({ installationId: 77, account: 'origin-owner', createdAt: '2026-11-21T00:00:00Z' });
    expect(await gh.list()).toHaveLength(1);

    // Disabling the slot pin in SQL revokes check() immediately
    f.db.prepare('UPDATE root_source_pins SET enabled = 0 WHERE deployment_id = ? AND slot = ?').run('origin-policy-v1', 'content');
    await expect(policies.check(boundEditor!)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('retains scoped palettes in providersFor grouped by owner subdomain and emits all 3 platformOriginRulesOf including @mosetta/platform', () => {
    const tpl = [
      { name: 'priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://r2.test/code-private/projects/platform/' } },
      { name: 'pal-{subdomain}-priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://r2.test/code-private/projects/{subdomain}/' } },
      { name: 'pal-{subdomain}-pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://r2.test/code/projects/{subdomain}/' } },
    ];
    const project: IProjectRecord = {
      id: 'proj-1',
      subdomain: 'shop',
      namespace: 'shop',
      status: 'active',
      mode: 'shared',
      storage: { bucket: null, prefix: 'projects/proj-1/' },
      palettes: ['unscoped-pkg', '@acme/shop'],
      servedPalettes: [],
      disabledDistributions: [],
      publicOrigin: null,
      createdAt: '',
      ready: true,
    };
    const resolved = providersFor(tpl, project);
    const shopStores = resolved.filter((r) => r.source === 'shop');
    expect(shopStores.map((r) => r.store)).toEqual(['private-code', 'public-code']);
    expect(shopStores[0].palettes).toEqual(['unscoped-pkg', '@acme/shop']);

    const rules = platformOriginRulesOf('origin', JSON.stringify(tpl));
    expect(rules).toHaveLength(5);
    expect(rules?.map((r) => r.slot)).toEqual(['content', 'personal', 'platform', 'content', 'personal']);
    expect(rules?.find((r) => r.slot === 'platform')).toMatchObject({
      slot: 'platform',
      storePrefix: 'https://r2.test/code-private/projects/platform/',
    });
    expect(rules?.filter((r) => r.provider === 'editor')).toEqual(expect.arrayContaining([
      expect.objectContaining({ slot: 'content', provider: 'editor', storePrefix: 'https://r2.test/code-private/projects/editor/' }),
      expect.objectContaining({ slot: 'personal', provider: 'editor', storePrefix: 'https://r2.test/code-private/projects/editor/' }),
    ]));
  });

  it('admits S3 percent-encoded ConnectorHandle sourceUrl values for scoped @mosetta/* modules in OriginSourcePolicies', async () => {
    const f = await authorityFixture(10_000, false);
    const integrity = 'sha256-' + btoa('c'.repeat(32));
    const apiPrivate: IStoreConnector = {
      name: 'api-private',
      store: 'private-code',
      intent: 'read',
      connector: {
        transport: 's3',
        endpoint: 'https://r2.test/',
        bucket: 'mosetta-stage-api',
        prefix: 'private/',
        credentials: { accessKeyId: 'ak', secretAccessKey: 'sk' },
      },
    };
    const handle = new ConnectorHandle(apiPrivate);
    const policies = new OriginSourcePolicies(() => f.sql, [
      { slot: 'platform', storePrefix: handle.urlFor(''), modulePattern: /^@mosetta\/api@[^/]+\/code\/server$/ },
    ]);
    const path = '@mosetta/api@0.0.18/code/code.server.mjs';
    const sourceUrl = handle.urlFor(path);
    expect(sourceUrl).toContain('%40mosetta/api%400.0.18/code/code.server.mjs');
    const bound = await policies.bind({
      moduleId: '@mosetta/api@0.0.18/code/server',
      source: { store: 'provider-private', path, integrity },
      endpoint: null,
      sourceUrl,
    }, 'platform');
    expect(bound?.slot).toBe('platform');
    expect(bound?.admission.sourceUrl).toBe(sourceUrl);
    await expect(policies.check(bound!)).resolves.toBeDefined();
  });
});
