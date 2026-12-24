import { IdentityError } from '@mosetta/identity';
import type { ConnectorHandle, IStoreConnector } from '@mosetta/stores';
import { newExternalTileHost, prepareExternalTileHostAdd, prepareExternalTileHostUpgrade, preparePaletteAttachmentAdd } from '@mosetta/tenancy';
import type { IExternalTileHostRecord, IProjectRecord, ISqlDatabase, IUpdateExternalTileHostPatch } from '@mosetta/tenancy';
import { inspectManagedPalettePages, installManagedPalettePages, parseManagedPageSelection, upgradeManagedPalettePages } from '../authorities/content/managedPalettePages';
import { SystemPageError } from '../authorities/content/systemPageArtifacts';
import { requiresPaletteConsent } from '../host/paletteMcp';
import type { IExternalCatalogRelease } from '../palettes/externalCatalog';
import { externalCatalogFetch, externalCodeProviders } from '../palettes/externalCodeStore';
import { resolveSameInstancePaletteOwner, sameInstanceHostRecordOf } from '../palettes/sameInstancePalette';
import type { TTrustedServiceSources } from '../palettes/systemPaletteOwners';
import type { IExternalTileHostsHere } from './externalTileHostsHttp';
import { providersFor } from './provisioning';

interface IExternalManagedPagesOptions {
  readonly database: () => ISqlDatabase;
  readonly project: IProjectRecord;
  readonly providers: readonly IStoreConnector[];
  readonly store: ConnectorHandle | null;
  readonly fetch: typeof fetch;
  readonly origin: string;
  readonly storeTemplate?: readonly unknown[];
  readonly codeBase?: string;
  readonly trustedServiceSources?: TTrustedServiceSources;
}

function bundleOf(release: IExternalCatalogRelease, assetBase = release.url, source?: string) {
  return {
    palette: release.pin.palette, version: release.pin.version,
    bytes: release.pages ?? new TextEncoder().encode(JSON.stringify({
      format: 1, palette: release.pin.palette, version: release.pin.version, entries: [],
    })), assetBase, ...(source ? { source } : {}),
  };
}

async function connectSameInstanceManagedPages(
  options: IExternalManagedPagesOptions,
  input: { readonly release: IExternalCatalogRelease; readonly owner: string; readonly selection: unknown; readonly label: string | null },
): Promise<IExternalTileHostRecord | null> {
  const { project, origin } = options;
  const { release, owner, selection, label } = input;
  const chosen = parseManagedPageSelection(selection);
  if (chosen.entries.length === 0) return null;
  const withPalette: IProjectRecord = {
    ...project,
    palettes: [...(project.palettes ?? []), release.pin.palette],
    paletteOwners: { ...(project.paletteOwners ?? {}), [release.pin.palette]: owner },
  };
  const providers = options.storeTemplate ? providersFor(options.storeTemplate, withPalette, origin) : options.providers;
  const database = options.database();
  const guards = [
    preparePaletteAttachmentAdd(database, {
      projectId: project.id, brand: release.pin.palette, ownerSubdomain: owner, attachedAt: new Date().toISOString(),
    }),
    database.prepare('INSERT INTO project_io_assert (required) SELECT NULL WHERE changes() <> 1'),
  ];
  const allowServerActions = !requiresPaletteConsent(release.pin.palette);
  await installManagedPalettePages(
    { database, project, providers, allowServerActions, fetch: options.fetch, guards },
    bundleOf(release, release.url, owner),
    chosen,
  );
  return sameInstanceHostRecordOf({ projectId: project.id, owner, url: release.url, label, allowServerActions, pin: release.pin });
}

export function externalManagedPagesOf(
  options: IExternalManagedPagesOptions,
): Pick<IExternalTileHostsHere, 'reviewPages' | 'installPages' | 'connectPages' | 'upgradePages' | 'connectSameInstancePages'> {
  const { project, store, origin } = options;
  const writerFor = (host: IExternalTileHostRecord) => {
    if (!host.pin || !store) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const withCandidate = {
      ...project, externalTileHosts: [...(project.externalTileHosts ?? []).filter((one) => one.id !== host.id), host],
    };
    const external = externalCodeProviders(withCandidate, origin);
    const providers = [...options.providers.filter((provider) => !provider.source?.startsWith('ext/')), ...external];
    const asset = external.find((provider) => provider.source === `ext/${host.id}` && provider.store === 'public-code')?.connector;
    return {
      database: options.database(), project, providers, allowServerActions: host.allowServerActions,
      fetch: externalCatalogFetch({ project: withCandidate, publicOrigin: origin, store, fetch: options.fetch, readPublicArtifacts: true }),
      assetBase: asset?.transport === 'web' ? asset.url : undefined,
    };
  };
  return {
    reviewPages(release) {
      const sameOwner = options.codeBase
        ? resolveSameInstancePaletteOwner({
          codeBase: options.codeBase,
          catalogUrl: release.url,
          palette: release.pin.palette,
          trustedSources: options.trustedServiceSources,
        })
        : null;
      return inspectManagedPalettePages({ database: options.database(), project }, bundleOf(release, release.url, sameOwner ?? 'ext/review'));
    },
    connectSameInstancePages(input) {
      return connectSameInstanceManagedPages(options, input);
    },
    async installPages(release, selection, host) {
      if (!release.pages) throw new SystemPageError('INVALID_BUNDLE', 'The release has no page bundle');
      if (host.pin?.integrity !== release.pin.integrity) throw new SystemPageError('RELEASE_CHANGED', 'Review the active release again');
      const writer = writerFor(host);
      const guards = [writer.database.prepare(`INSERT INTO project_io_assert (required) SELECT NULL WHERE NOT EXISTS (
        SELECT 1 FROM project_external_tile_hosts WHERE project_id = ? AND id = ? AND enabled = 1
          AND pin_json = ? AND allow_server_actions = ?
      )`).bind(project.id, host.id, JSON.stringify(host.pin), Number(host.allowServerActions))];
      await installManagedPalettePages({ ...writer, guards }, bundleOf(release, writer.assetBase, `ext/${host.id}`), parseManagedPageSelection(selection));
    },
    async connectPages(release, selection, label) {
      const chosen = parseManagedPageSelection(selection);
      if (chosen.entries.length === 0) return null;
      const host = newExternalTileHost(project.id, { url: release.url, label, pin: release.pin }, new Date().toISOString(), crypto.randomUUID());
      const writer = writerFor(host);
      const guards = [
        prepareExternalTileHostAdd(writer.database, host),
        writer.database.prepare('INSERT INTO project_io_assert (required) SELECT NULL WHERE changes() <> 1'),
      ];
      await installManagedPalettePages({ ...writer, guards }, bundleOf(release, writer.assetBase, `ext/${host.id}`), chosen);
      return host;
    },
    async upgradePages(release, host, upgrade: NonNullable<IUpdateExternalTileHostPatch['upgrade']>) {
      const writer = writerFor({ ...host, pin: upgrade.pin });
      const guards = [
        prepareExternalTileHostUpgrade(writer.database, project.id, host.id, upgrade),
        writer.database.prepare('INSERT INTO project_io_assert (required) SELECT NULL WHERE changes() <> 1'),
      ];
      const receipt = await upgradeManagedPalettePages({ ...writer, guards }, bundleOf(release, writer.assetBase, `ext/${host.id}`));
      return receipt.some(({ operation }) => operation !== 'unchanged');
    },
  };
}
