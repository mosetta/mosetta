import { platformRendererChanges } from './platformRendererMigration';
import { contentBlobOf } from '@mosetta/content/manifest';
import type { IPageDoc } from '@mosetta/content';
import { rootsEntryOf } from '@mosetta/content/roots';
import { workbenchOrigin } from '../platform/platformWorkbenchSeed';
import { IdentityError } from '@mosetta/identity';
import { StoreCapabilityCore } from '@mosetta/stores';
import type { IStoreCapability, IStoreConnector } from '@mosetta/stores';
import { resolveDocumentMediaRefs, SqlContentManifest, SqlMediaLibrary, SqlRegistry } from '@mosetta/tenancy';
import type { IContentEntityRecord, IContentPaletteOrigin, IProjectRecord, ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { paletteOfSystemSite } from '../../palettes/systemPaletteOwners';
import { putImmutableBlob, syncSiteManifest } from './manifestSync';
import { SystemPageError } from './systemPageArtifacts';
import { systemEntryEndpoint, systemPageBundle, systemPageCommand } from './systemPageBundle';
import type { ISystemPageEntry } from './systemPageBundle';

const entryKey = (entity: Pick<ISystemPageEntry, 'kind' | 'name'>): string => `${entity.kind}/${entity.name}`;

export interface ISystemPageChange {
  readonly incoming: ISystemPageEntry;
  readonly existing?: IContentEntityRecord;
  readonly paletteOrigin?: IContentPaletteOrigin;
  readonly pattern: string | null;
  readonly blob: ReturnType<typeof contentBlobOf>;
  readonly locked: boolean;
  readonly endpoint: 'handler' | 'action' | null;
  readonly type: 'page' | 'unit' | null;
  readonly operation: 'add' | 'publish' | 'unchanged';
}

interface ISystemPageReceipt {
  readonly digest: string;
  readonly changes: readonly {
    readonly kind: ISystemPageEntry['kind'];
    readonly name: string;
    readonly operation: ISystemPageChange['operation'];
    readonly locked: boolean;
    readonly pattern: string | null;
    readonly revision: number | null | undefined;
  }[];
}

function matchesLive(change: Pick<ISystemPageChange, 'blob' | 'locked' | 'endpoint' | 'paletteOrigin'>, existing: IContentEntityRecord): boolean {
  const live = existing.versions.find((release) => release.rev === existing.liveRev);
  return existing.paletteOrigin?.version === change.paletteOrigin?.version && live?.blobSha256 === change.blob.sha256 && existing.locked === change.locked && existing.endpoint === change.endpoint;
}

function acceptSystemPage(
  incoming: ISystemPageEntry, existing: IContentEntityRecord | undefined, origin: IContentPaletteOrigin | undefined,
): boolean {
  if (!existing) return true;
  const current = existing.paletteOrigin;
  if (existing.detachedPrefabOrigin || (current && (origin?.palette !== current.palette || origin?.entry !== current.entry))) {
    throw new SystemPageError('NAME_IN_USE', `Document was installed from another palette: ${entryKey(incoming)}`);
  }
  // Workbench pages detached or rerouted locally stay with their owner.
  return !origin || (existing.locked && !current?.routeOverride);
}

export function calculateChanges(entries: readonly ISystemPageEntry[], entities: readonly IContentEntityRecord[]): ISystemPageChange[] {
  const declared = new Set(entries.map(entryKey));
  if (declared.size !== entries.length) throw new SystemPageError('INVALID_BUNDLE', 'Duplicate page or prefab');
  const existingByKey = new Map(entities.map((entity) => [entryKey(entity), entity]));
  const routes = new Set<string>();
  for (const entity of entities) {
    if (entity.kind !== 'pages' || declared.has(entryKey(entity))) continue;
    const route = entity.versions.find((release) => release.rev === entity.liveRev)?.pattern;
    if (route) routes.add(route);
  }
  return entries.flatMap((incoming): ISystemPageChange[] => {
    const existing = existingByKey.get(entryKey(incoming));
    const paletteOrigin = workbenchOrigin(incoming, incoming.document);
    if (!acceptSystemPage(incoming, existing, paletteOrigin)) return [];
    const pattern = incoming.kind === 'pages' ? (incoming.document as IPageDoc).pattern : null;
    if (pattern && routes.has(pattern)) throw new SystemPageError('ROUTE_IN_USE', `Route already occupied: ${pattern}`);
    if (pattern) routes.add(pattern);
    const blob = contentBlobOf(incoming.document);
    const locked = incoming.locked || existing?.locked === true;
    const endpoint = systemEntryEndpoint(incoming);
    const type = incoming.type ?? existing?.type ?? null;
    const operation = !existing ? 'add' : matchesLive({ blob, locked, endpoint, paletteOrigin }, existing) ? 'unchanged' : 'publish';
    return [{ incoming, existing, pattern, blob, locked, endpoint, type, operation, paletteOrigin }];
  });
}

async function commitSystemPagesBatch(input: {
  readonly database: ISqlDatabase;
  readonly manifests: SqlContentManifest;
  readonly projectId: string;
  readonly revision: number | null;
  readonly statements: readonly ISqlStatement[];
}): Promise<void> {
  try {
    await input.database.batch([...input.statements]);
  } catch (error) {
    const current = await input.manifests.readHead(input.projectId);
    if ((current?.revision ?? null) !== input.revision) {
      throw new SystemPageError('PROJECT_CHANGED', 'The project changed while applying pages. Plan again.');
    }
    throw error;
  }
}

const originField = (entity: IContentEntityRecord, field: 'palette' | 'entry' | 'version'): string | null => entity.paletteOrigin?.[field] ?? null;

function pageVersionStatements(input: {
  readonly database: ISqlDatabase;
  readonly project: IProjectRecord;
  readonly change: ISystemPageChange;
  readonly variantTiles?: ReadonlyMap<string, string>;
  readonly now: number;
}): ISqlStatement[] {
  const { database, project, now } = input;
  const { incoming, existing, blob, locked, pattern, endpoint, type, paletteOrigin } = input.change;
  const bind = (sql: string, ...args: unknown[]): ISqlStatement => database.prepare(sql).bind(...args);
  const assertChanged = () => database.prepare('INSERT INTO project_io_assert (required) SELECT NULL WHERE changes() <> 1');
  const resourceId = existing?.ownership.resourceId ?? crypto.randomUUID();
  const newRev = existing?.nextRev ?? 1;
  const originJSON = paletteOrigin ? JSON.stringify(paletteOrigin) : null;
  const statements: ISqlStatement[] = [];
  if (existing) {
    if (existing.liveRev !== null) {
      statements.push(bind(`UPDATE project_content_versions SET status = 'archived' WHERE project_id = ? AND resource_id = ?
        AND rev = ? AND status = 'published'`, project.id, resourceId, existing.liveRev), assertChanged());
    }
    statements.push(bind(`UPDATE project_content_entities SET live_rev = ?, next_rev = ?, locked = ?, type = ?, endpoint = ?, palette_origin_json = ?
      WHERE project_id = ? AND resource_id = ? AND kind = ? AND name = ? AND deleted = 0 AND
      live_rev IS ? AND next_rev = ?
      AND json_extract(palette_origin_json, '$.palette') IS ?
      AND json_extract(palette_origin_json, '$.entry') IS ?
      AND json_extract(palette_origin_json, '$.version') IS ?
      AND EXISTS (
        SELECT 1 FROM resource_ownership r WHERE r.project_id = ? AND r.resource_id = ?
        AND r.incarnation = ? AND r.access_version = ? AND r.state = 'live'
      )`, newRev, newRev + 1, Number(locked), type, endpoint, originJSON,
    project.id, resourceId, incoming.kind, incoming.name, existing.liveRev, newRev,
    originField(existing, 'palette'), originField(existing, 'entry'), originField(existing, 'version'),
    project.id, resourceId,
    existing.ownership.incarnation, existing.ownership.accessVersion), assertChanged());
  } else {
    statements.push(
      bind(`INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state)
        VALUES (?, ?, ?, ?, ?, 'common', 1, 'live')`, project.id, resourceId, incoming.kind, entryKey(incoming), crypto.randomUUID()),
      bind(`INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, palette_origin_json, deleted)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`, project.id, resourceId, incoming.kind, incoming.name, newRev, newRev + 1, Number(locked), type, endpoint, originJSON),
    );
  }
  statements.push(bind(`INSERT INTO project_content_versions
    (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms)
    VALUES (?, ?, ?, 'published', ?, ?, ?, ?, ?)`, project.id, resourceId, newRev, blob.key, blob.sha256, pattern,
  JSON.stringify(rootsEntryOf(incoming.kind, incoming.document, { variantTiles: input.variantTiles })), now));
  if (pattern) statements.push(bind('DELETE FROM project_content_gone WHERE project_id = ? AND pattern = ?', project.id, pattern));
  return statements;
}

/** Project publication changes are guarded by the primary SQL head and exact resource identities. */
export async function commitPageBundleChanges(input: {
  readonly database: ISqlDatabase;
  readonly manifests: SqlContentManifest;
  readonly store: IStoreCapability;
  readonly project: IProjectRecord;
  readonly revision: number | null;
  readonly changes: readonly ISystemPageChange[];
  readonly variantTiles?: ReadonlyMap<string, string>;
  readonly guards?: readonly ISqlStatement[];
}): Promise<void> {
  const { database, manifests, store, project, revision } = input;
  const writes = input.changes.filter((change) => change.operation !== 'unchanged');
  for (const change of writes) await putImmutableBlob(store, change.incoming.document);
  const mediaSql = new SqlMediaLibrary(database);
  const indexed = await Promise.all(writes.map(async ({ blob, incoming }) => ({
    blobKey: blob.key, refs: await resolveDocumentMediaRefs(mediaSql, project.id, incoming.document),
  })));
  await mediaSql.index(project.id, indexed);
  const bind = (sql: string, ...args: unknown[]): ISqlStatement => database.prepare(sql).bind(...args);
  const assertChanged = () => database.prepare('INSERT INTO project_io_assert (required) SELECT NULL WHERE changes() <> 1');
  const isReady = 'EXISTS (SELECT 1 FROM projects p WHERE p.id = ? AND p.subdomain = ? AND p.ready = 1 AND p.status = \'active\')';
  const now = Date.now();
  const generation = crypto.randomUUID();
  const head = revision === null
    ? bind(`INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms)
      SELECT ?, 1, ?, '{}', 0, ? WHERE ${isReady} ON CONFLICT (project_id) DO NOTHING`,
    project.id, generation, now, project.id, project.subdomain)
    : bind(`UPDATE project_content_heads SET revision = revision + 1, generation = ?, updated_at_ms = ?
      WHERE project_id = ? AND revision = ? AND ${isReady}`, generation, now, project.id, revision, project.id, project.subdomain);
  const statements: ISqlStatement[] = [...input.guards ?? [], head, assertChanged()];
  for (const change of writes) statements.push(...pageVersionStatements({ database, project, change, now, variantTiles: input.variantTiles }));
  if (writes.length) await commitSystemPagesBatch({ database, manifests, projectId: project.id, revision, statements });
  // A retry with identical documents must still finish projection after an interrupted release.
  await syncSiteManifest(store, manifests, project.id, (revision ?? 0) + Number(writes.length > 0));
}

export async function publishSystemPages(input: {
  readonly command: ReturnType<typeof systemPageCommand>;
  readonly database: ISqlDatabase;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly fetch: typeof fetch;
}): Promise<ISystemPageReceipt> {
  const { command, database } = input;
  const registry = new SqlRegistry(database);
  const palette = paletteOfSystemSite(command.site) ?? `@mosetta/${command.site}`;
  const [project, registered, cabinet] = await Promise.all([
    registry.bySubdomain(command.site), registry.palette(palette), registry.bySubdomain('platform'),
  ]);
  if (!project || project.status !== 'active' || !project.ready || project.mode !== 'shared') {
    throw new SystemPageError('NO_SYSTEM_SITE', `System site ${command.site} is not ready`, 404);
  }
  if (registered?.projectId !== project.id) throw new IdentityError('FORBIDDEN');
  const providers = input.providers(project);
  const manifests = new SqlContentManifest(database);
  const head = await manifests.readHead(project.id);
  const [pages, prefabs] = await Promise.all([
    manifests.listEntities(project.id, 'pages'), manifests.listEntities(project.id, 'prefabs'),
  ]);
  const bundle = await systemPageBundle({
    command, providers, namespace: project.namespace, disabled: new Set(project.disabledDistributions),
    cabinetOrigin: cabinet?.publicOrigin, existingPrefabs: new Set(prefabs.filter((one) => one.liveRev !== null).map((one) => one.name)),
    fetch: input.fetch,
  });
  const provider = providers.find((one) => one.store === 'content' && one.intent === 'read-write');
  if (!provider) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const store = new StoreCapabilityCore({ provider, mode: 'read-write' }, input.fetch);
  const migrated = command.site === 'platform' ? await platformRendererChanges(pages, bundle.entries, store, command.version) : [];
  const changes = calculateChanges([...bundle.entries, ...migrated], [...pages, ...prefabs]);
  const receipt = changes.map(({ incoming, existing, operation, locked, pattern }) => ({
    kind: incoming.kind, name: incoming.name, operation, locked, pattern,
    revision: operation === 'unchanged' ? existing?.liveRev : existing?.nextRev ?? 1,
  }));
  if (command.action === 'plan') return { digest: bundle.digest, changes: receipt };
  await commitPageBundleChanges({ database, manifests, store, project, revision: head?.revision ?? null, changes, variantTiles: bundle.variantTiles });
  return { digest: bundle.digest, changes: receipt };
}
