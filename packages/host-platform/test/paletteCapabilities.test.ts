import { FactoryGate } from '@mosetta/server/factoryGate';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import type { IIdentityRequestCaller } from '@mosetta/identity';
import type { IStoreConnector } from '@mosetta/stores';
import { MemoryPaletteCapabilityStore } from '@mosetta/tenancy';
import type { IProjectRecord, IProjectRegistry } from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import type { ICallerOutboundProps } from '../src/host/callerOutbound';
import { hostExecutionOf } from '../src/host/hostExecution';
import { limitActionGrants, projectCapabilityAdmissionOf } from '../src/host/projectCapabilityAdmission';
import { handlePaletteCapabilities, PALETTE_CAPABILITIES_PATH, resolvePaletteHostGrants } from '../src/platform/paletteCapabilitiesHttp';
import type { IPaletteCapabilitiesHere } from '../src/platform/paletteCapabilitiesHttp';
import type { IPortablePlatformConfig } from '../src/wiring/platformWiringConfig';
import { PlatformRunnerPool } from '../src/wiring/platformWiringInternal';
import { projectPalettePorts } from '../src/wiring/platformWiringPalettes';
import { projectConfigFor } from '../src/wiring/platformWiringProject';
import { servePlatformProject } from '../src/wiring/platformWiringServe';
import type { IPlatformServeOptions } from '../src/wiring/platformWiringServe';

const name = '@acme/demo';
const project: IProjectRecord = {
  id: 'one', namespace: 'one', subdomain: 'one', createdAt: '', status: 'active', ready: true,
  mode: 'shared', storage: { bucket: null, prefix: '' },
};

const external = {
  id: 'demo', projectId: project.id, url: 'https://example.test/', label: null, createdAt: '',
  allowServerActions: true, enabled: true,
  pin: { palette: name, version: '1.2.0', integrity: 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' },
};

const target: IExecutionTarget = {
  moduleId: `${name}@1.2.0/stats/server`, source: { store: 'provider-private', path: 'stub.js' },
  endpoint: null, actionName: 'begin', capabilities: ['content.read'], optionalCapabilities: ['block.settings'],
};

const content: IStoreConnector = { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 'web', url: 'https://code.test/data/' } };

function anonymousPlatform(active: IProjectRecord) {
  const byId = vi.fn(() => Promise.resolve(active));
  const registry = { bySubdomain: () => Promise.resolve(project), byId } as unknown as IProjectRegistry;
  const platform: IPortablePlatformConfig = {
    projectsDomain: 'example.test', cabinetOrigin: null, platformDomain: null, registry,
    storeTemplate: [content], githubInstallations: {} as IPortablePlatformConfig['githubInstallations'],
    secrets: null, sessionSecret: null, authOrigin: null, editPages: [], loader: null,
    translator: null, githubApp: null, publicActions: null, api: null,
  };
  const gate = new FactoryGate(null, '');
  vi.spyOn(gate, 'fetch').mockImplementation(async (...[request, , , , , , , , execute]) => {
    const outcome = await execute?.(request, target);
    return outcome instanceof Response ? outcome : new Response('action executed');
  });
  const runnerPool = new PlatformRunnerPool(1);
  vi.spyOn(runnerPool, 'get').mockReturnValue(gate);
  const options: IPlatformServeOptions = {
    runnerPool, internalSecret: undefined,
    platformConfig: () => platform,
    sourcePolicies: () => undefined, contentSourcePolicy: () => undefined,
    personalPlatformRuntime: () => null, controlAuthority: () => undefined,
    previewConfig: () => ({} as never), previewReadConfig: () => ({} as never), resourceReadConfig: () => ({} as never),
    contentFetch: () => fetch, mediaAvailable: () => Promise.resolve(false),
    contentFor: () => ({ handle: vi.fn() }), siteIconFor: () => ({ handle: vi.fn() }),
    projectMemoryFor: () => ({ fetch: vi.fn() }), createMediaFetch: () => vi.fn(),
    createServiceCall: () => () => Promise.resolve(null),
  };
  return { byId, options };
}

describe('palette capability admission', () => {
  it('requires fresh re-consent as optional capabilities become required and applies revocation to old versions too', async () => {
    const policy = { source: 'host', palette: name, version: '1.1.0', required: [], revision: 1, granted: ['content.read'] } as const;
    let active: IProjectRecord = { ...project, paletteCapabilities: [policy] };
    const admit = projectCapabilityAdmissionOf(() => Promise.resolve(active));
    expect(await admit(target)).toMatchObject({ status: 403 });
    active = { ...project, paletteCapabilities: [{ ...policy, version: '1.2.0', revision: 2, required: ['content.read'] }] };
    expect(await admit(target)).toMatchObject({ evaluation: { needsStore: true, stripBlock: true } });
    active = { ...project, paletteCapabilities: [{ ...policy, version: '1.2.0', revision: 3, required: ['content.read'], granted: [] }] };
    expect(await admit({ ...target, moduleId: `${name}@1.1.0/stats/server` })).toMatchObject({ status: 403 });
  });

  it('requires source-qualified exact-version approval even without declared capabilities, and withholds implicit host grants', async () => {
    const externalTarget = { ...target, capabilities: [], optionalCapabilities: [], source: { ...target.source, provider: 'ext/demo' } };
    const policy = { source: 'ext/demo', palette: name, version: '1.2.0', revision: 1, required: [], granted: [] };
    let active: IProjectRecord = { ...project, externalTileHosts: [external] };
    const admit = projectCapabilityAdmissionOf(() => Promise.resolve(active));
    expect(await admit(externalTarget)).toMatchObject({ status: 403 });
    active = { ...active, paletteCapabilities: [policy] };
    const admission = await admit(externalTarget);
    expect(admission).not.toBeInstanceOf(Response);
    if (admission instanceof Response) return;
    const granted = limitActionGrants({ request: new Request('https://one.test'), database: () => 'db', secrets: () => 'secret' }, admission);
    expect(granted).toMatchObject({ database: null, secrets: null, callerOutbound: null, stripBlock: true });
    expect(await admit({ ...externalTarget, moduleId: `${name}@1.1.0/stats/server` })).toMatchObject({ status: 403 });
    expect(await admit({ ...externalTarget, capabilities: undefined })).toMatchObject({ status: 403 });
  });

  it('restricts an external content grant to the content provider in read mode', async () => {
    const policy = { source: 'ext/demo', palette: name, version: '1.2.0', revision: 1, required: ['content.read'], granted: ['content.read'] } as const;
    const active: IProjectRecord = { ...project, externalTileHosts: [external], paletteCapabilities: [policy] };
    const admit = projectCapabilityAdmissionOf(() => Promise.resolve(active));
    const admission = await admit({ ...target, source: { ...target.source, provider: 'ext/demo' } });
    expect(admission).not.toBeInstanceOf(Response);
    if (admission instanceof Response) return;
    const request = new Request('https://one.test');
    const store = vi.fn(() => 'held');
    const granted = limitActionGrants({ request, store }, admission);
    if (granted instanceof Response) return;
    expect(granted.store?.({ provider: { ...content, store: 'media' }, mode: 'read-write' }, request, 'action')).toBeNull();
    expect(granted.store?.({ provider: content, mode: 'read-write' }, request, 'action')).toBe('held');
    expect(store).toHaveBeenCalledExactlyOnceWith({ provider: content, mode: 'read' }, request, 'action', undefined);
  });

  it('checks the strong project record if an anonymous public route resolves to an action', async () => {
    const policy = { source: 'host', palette: name, version: '1.2.0', revision: 2, required: ['content.read'], granted: [] } as const;
    const { byId, options } = anonymousPlatform({ ...project, paletteCapabilities: [policy] });
    const response = await servePlatformProject(new Request('https://one.example.test/registered-address'), options);
    expect(byId).toHaveBeenCalledExactlyOnceWith(project.id);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'FORBIDDEN', capability: 'content.read' } });
  });

  it('scopes an external outbound callback to actions in its own pinned release', async () => {
    const caller = { current: { projectId: project.id, may: [{ projectId: project.id, permission: '*', scopeId: '*' }] } } as IIdentityRequestCaller;
    const callback = vi.fn((_props: { props: ICallerOutboundProps }) => ({ fetch: () => Promise.resolve(new Response()) }));
    const bind = vi.fn(() => Promise.resolve(null));
    const execute = hostExecutionOf({
      callbackCaller: () => Promise.resolve(caller),
      delegate: () => Promise.resolve({ accessToken: 'one.two.three', expiresAt: 1 }),
    }, {
      projectId: project.id,
      siteCode: { api: 'https://api.example.test', palette: 'one' },
      contentSourcePolicy: { bind },
    }, { exports: { CallerOutbound: callback } });
    await execute(new Request('https://one.example.test/callback'), {
      ...target, source: { ...target.source, provider: 'ext/demo' }, capabilities: ['host.outbound'],
    });
    expect(bind).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledExactlyOnceWith({ props: expect.objectContaining({ destinations: [{
      origin: 'https://one.example.test', paths: [{ path: `/api/server-action/${name}@1.2.0/`, methods: ['POST'], prefix: true }],
    }] }) });
  });
});

describe('palette capability HTTP configuration', () => {
  it('requires owner confirmation and lets an owner review and intentionally withhold a required grant', async () => {
    const release = { source: 'ext/demo', palette: name, version: '1.2.0', tiles: [], actions: [
      { moduleId: target.moduleId, name: 'begin', required: ['content.read'], optional: ['block.settings'] },
    ] } as const;
    const store = new MemoryPaletteCapabilityStore(() => true);
    const here: IPaletteCapabilitiesHere = {
      offers: () => Promise.resolve(release),
      policy: () => store.listSync(project.id)[0],
      external: () => external,
      put: (selection, revision) => store.put(project.id, selection, revision),
    };
    const url = `https://one.test${PALETTE_CAPABILITIES_PATH}?palette=${encodeURIComponent(name)}&version=1.2.0`;
    const initial = await handlePaletteCapabilities(new Request(url), here, false);
    expect(await initial.json()).toMatchObject({ owner: false, revision: 0, capabilities: expect.arrayContaining([
      { name: 'content.read', required: true, granted: false, needsConsent: true },
    ]) });
    const write = () => new Request(url, { method: 'PATCH', body: JSON.stringify({ revision: 0, granted: ['block.settings'] }) });
    expect((await handlePaletteCapabilities(write(), here, false)).status).toBe(403);
    const saved = await handlePaletteCapabilities(write(), here, true);
    expect(await saved.json()).toMatchObject({ owner: true, revision: 1, capabilities: expect.arrayContaining([
      { name: 'content.read', required: true, granted: false, needsConsent: false },
      { name: 'block.settings', required: false, granted: true, needsConsent: false },
    ]) });
    expect((await handlePaletteCapabilities(write(), here, true)).status).toBe(409);
  });

  it('sends invalidation through the shared project cache port only for a committed revision', async () => {
    const { options } = anonymousPlatform(project);
    const store = new MemoryPaletteCapabilityStore(() => true);
    const base = options.platformConfig();
    const invalidate = vi.fn();
    const platform = {
      ...base, registry: { paletteCapabilities: store } as unknown as IProjectRegistry, invalidatePublicProject: invalidate,
    };
    const { paletteCapabilities } = projectPalettePorts(platform, project, { providers: [content], codeBase: 'https://code.test/' });
    const reviewed = { source: 'host', palette: name, version: '1.2.0', required: [], granted: [] };
    expect(await paletteCapabilities.put(reviewed, 0)).toMatchObject({ revision: 1 });
    expect(await paletteCapabilities.put(reviewed, 0)).toBeNull();
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(project.subdomain);
  });

  it('reports truthful read-only hostGrants distinguishing own/same-instance palettes from external ext/* without extra SQL', async () => {
    expect(resolvePaletteHostGrants('host', { database: true, secrets: true, telemetry: true, contentWrite: true }))
      .toEqual({ database: true, secrets: true, telemetry: true, contentWrite: true });
    expect(resolvePaletteHostGrants('media', { database: true, secrets: true, telemetry: false, contentWrite: true }))
      .toEqual({ database: true, secrets: true, telemetry: false, contentWrite: true });
    expect(resolvePaletteHostGrants('ext/demo', { database: true, secrets: true, telemetry: true, contentWrite: true }))
      .toEqual({ database: false, secrets: false, telemetry: true, contentWrite: false });
    expect(resolvePaletteHostGrants('host')).toEqual({ database: false, secrets: false, telemetry: false, contentWrite: false });

    const { options } = anonymousPlatform(project);
    const base = options.platformConfig();
    const sqlSpy = vi.fn();
    const platform: IPortablePlatformConfig = {
      ...base,
      registry: { byId: sqlSpy, bySubdomain: sqlSpy } as unknown as IProjectRegistry,
      secrets: {} as IPortablePlatformConfig['secrets'],
      telemetry: { sink: { emit: vi.fn() } },
    };
    const config = projectConfigFor(platform, project, 'one.example.test', new Map(), {
      databaseGrant: () => () => null,
    });
    const hostRelease = { source: 'host', palette: name, version: '1.2.0', tiles: [], actions: [], slots: [], points: [] };
    const sameInstanceRelease = { source: 'ext/same-instance:media', palette: '@mosetta/media-library', version: '1.0.0', tiles: [], actions: [], slots: [], points: [] };
    const externalRelease = { source: 'ext/demo', palette: name, version: '1.2.0', tiles: [], actions: [], slots: [], points: [] };

    expect(config.paletteCapabilities?.hostGrants?.(hostRelease)).toEqual({
      database: true, secrets: true, telemetry: true, contentWrite: true,
    });
    expect(config.paletteCapabilities?.hostGrants?.(sameInstanceRelease)).toEqual({
      database: true, secrets: true, telemetry: true, contentWrite: true,
    });
    expect(config.paletteCapabilities?.hostGrants?.(externalRelease)).toEqual({
      database: false, secrets: false, telemetry: true, contentWrite: false,
    });

    const url = `https://one.test${PALETTE_CAPABILITIES_PATH}?palette=${encodeURIComponent(name)}&version=1.2.0`;
    const hostPort: IPaletteCapabilitiesHere = {
      offers: () => Promise.resolve(hostRelease),
      policy: () => undefined,
      external: () => undefined,
      hostGrants: (release) => config.paletteCapabilities!.hostGrants!(release),
      put: () => Promise.resolve(null),
    };
    const hostBody = await (await handlePaletteCapabilities(new Request(url), hostPort, true)).json() as { hostGrants: unknown };
    expect(hostBody.hostGrants).toEqual({ database: true, secrets: true, telemetry: true, contentWrite: true });

    const extPort: IPaletteCapabilitiesHere = {
      offers: () => Promise.resolve(externalRelease),
      policy: () => undefined,
      external: () => external,
      hostGrants: (release) => config.paletteCapabilities!.hostGrants!(release),
      put: () => Promise.resolve(null),
    };
    const extBody = await (await handlePaletteCapabilities(new Request(url), extPort, true)).json() as { hostGrants: unknown };
    expect(extBody.hostGrants).toEqual({ database: false, secrets: false, telemetry: true, contentWrite: false });
    expect(sqlSpy).not.toHaveBeenCalled();
  });
});

describe('delegated administration', () => {
  const admin: IExecutionTarget = { ...target, capabilities: ['admin.api'], optionalCapabilities: [] };
  const editor = { ...admin, moduleId: '@mosetta/editor@1.2.0/content/server' };
  const policy = { source: 'host', palette: name, version: '1.2.0', required: ['admin.api'], granted: ['admin.api'], revision: 1 } as const;

  it('requires explicit consent for the exact release of another palette and applies revocation to built-ins', async () => {
    const admit = projectCapabilityAdmissionOf(() => Promise.resolve(project));
    expect(await admit(admin)).toMatchObject({ status: 403 });
    expect(await admit(editor)).toMatchObject({ evaluation: { needsOutbound: true } });
    expect(await admit({ ...editor, source: { ...editor.source, provider: 'ext/demo' } })).toMatchObject({ status: 403 });
    const approved = projectCapabilityAdmissionOf(() => Promise.resolve({ ...project, paletteCapabilities: [policy] }));
    expect(await approved(admin)).toMatchObject({ evaluation: { needsOutbound: true } });
    expect(await approved({ ...admin, moduleId: name + '@1.2.1/stats/server' })).toMatchObject({ status: 403 });
    const revoked = projectCapabilityAdmissionOf(() => Promise.resolve({
      ...project, paletteCapabilities: [{ ...policy, palette: '@mosetta/editor', granted: [] }],
    }));
    expect(await revoked(editor)).toMatchObject({ status: 403 });
    expect(await revoked({ ...editor, actionName: 'listPages', capabilities: ['admin.api', 'content.read'] })).toMatchObject({ status: 403 });
  });

  it('never promotes an optional request or a platform action with a missing declaration', async () => {
    const admit = projectCapabilityAdmissionOf(() => Promise.resolve(project));
    expect(await admit({ ...editor, capabilities: [], optionalCapabilities: ['admin.api'] })).toMatchObject({ status: 403 });
    expect(await admit({ ...admin, moduleId: '@mosetta/platform@1.0.0/projects/server', capabilities: [] })).toMatchObject({ status: 403 });
    expect(await admit({ ...editor, actionName: 'listPages', capabilities: ['content.read', 'admin.api'] }))
      .toMatchObject({ evaluation: { needsStore: true, needsOutbound: false } });
  });
});
