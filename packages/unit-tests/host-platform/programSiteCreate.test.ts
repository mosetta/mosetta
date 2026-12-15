import { describe, expect, it } from 'vitest';
import { contentBlobOf, MANIFEST_PATH } from '../../content/src/content';
import type { ISiteManifest } from '../../content/src/content';
import { WorkbenchScaffold } from '../../scaffold/src/scaffold';
import { SqlResourceOwnership } from '../../tenancy/src/resources/sqlOwnership';
import { threeTierResponseFor } from '../catalogFixture';
import {
  CurrentProjectAccess,
  GrantCeilings,
  IdentityAuthorizationCodes,
  IdentityAuthorizationRequests,
  IdentityAuthorizationService,
  IdentityOAuthClients,
  IdentitySessionManager,
  MemoryIdentityAuthorizationRequests,
  MemoryIdentityCodes,
} from '../../identity/src/identity';
import { AccessPolicy } from '../../identity/src/authorization';
import { PLATFORM_CONTROL_ORIGIN } from '../../server-action/src/server/platform';
import {
  ACCOUNT_PROJECT_ID,
  ACCOUNT_SITE_CREATE_PERMISSION,
  SqlIdentitySessions,
  SqlProjectCreations,
} from '../../tenancy/src/tenancy';
import {
  RegistryIdentityConsent,
  RegistryProjectAuthorization,
} from '../../host-platform/src/host-platform';
import { PlatformControl, PortableRootProjectCreation } from '../../host-platform/src/authorities';
import { portablePlatformRuntimeOf } from '../../host-platform/src/orchestrators/platformRuntime';
import { portableProjectAuthorizationSourceOf } from '../../host-platform/src/wiring/platformWiring';
import { creationFixture } from '../platform/platformCreationFixture';

async function createProgramSiteFixture(options: { readonly withSiteCreate: boolean }) {
  const f = await creationFixture(false);
  await f.template();

  // Create a dedicated cabinet project so portablePlatformRuntimeOf has a distinct hostProjectId.
  const cabinetMade = await f.registry.create({ subdomain: 'cab-host', owner: f.person, mode: 'dedicated' });
  if (!cabinetMade.ok) throw new Error('cabinet fixture');
  const cabinetId = cabinetMade.project.id;
  f.db.prepare('UPDATE projects SET status = ?, ready = 1 WHERE id = ?').run('active', cabinetId);
  await f.catalogue.bindSource(cabinetId, (await f.catalogue.source(cabinetId)).sourceGeneration, 'b'.repeat(64));

  const sessions = new SqlIdentitySessions(f.sql);
  const manager = new IdentitySessionManager(f.policy, f.keys, sessions);
  const ceiling = options.withSiteCreate
    ? [{ projectId: ACCOUNT_PROJECT_ID, permission: ACCOUNT_SITE_CREATE_PERMISSION, scopeId: '*' }]
    : [{ projectId: f.projectId, permission: 'content.read', scopeId: 'common' }];
  const programTokens = await manager.open({
    personId: f.person.id,
    kind: 'program',
    label: options.withSiteCreate ? 'CLI with site.create' : 'Scoped MCP agent',
    grant: { id: crypto.randomUUID(), ceiling },
  });
  const programProof = await f.verifier.verify(programTokens.accessToken);

  const runtime = await portablePlatformRuntimeOf(
    {
      credential: programTokens.accessToken,
      expiresAtMs: programProof.expiresAt * 1000,
      projectId: cabinetId,
      personId: f.person.id,
      sessionId: programProof.sessionId,
      tokenId: programProof.tokenId,
      admission: f.bound.admission,
      sourcePolicy: f.bound,
    },
    {
      database: f.sql,
      verifier: f.verifier,
      ttlMs: 0,
      providers: f.runtime.providers,
      permissions: f.runtime.permissions,
      internalDatabase: (id) => f.runtime.internal.PROJECT_INTERNAL_DATABASE.get(id),
      sourcePolicy: f.policies,
      fetch: f.runtime.fetch,
      cabinetProjectId: cabinetId,
      provisioning: {
        registry: f.registry,
        templateSubdomain: 'project',
        projectsDomain: 'projects.test',
        platformDomain: 'platform.test',
        newcomerLimit: 2,
        supportsRetirement: true,
        contentOf: () => {
          throw new Error('unexpected contentOf');
        },
        distributions: () => Promise.resolve([]),
      },
      setting: () => Promise.resolve(null),
      creation: () => ({
        database: f.sql,
        verifier: f.verifier,
        ttlMs: 0,
        providers: f.runtime.providers,
        permissions: f.runtime.permissions,
        internalDatabase: (id) => f.runtime.internal.PROJECT_INTERNAL_DATABASE.get(id),
        sourcePolicy: f.policies,
        fetch: f.runtime.fetch,
        templateEntities: f.runtime.templateEntities,
        templateSubdomain: f.runtime.templateSubdomain,
        configurationId: f.runtime.configurationId,
        storageBucket: f.runtime.storageBucket,
        newcomerLimit: 2,
        schemas: f.runtime.schemas,
        internalMigrations: [],
        createMediaBinding: async (project) => {
          const physical = {
            projectId: project.id,
            profileId: f.runtime.mediaProfile.id,
            endpoint: f.runtime.mediaProfile.endpoint,
            privateBucket: f.runtime.mediaProfile.privateBucket,
            privatePrefix: project.storage.prefix,
            publicBucket: f.runtime.mediaProfile.publicBucket,
            publicPrefix: project.storage.prefix,
            publicBase: f.runtime.mediaProfile.publicBase + project.storage.prefix,
          };
          const { mediaStorageFingerprint } = await import('../../tenancy/src/tenancy');
          return { ...physical, bindingId: crypto.randomUUID(), physicalFingerprint: await mediaStorageFingerprint(physical) };
        },
        assertPublishedMedia: () => Promise.resolve(),
      }),
      removeProject: () => Promise.resolve(),
    },
  );

  const control = new PlatformControl(runtime);
  const post = (pathname: string, body: Record<string, unknown>) => control.fetch(
    new Request(`${PLATFORM_CONTROL_ORIGIN}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

  return { f, cabinetId, sessions, manager, programTokens, programProof, control, post };
}

describe('OAuth program site.create consent and atomic ceiling extension', () => {
  it('offers Account site.create only for global resources and allows a zero-site human to approve OAuth consent', async () => {
    const f = await creationFixture(false);
    const newcomer = await f.registry.signIn({ issuer: 'https://oidc.test', subject: 'newcomer-sub', login: 'Newcomer' });
    const pendingUser = await f.registry.signIn({ issuer: 'https://oidc.test', subject: 'pending-sub', login: 'Pending' });
    f.db.prepare('UPDATE identities SET subject = NULL WHERE user_id = ?').run(pendingUser.id);

    const authzBinding = portableProjectAuthorizationSourceOf({
      database: () => f.sql,
      platform: () => ({
        registry: f.registry,
        storeTemplate: [],
        projectsDomain: 'projects.test',
        platformDomain: 'platform.test',
        cabinetOrigin: 'https://platform.platform.test',
      }),
    });

    // Global resources show Account -> Create sites even when the user has 0 sites.
    const globalTemplates = await authzBinding.consentTemplates(newcomer.id, 'https://platform.platform.test');
    expect(globalTemplates).toEqual([
      {
        id: JSON.stringify([ACCOUNT_PROJECT_ID, 'site-create']),
        name: 'Create sites',
        projectId: ACCOUNT_PROJECT_ID,
        projectName: 'Account',
        may: [{ projectId: ACCOUNT_PROJECT_ID, permission: ACCOUNT_SITE_CREATE_PERMISSION, scopeId: '*' }],
      },
    ]);
    expect(await authzBinding.consentTemplates(newcomer.id, 'https://api.platform.test/mcp')).toEqual(globalTemplates);
    expect(await authzBinding.consentTemplates(newcomer.id)).toEqual(globalTemplates);

    // Site-scoped resources NEVER expose Account -> site.create.
    expect(await authzBinding.consentTemplates(newcomer.id, 'https://project.projects.test/mcp')).toEqual([]);
    const ownerConsent = new RegistryIdentityConsent(
      f.registry,
      f.runtime.providers,
      f.runtime.permissions,
      { projectsDomain: 'projects.test', platformDomain: 'platform.test', cabinetOrigin: 'https://platform.platform.test' },
      { isHuman: () => Promise.resolve(true) },
    );
    const ownerSiteScoped = await ownerConsent.templates(f.person.id, 'https://project.projects.test/mcp');
    expect(ownerSiteScoped.length).toBeGreaterThan(0);
    expect(ownerSiteScoped.some((one) => one.projectId === ACCOUNT_PROJECT_ID)).toBe(false);

    // Unverified (non-human) user gets no Account -> site.create template.
    expect(await authzBinding.consentTemplates(pendingUser.id, 'https://platform.platform.test')).toEqual([]);

    // Full Layer 2 IdentityAuthorizationService approves site.create for the zero-site human with 0 Layer 2 changes.
    const sessions = new SqlIdentitySessions(f.sql);
    const manager = new IdentitySessionManager(f.policy, f.keys, sessions);
    const newcomerSession = await manager.open({ personId: newcomer.id, kind: 'session', label: 'Browser' });
    const cliClient = {
      id: 'mosetta-cli',
      name: 'Mosetta CLI',
      redirectUris: ['https://auth.platform.test/device/complete'],
      grantTypes: ['authorization_code', 'refresh_token'] as const,
      tokenAuthMethod: 'none' as const,
      createdAt: 1,
    };
    const clients = new IdentityOAuthClients({
      read: (id) => Promise.resolve(id === cliClient.id ? cliClient : null),
      create: () => Promise.resolve(),
    });
    const codes = new IdentityAuthorizationCodes(new MemoryIdentityCodes());
    const requests = new IdentityAuthorizationRequests(new MemoryIdentityAuthorizationRequests());
    const current = new CurrentProjectAccess(
      sessions,
      sessions,
      { read: (personId, projectId, fresh) => authzBinding.snapshot(personId, projectId, fresh) },
      Date.now,
      0,
    );
    const service = new IdentityAuthorizationService(
      f.verifier,
      new (await import('../../identity/src/identity')).CurrentIdentity(sessions, sessions),
      requests,
      clients,
      codes,
      current,
      {
        templates: (personId, resource) => authzBinding.consentTemplates(personId, resource),
        browser: (origin, projectId) => authzBinding.browserOrigin(origin, projectId),
      },
    );

    const req = await service.programRequest({
      clientId: 'mosetta-cli',
      redirectUri: 'https://auth.platform.test/device/complete',
      challenge: 'a'.repeat(43),
      state: 'state-1',
      resource: 'https://platform.platform.test',
    });
    const shown = await service.view(req.nonce, newcomerSession.accessToken);
    expect(shown.view?.templates).toHaveLength(1);
    const redirectUrl = await service.approve(req.nonce, newcomerSession.accessToken, [shown.view!.templates[0].id]);
    const issuedCode = new URL(redirectUrl).searchParams.get('code');
    expect(issuedCode).toBeTruthy();

    // Direct RegistryIdentityConsent / RegistryProjectAuthorization without accountCreate stays unchanged.
    const plainConsent = new RegistryIdentityConsent(f.registry, f.runtime.providers, f.runtime.permissions, {
      projectsDomain: 'projects.test',
      platformDomain: 'platform.test',
      cabinetOrigin: 'https://platform.platform.test',
    });
    expect(await plainConsent.templates(newcomer.id)).toEqual([]);
    const plainAuthz = new RegistryProjectAuthorization(f.registry, f.runtime.providers, f.runtime.permissions);
    await expect(plainAuthz.read(newcomer.id, ACCOUNT_PROJECT_ID, true)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });

  it('rejects /create and hides quota when a program token does not hold site.create', async () => {
    const { post } = await createProgramSiteFixture({ withSiteCreate: false });
    const createRes = await post('/create', { requestId: crypto.randomUUID(), subdomain: 'blocked-site' });
    expect(createRes.status).toBe(403);
    expect(await createRes.json()).toEqual({ error: { code: 'FORBIDDEN' } });

    const accountRes = await post('/account', {});
    expect(accountRes.status).toBe(200);
    const account = await accountRes.json() as { owned: number; limit: number; projects: { subdomain: string }[] };
    expect(account.owned).toBe(0);
    expect(account.projects.map((p) => p.subdomain)).toEqual(['project']);
  });

  it('creates a site with a site.create program token, atomically appends non-remove allowances, enforces isolation/revocation, and rejects delegated/move-in', async () => {
    const { f, sessions, programTokens, programProof, post } = await createProgramSiteFixture({ withSiteCreate: true });

    // /account exposes quota for site.create tokens, while hiding pre-existing non-consented projects.
    const beforeAccount = await post('/account', {});
    expect(beforeAccount.status).toBe(200);
    const beforeData = await beforeAccount.json() as { owned: number; limit: number; projects: { subdomain: string }[] };
    expect(beforeData.limit).toBe(4);
    expect(beforeData.owned).toBe(2); // existing `project` + `cabinet`
    expect(beforeData.projects).toEqual([]);

    // /create succeeds and returns the created site.
    const createdRes = await post('/create', { requestId: crypto.randomUUID(), subdomain: 'cli-made' });
    expect(createdRes.status).toBe(200);
    const created = await createdRes.json() as { id: string; subdomain: string; host: string };
    expect(created.subdomain).toBe('cli-made');
    expect(created.host).toBe('cli-made.projects.test');

    // Stored grant ceiling now includes cli-made allowances (without site.remove), still keeps site.create, and NEVER includes pre-existing `project`.
    const updatedGrant = await sessions.grant(programProof.grantId!);
    expect(updatedGrant).not.toBeNull();
    expect(GrantCeilings.parse(updatedGrant!.ceiling)).not.toBeNull();
    const createdAllowances = updatedGrant!.ceiling.filter((one) => one.projectId === created.id);
    expect(createdAllowances).toContainEqual({ projectId: created.id, permission: 'code.release', scopeId: '*' });
    expect(createdAllowances).toContainEqual({ projectId: created.id, permission: 'secrets.manage', scopeId: '*' });
    expect(createdAllowances).toContainEqual({ projectId: created.id, permission: 'content.edit', scopeId: 'common' });
    expect(createdAllowances).toContainEqual({ projectId: created.id, permission: 'content.publish', scopeId: 'common' });
    expect(createdAllowances.some((one) => one.permission === 'site.remove')).toBe(false);
    expect(updatedGrant!.ceiling.some((one) => one.projectId === f.projectId)).toBe(false);

    // CurrentProjectAccess immediately authorizes code/content/secrets on cli-made, denies site.remove, and denies pre-existing `project`.
    const authzSource = new RegistryProjectAuthorization(f.registry, f.runtime.providers, f.runtime.permissions);
    const currentAccess = new CurrentProjectAccess(sessions, sessions, authzSource, Date.now, 0);
    const createdAccess = await currentAccess.read(programProof, created.id, { fresh: true });
    const createdPolicy = new AccessPolicy(created.id, createdAccess.scopeIds);
    expect(createdPolicy.can(createdAccess, 'code.release', '*')).toBe(true);
    expect(createdPolicy.can(createdAccess, 'secrets.manage', '*')).toBe(true);
    expect(createdPolicy.can(createdAccess, 'content.edit', 'common')).toBe(true);
    expect(createdPolicy.can(createdAccess, 'site.remove', '*')).toBe(false);

    const existingAccess = await currentAccess.read(programProof, f.projectId, { fresh: true });
    expect(existingAccess.may).toEqual([]);

    // /account now lists cli-made (with removable: false) and still hides pre-existing `project`.
    const afterAccount = await post('/account', {});
    expect(afterAccount.status).toBe(200);
    const afterData = await afterAccount.json() as { owned: number; limit: number; projects: { subdomain: string; removable: boolean }[] };
    expect(afterData.owned).toBe(3);
    expect(afterData.projects.map((p) => ({ subdomain: p.subdomain, removable: p.removable }))).toEqual([
      { subdomain: 'cli-made', removable: false },
    ]);

    // Session-only routes (/move-in, /github/status, /start/scout) remain strictly forbidden for program tokens.
    expect((await post('/move-in', { requestId: crypto.randomUUID(), subdomain: 'no-move', onboarding: { about: 'hi' } })).status).toBe(403);
    expect((await post('/github/status', {})).status).toBe(403);
    expect((await post('/start/scout', { url: 'https://example.com' })).status).toBe(403);

    // Delegated proof derived from a site.create program grant is rejected by SqlProjectCreations.
    const delegatedProof = { ...programProof, kind: 'delegated' as const };
    const delegatedLedger = new SqlProjectCreations(
      f.sql,
      { authorize: () => Promise.resolve({ proof: delegatedProof, sourcePolicy: f.bound.seal }), io: (op) => op() },
      { allowProgramSiteCreate: true },
    );
    await expect(delegatedLedger.quota(4)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // PortableRootProjectCreation without allowProgramSiteCreate still rejects program tokens.
    const strictCreation = new PortableRootProjectCreation(programTokens.accessToken, f.bound, {
      ...f.runtime,
      internalDatabase: (id) => f.runtime.internal.PROJECT_INTERNAL_DATABASE.get(id),
      internalMigrations: [],
      createMediaBinding: () => Promise.reject(new Error('unexpected')),
      assertPublishedMedia: () => Promise.resolve(),
    });
    await expect(strictCreation.create({ requestId: crypto.randomUUID(), subdomain: 'strict-no' })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Revoking the program grant immediately blocks both future /create calls and access to cli-made.
    await sessions.revokeGrant(programProof.grantId!, f.person.id, Math.floor(Date.now() / 1000));
    expect((await post('/create', { requestId: crypto.randomUUID(), subdomain: 'after-revoke' })).status).toBe(401);
    await expect(currentAccess.read(programProof, created.id, { fresh: true })).rejects.toMatchObject({ code: 'INVALID_PASS' });
  });
});

describe('stock platform Workbench bootstrap', () => {
  it('creates the same protected Workbench declaration as dev from the authenticated editor route', async () => {
    const f = await creationFixture();
    const version = '2.1.0';
    const expected = new WorkbenchScaffold().buildPageDeclaration(version);
    const editor = { id: 'editor', reference: `@mosetta/editor@${version}/page`, pattern: '/workbench/{kind}/{name}', children: [] };
    const pages = [expected, { name: 'workbenchEditor', document: editor }];
    await new SqlResourceOwnership(f.sql).seed(pages.map(({ name }) => ({
      projectId: f.projectId, resourceId: name, incarnation: name + '-1', kind: 'pages' as const,
      lookupKey: 'pages/' + name, scopeId: 'common', accessVersion: 1,
    })));
    const manifest = f.templateManifest();
    const routes = pages.map(({ name, document }) => {
      const blob = contentBlobOf(document);
      f.objects.set(`bucket/${f.projectId}/${blob.key}`, { body: blob.json, etag: '"editor"' });
      return { pattern: document.pattern, name, rev: 1, blob: blob.key };
    });
    f.objects.set(`bucket/${f.projectId}/${MANIFEST_PATH}`, {
      body: JSON.stringify({ ...manifest, routes: [...manifest.routes, ...routes] }),
      etag: '"template"',
    });
    const descriptors = [
      { id: 'project@1.0.0/Page/component', reference: { namespace: 'project', version: '1.0.0', name: 'Page', type: 'component' } },
      ...['page', 'hostFallback', 'workbenchHome'].map((name) => ({
        id: `@mosetta/editor@${version}/${name}/component`,
        reference: { namespace: '@mosetta/editor', version, name, type: 'component' },
      })),
    ];
    const creation = new PortableRootProjectCreation(f.tokens.accessToken, f.bound, {
      ...f.runtime, configurationId: 'mosetta-template-v1',
      templateEntities: [
        ...f.runtime.templateEntities,
        { kind: 'pages', name: 'workbench', locked: true },
        { kind: 'pages', name: 'workbenchEditor', locked: true },
      ],
      fetch: (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === 'code.test') return Promise.resolve(threeTierResponseFor(url.pathname, descriptors));
        return f.runtime.fetch(request);
      },
    });
    const created = await creation.create({ requestId: 'shared-base-workbench', subdomain: 'sharedbase' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.code);
    const projectId = created.receipt.projectId;
    const prefix = `bucket/projects/${projectId}/`;
    const published = JSON.parse(f.objects.get(prefix + MANIFEST_PATH)!.body) as ISiteManifest;
    expect(published.routes).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'home', pattern: '/' }),
      expect.objectContaining({ name: 'workbenchEditor', pattern: editor.pattern }),
      expect.objectContaining({ name: expected.name, pattern: expected.document.pattern }),
    ]));
    expect(published.prefabs).toHaveProperty('banner');
    const base = published.routes.find((route) => route.name === 'workbench')!;
    expect(JSON.parse(f.objects.get(prefix + base.blob)!.body)).toEqual(expected.document);
    expect(f.db.prepare('SELECT locked, palette_origin_json FROM project_content_entities WHERE project_id = ? AND name = ?')
      .get(projectId, base.name)).toEqual({ locked: 1, palette_origin_json: JSON.stringify({ palette: '@mosetta/editor', version, entry: base.name }) });
  });
});
