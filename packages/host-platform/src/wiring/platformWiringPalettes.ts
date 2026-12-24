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
import type { TTrustedServiceSources } from '../palettes/systemPaletteOwners';
import { providersFor } from '../platform/provisioning';
import type { IExternalTileHostsHere } from '../platform/externalTileHostsHttp';
import type { IPaletteCapabilitiesHere } from '../platform/paletteCapabilitiesHttp';
import type { IPaletteExtensionsHere } from '../platform/paletteExtensionsHttp';
import type { IPaletteServerVersionsHere } from '../platform/paletteServerVersionsHttp';
import type { IPortablePlatformConfig } from './platformWiringConfig';

const SAME_INSTANCE_PRIVATE_RE = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/private\/(.+)$/;
const RESTRICTED_PRIVATE_CATALOG_OWNERS = new Set(['platform', 'editor']);

function sameInstancePrivateFetchOf(
  codeBase: string,
  storeTemplate: readonly unknown[] | undefined,
  baseFetch: typeof fetch | undefined,
): typeof fetch | undefined {
  if (!storeTemplate || !codeBase.startsWith('https://')) return baseFetch;
  const parsedBase = new URL(codeBase.endsWith('/') ? codeBase : `${codeBase}/`);
  if (!parsedBase.pathname.startsWith('/projects/')) return baseFetch;
  const projectsOrigin = new URL('/projects/', parsedBase).href;
  const fallback = (baseFetch ?? fetch).bind(globalThis);
  return (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!rawUrl.startsWith(projectsOrigin)) return fallback(input, init);
    const match = SAME_INSTANCE_PRIVATE_RE.exec(rawUrl.slice(projectsOrigin.length));
    if (!match) return fallback(input, init);
    const [, owner, key] = match;
    if (RESTRICTED_PRIVATE_CATALOG_OWNERS.has(owner) || key.includes('..') || key.startsWith('/') || /%2e/i.test(key)) {
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    const probe: IProjectRecord = {
      id: `private-catalog-${owner}`, subdomain: owner, namespace: owner, status: 'active', mode: 'shared',
      storage: { bucket: null, prefix: `projects/${owner}/` }, palettes: [owner], paletteOwners: { [owner]: owner },
      servedPalettes: [], disabledDistributions: [], publicOrigin: null, createdAt: '', ready: true,
    };
    const privateStore = providersFor(storeTemplate, probe).find((p) => p.store === 'private-code' && p.source === owner);
    return privateStore ? new ConnectorHandle(privateStore, fallback).get(key) : fallback(input, init);
  };
}

function trustedCatalogBasesOf(codeBase: string): Set<string> {
  const trustedBases = new Set([MOSETTA_RELEASE_CATALOG]);
  if (!codeBase.startsWith('https://')) return trustedBases;
  const normalizedBase = codeBase.endsWith('/') ? codeBase : `${codeBase}/`;
  trustedBases.add(normalizedBase);
  const parsedBase = new URL(normalizedBase);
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
  readonly invalidateProject: () => void;
}): IPaletteCapabilitiesHere {
  const { platform, project, offers, invalidateProject } = input;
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
}): {
  readonly externalTileHosts: IExternalTileHostsHere;
  readonly paletteCapabilities: IPaletteCapabilitiesHere;
  readonly paletteExtensions: IPaletteExtensionsHere;
  readonly paletteServerVersions: IPaletteServerVersionsHere;
} {
  const { providers, codeBase, catalogFetch, storeTemplate, trustedServiceSources } = input;
  const store = input.mirror ?? externalReadStore(providers, catalogFetch);
  const trustedBases = trustedCatalogBasesOf(codeBase);
  const externalFetch = sameInstancePrivateFetchOf(codeBase, storeTemplate, catalogFetch);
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
  const paletteCapabilities = paletteCapabilitiesPortOf({ platform, project, offers, invalidateProject });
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
