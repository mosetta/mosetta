import { releaseManifestKeyOf, parseReleaseManifestKey } from '@mosetta/core/catalog';
import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { AccessPolicy, COMMON_SCOPE } from '@mosetta/server-action/access';
import { publicBaseOf, StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { SqlContentManifest, SqlPaletteCapabilityStore } from '@mosetta/tenancy';
import type { IProjectRecord, IResourceAuthorityChallenge, ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { installedPaletteOffersOf } from '../../palettes/paletteReleaseOffers';
import type { IPaletteReleaseOffers } from '../../palettes/paletteReleaseOffers';
import { paletteReleaseNeedsConsent } from '../../platform/paletteCapabilitiesHttp';
import { readBoundedResponseBody } from '../resourceReadAuthority';
import type { IRootResourceRuntime } from '../resourceRuntime';
import { checkpointAuthority } from './contentExecutorHelpers';
import { inspectManagedPalettePages, installManagedPalettePages, parseManagedPageSelection, upgradeManagedPalettePages } from './managedPalettePages';
import type { IManagedPageSelection } from './managedPalettePages';
import { SystemPageError } from './systemPageArtifacts';

export type TManagedReleaseAction = 'managedReleasePlan' | 'managedReleaseApply' | 'managedReleaseOffer' | 'managedReleaseInstall';

interface IManagedUpgradeContext {
  readonly database: ISqlDatabase;
  readonly root: IRootResourceRuntime;
  readonly fetch: typeof fetch;
  readonly assertPublishedMedia?: (document: unknown) => Promise<void>;
}

function validateRelease(input: Record<string, unknown>): { readonly palette: string; readonly version: string } {
  const { palette, version } = input;
  if (typeof palette !== 'string' || typeof version !== 'string'
    || !parseReleaseManifestKey(releaseManifestKeyOf(palette, version))) throw new IdentityError('INVALID_REQUEST');
  return { palette, version };
}

async function publicationGuard(context: IManagedUpgradeContext, project: IProjectRecord, selection: ReturnType<typeof validateRelease>): Promise<ISqlStatement> {
  const target = { resourceId: crypto.randomUUID(), incarnation: crypto.randomUUID(), accessVersion: 1 };
  const challenge: IResourceAuthorityChallenge = {
    ownership: { projectId: project.id, kind: 'pages', lookupKey: 'pages/managedPaletteUpgrade', scopeId: COMMON_SCOPE, state: 'live', ...target },
    intent: {
      ...target, projectId: project.id, operationId: crypto.randomUUID(), operation: 'publish',
      payloadDigest: await ProjectCataloguePolicy.hash(JSON.stringify(selection)), recovery: { payload: '{}' },
    },
  };
  const authority = context.root.authority;
  const check = authority.consume(await authority.prepare(challenge), challenge);
  checkpointAuthority(check);
  return new SqlContentManifest(context.database).publicationGuard(check, project.id);
}

async function readBundle(providers: readonly IStoreConnector[], send: typeof fetch, release: ReturnType<typeof validateRelease> & { readonly source: string }) {
  const handle = new StoreConnectors(providers, send).pickIn(release.source, 'public-code', 'get');
  if (!handle) return null;
  const response = await handle.get(`${release.palette}@${release.version}/site-pages.json`);
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) return null;
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  const { bytes } = await readBoundedResponseBody(response);
  if (!bytes) throw new SystemPageError('INVALID_BUNDLE', 'The release page bundle is empty');
  return {
    palette: release.palette, version: release.version, bytes, source: release.source,
    assetBase: publicBaseOf(providers, release.source) ?? undefined,
  };
}

async function managedUpgradeCount(database: ISqlDatabase, projectId: string, selection: ReturnType<typeof validateRelease>): Promise<number> {
  const row = await database.prepare(`SELECT count(*) AS total FROM project_content_entities
    WHERE project_id = ? AND palette_origin_json IS NOT NULL AND deleted = 0 AND locked = 1
      AND json_extract(palette_origin_json, '$.palette') = ? AND json_extract(palette_origin_json, '$.version') <> ?`)
    .bind(projectId, selection.palette, selection.version).first<{ total: number }>();
  return row?.total ?? 0;
}

async function nativeManagedRelease(context: IManagedUpgradeContext, release: IPaletteReleaseOffers & { readonly source: string }) {
  const { root, database } = context;
  const project = root.source.project;
  const [policies, bundle] = await Promise.all([
    new SqlPaletteCapabilityStore(database).list(project.id),
    readBundle(root.providers, context.fetch, release),
  ]);
  const policy = policies.find((candidate) => candidate.source === release.source && candidate.palette === release.palette);
  const needsConsent = paletteReleaseNeedsConsent(release, policy);
  const serverAllowed = !needsConsent && policy?.version === release.version;
  return { bundle, needsConsent, policy, serverAllowed };
}

async function applyNativeManagedRelease(context: IManagedUpgradeContext, input: {
  readonly release: IPaletteReleaseOffers & { readonly source: string };
  readonly details: Awaited<ReturnType<typeof nativeManagedRelease>>;
  readonly placement?: IManagedPageSelection;
}): Promise<unknown> {
  const { release, details, placement } = input;
  const { root, database } = context;
  const project = root.source.project;
  if (!details.bundle) return { ok: false, code: 'MISSING_ARTIFACT', message: 'The release has no page bundle.' };
  if (details.needsConsent) {
    return { ok: false, code: 'CAPABILITY_CONSENT_REQUIRED', message: 'Review the palette’s new required capabilities first.' };
  }
  const policyGuard = database.prepare(`INSERT INTO project_io_assert (required)
    SELECT NULL WHERE COALESCE((SELECT revision FROM project_palette_capabilities
      WHERE project_id = ? AND palette = ? AND source = ?), 0) <> ?`)
    .bind(project.id, release.palette, release.source, details.policy?.revision ?? 0);
  const guard = await publicationGuard(context, project, release);
  const writer = {
    database, project, providers: root.providers, fetch: context.fetch,
    allowServerActions: placement ? details.serverAllowed : Boolean(details.policy), guards: [guard, policyGuard], assertPublishedMedia: context.assertPublishedMedia,
  };
  const applied = placement
    ? await installManagedPalettePages(writer, details.bundle, placement)
    : await upgradeManagedPalettePages(writer, details.bundle);
  return { ok: true, managed: applied.filter((change) => change.operation !== 'unchanged').length };
}

async function resolveNativeManagedRelease(context: IManagedUpgradeContext, input: {
  readonly action: TManagedReleaseAction;
  readonly selection: ReturnType<typeof validateRelease>;
  readonly placement?: IManagedPageSelection;
}): Promise<unknown> {
  const { root, database } = context;
  const { action, selection, placement } = input;
  const project = root.source.project;
  const release = await installedPaletteOffersOf(root.providers, undefined, context.fetch)(selection);
  if (!release || release.source.startsWith('ext/')) return { ok: false, code: 'NOT_FOUND' };
  try {
    const details = await nativeManagedRelease(context, release);
    if (action === 'managedReleaseOffer') {
      const pages = details.bundle ? await inspectManagedPalettePages({ database, project }, details.bundle) : null;
      return { ok: true, pages, serverAllowed: details.serverAllowed };
    }
    return await applyNativeManagedRelease(context, { placement, release, details });
  } catch (error) {
    if (error instanceof SystemPageError) return { ok: false, code: error.code, message: error.message };
    throw error;
  }
}

export async function managedReleaseCommand(
  context: IManagedUpgradeContext,
  action: TManagedReleaseAction,
  input: Record<string, unknown>,
): Promise<unknown> {
  const allowedFields = action === 'managedReleaseInstall' ? ['palette', 'version', 'pages'] : ['palette', 'version'];
  if (Object.keys(input).some((key) => !allowedFields.includes(key))) throw new IdentityError('INVALID_REQUEST');
  const selection = validateRelease(input);
  const placement = action === 'managedReleaseInstall' ? parseManagedPageSelection(input.pages) : undefined;
  const { root, database } = context;
  const project = root.source.project;
  // External releases are managed through the pinned catalog transaction.
  if (project.externalTileHosts?.some((host) => host.pin?.palette === selection.palette)) {
    return action === 'managedReleasePlan' ? { ok: true, managed: 0 } : { ok: false, code: 'EXTERNAL_PALETTE' };
  }
  const caller = await root.current.read(root.proof, project.id, { fresh: true });
  const permission = action === 'managedReleasePlan' ? 'content.read' : 'content.publish';
  if (!new AccessPolicy(project.id, caller.scopeIds).can(caller, permission, COMMON_SCOPE)) throw new IdentityError('FORBIDDEN');
  if (action === 'managedReleasePlan' || action === 'managedReleaseApply') {
    const managed = await managedUpgradeCount(database, project.id, selection);
    if (!managed || action === 'managedReleasePlan') return { ok: true, managed };
  } else if (project.disabledDistributions?.includes(selection.palette)) {
    return { ok: false, code: 'PALETTE_DISABLED', message: 'Enable this palette before adding its pages.' };
  }

  return resolveNativeManagedRelease(context, { action, selection, placement });
}
