import { createContentSchemas, DRAFT_ID_RE, ENTITY_NAME_RE } from '@mosetta/content';
import type { IContentMeta, ISiteManifest, TContentKind, TRevisionStatus } from '@mosetta/content';
import { draftPath, goneKey, GONE_PREFIX, metaPath, parseGoneKey, versionPath } from '@mosetta/content/paths';
import { metaRejection, parseContentPath } from '@mosetta/content/policy';
import { AccessPassPolicy } from '@mosetta/identity';
import { ProjectAllowances } from '@mosetta/identity/authorization';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import { BackupIntegrityError } from './errors';
import { sha256Hex } from './siteArchiveFormat';
import type { SiteRegistryState, TSiteRow } from './siteRegistryState';

export type TArchiveFiles = ReadonlyMap<string, Uint8Array>;

interface IProjectionFiles {
  readonly files: Map<string, Uint8Array>;
  readonly blobs: TArchiveFiles;
}

export interface IArchivedResource {
  readonly kind: TContentKind;
  readonly name: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly scopeId: string;
  readonly state: 'live' | 'tombstone';
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();
let cachedSchemas: ReturnType<typeof createContentSchemas> | undefined;
const contentSchemas = () => cachedSchemas ??= createContentSchemas(serverSchemaBuilder);
export const json = (value: unknown): Uint8Array => encoder.encode(JSON.stringify(value));
export const invalid = (message: string): never => {
  throw new BackupIntegrityError(message);
};
export const parse = (value: Uint8Array | string): unknown => JSON.parse(typeof value === 'string' ? value : decoder.decode(value)) as unknown;
export const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : invalid('Invalid archived JSON object');
export const text = (value: unknown): string => typeof value === 'string' ? value : invalid('Invalid archived text');
export const id = (value: unknown): string => ProjectAllowances.isId(value) ? value : invalid('Invalid archived identifier');
export const positive = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : invalid('Invalid archived revision');
export const bytesAt = (files: TArchiveFiles, key: string): Uint8Array => files.get(key) ?? invalid(`Missing archive object ${key}`);
export const rows = (state: SiteRegistryState | null, section: string): TSiteRow[] => state?.rows.get(section) ?? [];

function resourceRow(entity: TSiteRow, owner: TSiteRow | undefined): IArchivedResource {
  const { kind, name } = entity;
  if (!owner || (kind !== 'pages' && kind !== 'prefabs') || owner.kind !== kind || typeof name !== 'string' || !ENTITY_NAME_RE.test(name)) {
    return invalid('Invalid archived content resource');
  }
  const state = owner.state === 'live' ? 'live' : 'tombstone';
  if (entity.deleted !== (state === 'live' ? 0 : 1)) invalid('Archived content and ownership state disagree');
  if (!AccessPassPolicy.text(owner.resource_id, 512) || !AccessPassPolicy.text(owner.incarnation, 512)) invalid('Invalid archived content target');
  return {
    kind, name, state, resourceId: text(owner.resource_id), incarnation: text(owner.incarnation),
    // Hosted tombstones no longer have a scope. The local scope field is unused for tombstones.
    scopeId: state === 'live' ? id(owner.scope_id) : 'common', accessVersion: positive(owner.access_version),
  };
}

function groupRows(list: readonly TSiteRow[]): ReadonlyMap<string, TSiteRow[]> {
  const grouped = new Map<string, TSiteRow[]>();
  for (const row of list) {
    const key = text(row.resource_id);
    const group = grouped.get(key);
    if (group) group.push(row);
    else grouped.set(key, [row]);
  }
  return grouped;
}

function writeRevisions(io: IProjectionFiles, resource: IArchivedResource, revisions: readonly TSiteRow[]): IContentMeta['versions'] {
  return Object.fromEntries(revisions.map((row): [string, TRevisionStatus] => {
    const rev = positive(row.rev);
    if (row.status !== 'published' && row.status !== 'archived') return invalid('Invalid archived revision status');
    const bytes = bytesAt(io.blobs, `content/${row.blob_key}`);
    record(parse(bytes));
    io.files.set(versionPath(resource.kind, resource.name, rev), bytes);
    return [String(rev), row.status];
  }));
}

function writeDrafts(io: IProjectionFiles, resource: IArchivedResource, drafts: readonly TSiteRow[]): void {
  for (const row of drafts) {
    const draftId = text(row.draft_id);
    if (!DRAFT_ID_RE.test(draftId)) invalid('Invalid local draft ID in site archive');
    const bytes = bytesAt(io.blobs, `content/${row.blob_key}`);
    const held = record(parse(bytes));
    const seq = positive(row.seq);
    const baseRev = row.base_rev === null ? undefined : positive(row.base_rev);
    const createdAt = row.created_at === null ? undefined : text(row.created_at);
    const title = row.title === null ? undefined : text(row.title);
    // SQL also supports older migrated draft blobs whose working fields were incomplete.
    const exact = held.seq === seq && held.baseRev === baseRev && held.createdAt === createdAt && held.title === title;
    io.files.set(draftPath(resource.kind, resource.name, draftId), exact ? bytes : json({ ...held, seq, baseRev, createdAt, title }));
  }
}

function contentMeta(entity: TSiteRow, resource: IArchivedResource, versions: IContentMeta['versions']): IContentMeta {
  const input = {
    scopeId: resource.scopeId, accessVersion: resource.accessVersion,
    live: entity.live_rev === null ? null : positive(entity.live_rev), versions,
    ...(entity.names_json !== null ? { names: parse(text(entity.names_json)) } : {}),
    ...(entity.type !== null ? { type: entity.type } : {}), ...(entity.locked === 1 ? { locked: true } : {}),
    ...(entity.endpoint !== null ? { endpoint: entity.endpoint } : {}),
  };
  const parsed = contentSchemas().meta.safeParse(input);
  return parsed.success && !metaRejection(null, parsed.data) ? parsed.data : invalid('Inconsistent archived content history');
}

function reserveRoute(routes: Set<string>, pattern: unknown): void {
  if (typeof pattern !== 'string') return;
  if (!pattern.startsWith('/') || routes.has(pattern)) invalid('Conflicting archived live page route');
  routes.add(pattern);
}

function projectManagedContent(io: IProjectionFiles, state: SiteRegistryState, ownership: ReadonlyMap<string, TSiteRow>): IArchivedResource[] {
  const versions = groupRows(rows(state, 'project_content_versions'));
  const drafts = groupRows(rows(state, 'project_content_drafts'));
  const active = new Set<string>();
  const routes = new Set<string>();
  const entities = rows(state, 'project_content_entities');
  const owned = [...ownership.values()].filter((row) => row.kind === 'pages' || row.kind === 'prefabs');
  if (owned.length !== entities.length) invalid('Incomplete archived content ownership');
  return entities.map((entity) => {
    const resource = resourceRow(entity, ownership.get(text(entity.resource_id)));
    if (resource.state !== 'live') return resource;
    const key = metaPath(resource.kind, resource.name);
    if (active.has(key.toLowerCase())) invalid('Multiple archived resources use the same local filename');
    active.add(key.toLowerCase());
    const revisions = versions.get(resource.resourceId) ?? [];
    if (resource.kind === 'pages') reserveRoute(routes, revisions.find((row) => row.rev === entity.live_rev)?.pattern);
    const versionMap = writeRevisions(io, resource, revisions);
    io.files.set(key, json(contentMeta(entity, resource, versionMap)));
    writeDrafts(io, resource, drafts.get(resource.resourceId) ?? []);
    return resource;
  });
}

function projectLegacyContent(files: Map<string, Uint8Array>, blobs: TArchiveFiles): void {
  for (const [path, bytes] of blobs) {
    if (!path.startsWith('content/')) continue;
    const key = path.slice('content/'.length);
    const parsed = parseContentPath(key);
    if (parsed && (parsed.kind === 'meta' || parsed.kind === 'draft' || parsed.kind === 'version')) {
      const object = record(parse(bytes));
      if (parsed.kind === 'meta') {
        const normalized = { scopeId: 'common', accessVersion: 1, ...object };
        if (!contentSchemas().meta.safeParse(normalized).success || metaRejection(null, normalized)) invalid('Invalid archived local content metadata');
        files.set(key, object.scopeId === undefined || object.accessVersion === undefined ? json(normalized) : bytes);
      } else files.set(key, bytes);
    } else if (key.startsWith(GONE_PREFIX)) {
      const pattern = parseGoneKey(key.slice(GONE_PREFIX.length));
      if (!pattern || goneKey(pattern) !== key) invalid('Invalid archived gone route');
      files.set(key, json({}));
    }
  }
}

function addLegacyPublished(
  io: IProjectionFiles,
  kind: TContentKind,
  entry: { readonly name: string; readonly rev: number; readonly blob: string; readonly endpoint?: 'handler' | 'action'; readonly type?: 'page' | 'unit' },
): void {
  const key = metaPath(kind, entry.name);
  if (io.files.has(key)) return;
  const version = versionPath(kind, entry.name, entry.rev);
  const bytes = bytesAt(io.blobs, `content/${entry.blob}`);
  record(parse(bytes));
  io.files.set(version, bytes);
  io.files.set(key, json({
    scopeId: 'common', accessVersion: 1, live: entry.rev, versions: { [entry.rev]: 'published' },
    ...(entry.endpoint ? { endpoint: entry.endpoint } : {}), ...(entry.type ? { type: entry.type } : {}),
  }));
}

function stableId(project: string, key: string, discriminator: string): string {
  const prefix = sha256Hex(JSON.stringify([project, key, discriminator]));
  return `${prefix.slice(0, 8)}-${prefix.slice(8, 12)}-5${prefix.slice(13, 16)}-8${prefix.slice(17, 20)}-${prefix.slice(20, 32)}`;
}


function legacyResources(files: TArchiveFiles, archive: { scopes: ReadonlySet<string>; project: string }): IArchivedResource[] {
  const resources: IArchivedResource[] = [];
  const routes = new Set<string>();
  for (const [key, bytes] of files) {
    const parsed = parseContentPath(key);
    if (!parsed || !('name' in parsed)) continue;
    const { collection, name } = parsed;
    if (parsed.kind !== 'meta') {
      if (!files.has(metaPath(collection, name))) invalid('An archived local revision or draft has no metadata file');
      continue;
    }
    const meta = contentSchemas().meta.parse(parse(bytes));
    if (!archive.scopes.has(meta.scopeId)) invalid('Archived content refers to an unknown local scope');
    for (const rev of Object.keys(meta.versions)) bytesAt(files, versionPath(collection, name, positive(Number(rev))));
    if (collection === 'pages' && meta.live !== null) {
      const page = record(parse(bytesAt(files, versionPath(collection, name, meta.live))));
      reserveRoute(routes, text(page.pattern));
    }
    resources.push({
      kind: collection, name, scopeId: meta.scopeId, accessVersion: meta.accessVersion, state: 'live',
      resourceId: stableId(archive.project, key, 'resource'), incarnation: stableId(archive.project, key, 'incarnation'),
    });
  }
  return resources;
}

function projectLegacyPublished(io: IProjectionFiles, site: ISiteManifest): void {
  const nativeNames = new Set<string>();
  for (const route of site.routes) {
    if (nativeNames.has(route.name)) invalid('More than one published archive route uses the same page');
    nativeNames.add(route.name);
    addLegacyPublished(io, 'pages', route);
  }
  for (const [name, prefab] of Object.entries(site.prefabs)) addLegacyPublished(io, 'prefabs', { name, ...prefab });
  for (const pattern of site.gone) io.files.set(goneKey(pattern), json({}));
}

export function projectContent(io: IProjectionFiles, archive: {
  readonly project: string;
  readonly state: SiteRegistryState | null;
  readonly owners: ReadonlyMap<string, TSiteRow>;
  readonly site: ISiteManifest | null;
  readonly scopes: ReadonlySet<string>;
}): IArchivedResource[] {
  const { state, owners, site, scopes } = archive;
  if (state && (state.rows.has('project_content_entities') || state.rows.has('project_content_heads'))) {
    const resources = projectManagedContent(io, state, owners);
    for (const row of rows(state, 'project_content_gone')) {
      const pattern = text(row.pattern);
      if (!pattern.startsWith('/')) invalid('Invalid archived gone route');
      io.files.set(goneKey(pattern), json({}));
    }
    return resources;
  }
  projectLegacyContent(io.files, io.blobs);
  if (site) projectLegacyPublished(io, site);
  return legacyResources(io.files, { scopes, project: archive.project });
}
