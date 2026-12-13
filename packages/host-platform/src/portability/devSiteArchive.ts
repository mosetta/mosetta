import { createProjectMemorySchemas, parseLanguages, parseSiteManifest } from '@mosetta/content';
import type { ISiteManifest, TProjectMemoryKind } from '@mosetta/content';
import { isMediaTarget } from '@mosetta/content/media';
import { isValidPackageName } from '@mosetta/core/naming';
import { ProjectAllowances } from '@mosetta/identity/authorization';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import { safeStoreKey } from '@mosetta/stores';
import { bytesAt, id, invalid, json, parse, positive, projectContent, record, rows, text } from './devSiteArchiveContent';
import type { IArchivedResource, TArchiveFiles } from './devSiteArchiveContent';
import { BackupIntegrityError } from './errors';
import type { ISiteArchiveManifest } from './siteArchiveFormat';
import { SITE_MEMORY_PATH, SiteArchiveMemory } from './siteArchiveMemory';
import { verifySiteArchive } from './siteArchiveVerification';
import { SiteRegistryState } from './siteRegistryState';
import type { TSiteRow } from './siteRegistryState';

export interface IDevArchivedMedia {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly sha256: string;
  readonly contentType: string;
  readonly scopeId: string;
  readonly isPublic: boolean;
  readonly size: number;
}

export interface IDevSiteArchiveMetadata {
  readonly version: 1;
  readonly namespace: string;
  readonly scopes: readonly { readonly id: string; readonly title: string; readonly description: string; readonly revision: number }[];
  readonly roles: readonly { readonly id: string; readonly title: string; readonly allowances: readonly { readonly permission: string; readonly scopeId: string }[]; readonly includes: readonly string[] }[];
  readonly resources: readonly IArchivedResource[];
  readonly memory: readonly { readonly resourceId: string; readonly incarnation: string; readonly accessVersion: number; readonly kind: TProjectMemoryKind; readonly lookupKey: string; readonly scopeId: string; readonly rev: number; readonly body: string }[];
  readonly disabledDistributions: readonly string[];
  readonly palettes: readonly string[];
  readonly managedMedia: readonly IDevArchivedMedia[];
}

export interface IDevSiteArchivePlan {
  readonly manifest: ISiteArchiveManifest;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly managedMedia: readonly (IDevArchivedMedia & { readonly bytes: Uint8Array })[];
  readonly metadata: IDevSiteArchiveMetadata;
  readonly config?: Uint8Array;
  readonly appDatabase?: Uint8Array;
}

const strings = (value: unknown): string[] => Array.isArray(value) ? value.map(text) : invalid('Invalid archived list');

function scopeRows(state: SiteRegistryState | null): IDevSiteArchiveMetadata['scopes'] {
  const scopes = rows(state, 'project_scopes').map((row) => ({
    id: id(row.id), title: text(row.title), description: text(row.description), revision: positive(row.revision),
  }));
  if (!scopes.some((scope) => scope.id === 'common')) scopes.unshift({ id: 'common', title: 'Common', description: '', revision: 1 });
  return scopes;
}

function roleRows(state: SiteRegistryState | null): IDevSiteArchiveMetadata['roles'] {
  return rows(state, 'project_roles').map((row) => {
    const inputs = parse(text(row.allowances));
    if (!Array.isArray(inputs)) invalid('Invalid archived role allowances');
    return {
      id: id(row.id), title: text(row.title), includes: strings(parse(text(row.includes))).map(id),
      allowances: (inputs as unknown[]).map((value) => ProjectAllowances.permissionOf(value) ?? invalid('Invalid archived role allowance')),
    };
  });
}

function indexOwnership(state: SiteRegistryState | null): ReadonlyMap<string, TSiteRow> {
  const seen = new Set<string>();
  const incarnations = new Set<string>();
  return new Map(rows(state, 'resource_ownership').map((row) => {
    const lookup = JSON.stringify([row.kind, row.lookup_key]);
    const incarnation = text(row.incarnation);
    if (incarnations.has(incarnation) || (row.state === 'live' && seen.has(lookup))) invalid('Duplicate archived resource ownership');
    if (row.state !== 'live' && row.state !== 'tombstone') invalid('Invalid archived resource state');
    if (row.state === 'live') seen.add(lookup);
    incarnations.add(incarnation);
    return [text(row.resource_id), row];
  }));
}

function projectMemory(blobs: TArchiveFiles, state: SiteRegistryState | null, owners: ReadonlyMap<string, TSiteRow>): IDevSiteArchiveMetadata['memory'] {
  if (!state) return [];
  const bytes = blobs.get(SITE_MEMORY_PATH);
  const memory = (bytes ? parse(bytes) : []) as Parameters<SiteArchiveMemory['validate']>[0];
  new SiteArchiveMemory(undefined).validate(memory, state);
  if (!memory.length) return [];
  const memorySchemas = createProjectMemorySchemas(serverSchemaBuilder);
  return memory.map((one) => {
    const owner = owners.get(one.resource_id)!;
    const kind = one.kind as TProjectMemoryKind;
    if (!memorySchemas[kind].safeParse(parse(one.payload_json)).success) invalid('Invalid archived project memory payload');
    return {
      resourceId: one.resource_id, incarnation: one.incarnation, accessVersion: positive(owner.access_version),
      kind, lookupKey: text(owner.lookup_key), scopeId: id(owner.scope_id), rev: one.rev, body: one.payload_json,
    };
  });
}

const localFileKey = (key: string) => key.normalize('NFC').toLowerCase();
const legacyMediaPath = (path: string) => path.startsWith('media/media/') ? path.slice('media/'.length) : path;

function projectMedia(files: Map<string, Uint8Array>, blobs: TArchiveFiles, archive: { project: string; state: SiteRegistryState | null; owners: ReadonlyMap<string, TSiteRow> }): IDevSiteArchivePlan['managedMedia'] {
  const publications = rows(archive.state, 'media_resource_publications');
  const publicIds = new Set(publications.filter((row) => row.state === 'published').map((row) => row.resource_id));
  const managed = archive.state?.media() ?? [];
  // Export can include release bytes for a sealed claim. Only the canonical managed route can serve them.
  const managedPaths = new Set(managed.map((one) => localFileKey(legacyMediaPath(`media/${one.finalKey}`))));
  for (const [path, bytes] of blobs) {
    if (!path.startsWith('media/')) continue;
    const key = safeStoreKey(legacyMediaPath(path));
    if (managedPaths.has(localFileKey(key))) continue;
    if (files.has(key)) invalid('Duplicate archived local media path');
    files.set(key, bytes);
  }
  return managed.map((media) => {
    const owner = archive.owners.get(media.resourceId)!;
    if (owner.state !== 'live' || !isMediaTarget(media)) invalid('Invalid archived managed media resource');
    return {
      resourceId: media.resourceId, incarnation: media.incarnation, sha256: media.sha256, contentType: media.type,
      scopeId: id(owner.scope_id), isPublic: publicIds.has(media.resourceId), size: media.size,
      bytes: bytesAt(blobs, `content/__mosetta_media__/${SiteRegistryState.savedKey(archive.project, media)}`),
    };
  });
}

function configOf(blobs: TArchiveFiles, manifest: ISiteManifest | null, source: { state: SiteRegistryState | null; namespace: string }): Uint8Array {
  const head = rows(source.state, 'project_content_heads')[0];
  const raw = blobs.get('content/config.json');
  const config = head ? record(parse(text(head.config_json))) : raw ? record(parse(raw)) : manifest?.config ?? {};
  const localCache = 'cache' in config && config.cache ? record(config.cache) : {};
  const ignored = 'ignoredQueryParams' in config ? config.ignoredQueryParams : localCache.ignoreQuery;
  return json({
    namespace: source.namespace,
    ...(config.languages !== undefined ? parseLanguages(config) : {}),
    ...(ignored !== undefined ? { cache: { ignoreQuery: strings(ignored) } } : {}),
  });
}

function assertUnambiguousFiles(files: TArchiveFiles): void {
  const folded = new Set([...files.keys()].map(localFileKey));
  if (folded.size !== files.size) invalid('Archived source paths collide on a local filesystem');
  for (const key of folded) {
    const segments = key.split('/');
    segments.pop();
    let prefix = '';
    for (const segment of segments) {
      prefix += prefix ? `/${segment}` : segment;
      if (folded.has(prefix)) invalid('An archived source file is also used as a directory');
    }
  }
}

/** Verifies a portable archive before projecting it into the local source and metadata layout. */
export async function planDevSiteArchive(bytes: Uint8Array, mediaBytesMatchType: (bytes: Uint8Array, type: string) => boolean): Promise<IDevSiteArchivePlan> {
  try {
    const { manifest, state, byName: blobs } = await verifySiteArchive(bytes, undefined, mediaBytesMatchType);
    if (!isValidPackageName(manifest.namespace)) invalid('Invalid archived site namespace');
    const files = new Map<string, Uint8Array>();
    const native = blobs.get('content/manifest.json');
    const site = native ? parseSiteManifest(parse(native)) : null;
    if (native && state) state.assertManifestHead(native);
    const owners = indexOwnership(state);
    const scopes = scopeRows(state);
    const resources = projectContent({ files, blobs }, { project: manifest.projectId, state, owners, site, scopes: new Set(scopes.map((one) => one.id)) });
    const managedMedia = projectMedia(files, blobs, { project: manifest.projectId, state, owners });
    assertUnambiguousFiles(files);
    const appDatabase = blobs.get('db/app.sql');
    return {
      manifest, files, managedMedia, config: configOf(blobs, site, { state, namespace: manifest.namespace }), ...(appDatabase ? { appDatabase } : {}),
      metadata: {
        version: 1, namespace: manifest.namespace, scopes, roles: roleRows(state), resources,
        memory: projectMemory(blobs, state, owners), palettes: strings(manifest.palettes),
        disabledDistributions: strings(parse(text(rows(state, 'projects')[0]?.disabled_distributions ?? '[]'))),
        managedMedia: managedMedia.map(({ bytes: _bytes, ...media }) => media),
      },
    };
  } catch (error) {
    if (error instanceof BackupIntegrityError) throw error;
    throw new BackupIntegrityError('The site archive cannot be read as a local project');
  }
}
