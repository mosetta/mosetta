import { MOSETTA_RELEASE_CATALOG } from '../palettes/externalCatalog';
import { ConnectorHandle } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectRecord } from '@mosetta/tenancy';
import { requiresPaletteConsent } from '../host/paletteMcp';
import { externalReadStore, readExternalManifest } from '../palettes/externalCodeStore';
import { installedPaletteOffersOf, paletteReleaseOffersOf } from '../palettes/paletteReleaseOffers';
import { readPaletteServerVersions } from '../palettes/paletteServerVersions';
import {
  parseSameInstanceHostId,
  resolveSameInstanceCapabilitySource,
  resolveSameInstancePaletteOwner,
  sameInstanceHostRecordOf,
  sameInstanceProjectsOriginOf,
} from '../palettes/sameInstancePalette';
import { canonicalPaletteOwnerOf } from '../palettes/systemPaletteOwners';
import type { TTrustedServiceSources } from '../palettes/systemPaletteOwners';
import { providersFor } from '../platform/provisioning';
import type { IExternalTileHostsHere } from '../platform/externalTileHostsHttp';
import { resolvePaletteHostGrants } from '../platform/paletteCapabilitiesHttp';
import type { IPaletteCapabilitiesHere, IPaletteHostGrants } from '../platform/paletteCapabilitiesHttp';
import type { IPaletteExtensionsHere } from '../platform/paletteExtensionsHttp';
import type { IPaletteServerVersionsHere } from '../platform/paletteServerVersionsHttp';
import type { IPortablePlatformConfig } from './platformWiringConfig';

const SAME_INSTANCE_PRIVATE_RE = /^([^/]+)\/private\/(.*)$/i;
const PUBLIC_SYSTEM_PALETTE_OWNERS: ReadonlySet<string> = new Set([
  'media',
  'experiments',
  'telemetry',
  'forge',
  'ui-kit',
  'blog-kit',
  'i18n-kit',
]);
const BLOCKED_PRIVATE_CATALOG_OWNERS: ReadonlySet<string> = new Set([
  'platform',
  'editor',
  'api',
  'landing',
  'docs',
  'assistant',
]);

function hasPrivatePathSegment(pathname: string): boolean {
  return pathname.split('/').some((segment) => segment.toLowerCase() === 'private');
}

function allowedPrivateCatalogOwnersOf(trustedServiceSources?: TTrustedServiceSources): ReadonlySet<string> {
  if (!trustedServiceSources) return PUBLIC_SYSTEM_PALETTE_OWNERS;
  const allowed = new Set(PUBLIC_SYSTEM_PALETTE_OWNERS);
  for (const [palette, sources] of trustedServiceSources) {
    const canonical = canonicalPaletteOwnerOf(palette);
    if (!canonical || !PUBLIC_SYSTEM_PALETTE_OWNERS.has(canonical)) continue;
    for (const source of sources) {
      if (!source || source === 'host' || source.startsWith('ext/') || BLOCKED_PRIVATE_CATALOG_OWNERS.has(source)) continue;
      allowed.add(source);
    }
  }
  return allowed;
}

function isUnsafePrivateKey(key: string): boolean {
  return !key || key.includes('..') || key.startsWith('/') || key.includes('\\') || /%2e|%2f/i.test(key);
}

function sameInstancePrivateFetchOf(input: {
  readonly codeBase: string;
  readonly storeTemplate?: readonly unknown[];
  readonly baseFetch?: typeof fetch;
  readonly trustedServiceSources?: TTrustedServiceSources;
}): typeof fetch | undefined {
  const { codeBase, storeTemplate, baseFetch, trustedServiceSources } = input;
  if (!codeBase.startsWith('https://')) return baseFetch;
  const parsedBase = new URL(codeBase.endsWith('/') ? codeBase : `${codeBase}/`);
  if (!parsedBase.pathname.startsWith('/projects/')) return baseFetch;
  const projectsOrigin = new URL('/projects/', parsedBase).href;
  const allowedOwners = allowedPrivateCatalogOwnersOf(trustedServiceSources);
  const fallback = (baseFetch ?? fetch).bind(globalThis);
  return (req, init) => {
    const rawUrl = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
    if (!rawUrl.startsWith(projectsOrigin)) return fallback(req, init);
    const match = SAME_INSTANCE_PRIVATE_RE.exec(rawUrl.slice(projectsOrigin.length));
    if (!match) return fallback(req, init);
    const [, owner, key] = match;
    if (!allowedOwners.has(owner) || isUnsafePrivateKey(key)) {
      return Promise.resolve(new Response(null, { status: 403 }));
    }
    if (!storeTemplate) return fallback(req, init);
    const probe: IProjectRecord = {
      id: `private-catalog-${owner}`, subdomain: owner, namespace: owner, status: 'active', mode: 'shared',
      storage: { bucket: null, prefix: `projects/${owner}/` }, palettes: [owner], paletteOwners: { [owner]: owner },
      servedPalettes: [], disabledDistributions: [], publicOrigin: null, createdAt: '', ready: true,
    };
    const privateStore = providersFor(storeTemplate, probe).find((p) => p.store === 'private-code' && p.source === owner);
    return privateStore ? new ConnectorHandle(privateStore, fallback).get(key) : fallback(req, init);
  };
}

function trustedCatalogBasesOf(codeBase: string): Set<string> {
  const trustedBases = new Set([MOSETTA_RELEASE_CATALOG]);
  if (!codeBase.startsWith('https://')) return trustedBases;
  const normalizedBase = codeBase.endsWith('/') ? codeBase : `${codeBase}/`;
  const parsedBase = new URL(normalizedBase);
  if (hasPrivatePathSegment(parsedBase.pathname)) return trustedBases;
  trustedBases.add(normalizedBase);
  if (parsedBase.pathname.startsWith('/projects/')) {
    trustedBases.add(new URL('/projects/', parsedBase).href);
  }
  return trustedBases;
}

function sameInstancePaletteActions(input: {
  readonly platform: Pick<IPortablePlatformConfig, 'registry' | 'invalidatePublicProject'>;
  readonly project: IProjectRecord;
  readonly codeBase: string;
  readonly trustedServiceSources?: TTrustedServiceSources;
  readonly invalidateProject: () => void;
}): Pick<IExternalTileHostsHere, 'resolveSameInstanceOwner' | 'attachSameInstance' | 'approveSameInstance'> {
  const { platform, project, codeBase, trustedServiceSources, invalidateProject } = input;
  return {
    resolveSameInstanceOwner: (release) => resolveSameInstancePaletteOwner({
      codeBase,
      catalogUrl: release.url,
      palette: release.pin.palette,
      trustedSources: trustedServiceSources,
    }),
    attachSameInstance: async (release, owner, label) => {
      const attached = await platform.registry.attachPalette(project.id, release.pin.palette, owner);
      if (!attached) return null;
      invalidateProject();
      return sameInstanceHostRecordOf({
        projectId: project.id,
        owner,
        url: release.url,
        label,
        allowServerActions: !requiresPaletteConsent(release.pin.palette),
        pin: release.pin,
      });
    },
    approveSameInstance: (id) => {
      const owner = parseSameInstanceHostId(id);
      if (!owner) return Promise.resolve(null);
      const brand = project.palettes?.find((name) => project.paletteOwners?.[name] === owner);
      if (!brand) return Promise.resolve(null);
      const hasPolicy = project.paletteCapabilities?.some((policy) => policy.source === owner && policy.palette === brand) ?? false;
      if (!hasPolicy) return Promise.resolve('CONSENT_REQUIRED');
      invalidateProject();
      const projectsOrigin = sameInstanceProjectsOriginOf(codeBase);
      return Promise.resolve(sameInstanceHostRecordOf({
        projectId: project.id,
        owner,
        url: projectsOrigin ? `${projectsOrigin}${owner}/` : codeBase,
        label: null,
        allowServerActions: true,
      }));
    },
  };
}

function paletteCapabilitiesPortOf(input: {
  readonly platform: Pick<IPortablePlatformConfig, 'registry'>;
  readonly project: IProjectRecord;
  readonly offers: ReturnType<typeof installedPaletteOffersOf>;
  readonly hostCapabilities: Partial<IPaletteHostGrants>;
  readonly invalidateProject: () => void;
}): IPaletteCapabilitiesHere {
  const { platform, project, offers, hostCapabilities, invalidateProject } = input;
  return {
    offers: (selection) => offers({ ...selection, source: resolveSameInstanceCapabilitySource(selection.source) }),
    policy: (source, palette) => {
      const key = resolveSameInstanceCapabilitySource(source) ?? source;
      return project.paletteCapabilities?.find((one) => one.source === key && one.palette === palette);
    },
    external: (source) => {
      const key = resolveSameInstanceCapabilitySource(source);
      return key !== source ? undefined : project.externalTileHosts?.find(({ id }) => source === `ext/${id}`);
    },
    hostGrants: (release) => resolvePaletteHostGrants(
      resolveSameInstanceCapabilitySource(release.source) ?? release.source,
      hostCapabilities,
    ),
    put: async (selection, revision) => {
      const source = resolveSameInstanceCapabilitySource(selection.source) ?? selection.source;
      const saved = await platform.registry.paletteCapabilities.put(project.id, { ...selection, source }, revision);
      if (saved) invalidateProject();
      return saved;
    },
  };
}

/** Binds palette catalog and capability changes to the same project and invalidation event. */
export function projectPalettePorts(platform: Pick<IPortablePlatformConfig, 'registry' | 'invalidatePublicProject'>, project: IProjectRecord, input: {
  readonly providers: readonly IStoreConnector[];
  readonly codeBase: string;
  readonly catalogFetch?: typeof fetch;
  readonly storeTemplate?: readonly unknown[];
  readonly mirror?: ConnectorHandle;
  readonly trustedServiceSources?: TTrustedServiceSources;
  readonly hostCapabilities?: Partial<IPaletteHostGrants>;
}): {
  readonly externalTileHosts: IExternalTileHostsHere;
  readonly paletteCapabilities: IPaletteCapabilitiesHere;
  readonly paletteExtensions: IPaletteExtensionsHere;
  readonly paletteServerVersions: IPaletteServerVersionsHere;
} {
  const { providers, codeBase, catalogFetch, storeTemplate, trustedServiceSources } = input;
  const store = input.mirror ?? externalReadStore(providers, catalogFetch);
  const trustedBases = trustedCatalogBasesOf(codeBase);
  const externalFetch = sameInstancePrivateFetchOf({ codeBase, storeTemplate, baseFetch: catalogFetch, trustedServiceSources });
  const existingOffers = installedPaletteOffersOf(providers.filter((provider) => !provider.source?.startsWith('ext/')), undefined, catalogFetch);
  const invalidateProject = () => platform.invalidatePublicProject?.(project.subdomain);
  const externalTileHosts: IExternalTileHostsHere = {
    store,
    fetchImpl: externalFetch,
    trustedBases,
    invalidate: invalidateProject,
    consented: (host) => project.paletteCapabilities?.some((policy) => (
      policy.source === `ext/${host.id}` && policy.palette === host.pin?.palette && policy.version === host.pin?.version
    )) ?? false,
    isConnected: async (palette) => project.palettes?.includes(palette) === true || await existingOffers({ palette }) !== null,
    releaseOffers: async (palette, source, version) => {
      const host = project.externalTileHosts?.find((one) => `ext/${one.id}` === source);
      const pin = host?.pin;
      if (!store || !pin || pin.palette !== palette || (version !== undefined && pin.version !== version)) return null;
      const [pub, priv] = await Promise.all([readExternalManifest(store, pin, 'public'), readExternalManifest(store, pin, 'private')]);
      return pub && priv ? paletteReleaseOffersOf(pub, priv, palette, pin.version) : null;
    },
    list: () => platform.registry.externalTileHosts.list(project.id),
    add: async (addInput) => {
      const result = await platform.registry.externalTileHosts.add(project.id, addInput);
      if (result.ok) invalidateProject();
      return result;
    },
    update: async (id, patch) => {
      const result = await platform.registry.externalTileHosts.update(project.id, id, patch);
      if (result) invalidateProject();
      return result;
    },
    remove: async (id) => {
      const removed = await platform.registry.externalTileHosts.remove(project.id, id);
      if (removed) invalidateProject();
      return removed;
    },
    ...sameInstancePaletteActions({ platform, project, codeBase, trustedServiceSources, invalidateProject }),
  };
  const offers = installedPaletteOffersOf(providers, externalTileHosts.releaseOffers, catalogFetch);
  const hostCapabilities: Partial<IPaletteHostGrants> = {
    contentWrite: providers.some((p) => p.store === 'content' && p.intent === 'read-write'),
    ...input.hostCapabilities,
  };
  const paletteCapabilities = paletteCapabilitiesPortOf({ platform, project, offers, hostCapabilities, invalidateProject });
  const paletteExtensions: IPaletteExtensionsHere = {
    offers,
    disabled: () => project.disabledExtensions ?? [],
    set: async (toggle) => {
      const saved = await platform.registry.paletteExtensions.set(project.id, toggle);
      if (saved) invalidateProject();
      return saved;
    },
  };
  const paletteServerVersions: IPaletteServerVersionsHere = {
    read: ({ palette, source }) => readPaletteServerVersions({
      providers,
      project,
      palette,
      source,
      readExternal: externalTileHosts.releaseOffers,
      fetchImpl: catalogFetch,
    }),
    retired: () => project.retiredPaletteVersions ?? [],
    setRetired: async (versions) => {
      const saved = await platform.registry.setRetiredPaletteVersions(project.id, versions);
      if (saved) invalidateProject();
      return saved;
    },
  };
  return { externalTileHosts, paletteCapabilities, paletteExtensions, paletteServerVersions };
}
