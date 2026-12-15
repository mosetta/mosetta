import { rootsEntryOf } from '@mosetta/content/roots';
import { IdentityError } from '@mosetta/identity';
import type { ProjectSecrets } from '@mosetta/server/secrets';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { StoreCapabilityCore } from '@mosetta/stores';
import type { IStoreCapability, IStoreConnector } from '@mosetta/stores';
import { SqlContentManifest } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { migrateOperatorGrants } from '../../platform/registryDatabase';
import type { IMigrateGrantsResult, IMigratedGrantRecord } from '../../platform/registryDatabase';
import { rebuildProjectManifests } from './manifestRebuild';
import { putImmutableBlob, syncSiteManifest } from './manifestSync';
import { migrateOperatorInternalDatabases } from './operatorInternalMigration';
import type { IMigrateInternalResult, IMigratedInternalProject } from './operatorInternalMigration';
import { loadLatestCatalogVersions, migrateOperatorPalettes, rewriteLegacyDoc } from './operatorLegacyRewriter';
import type { IMigratePalettesResult, IMigratedAttachmentRecord, IMigratedPaletteRecord } from './operatorLegacyRewriter';

export { migrateOperatorGrants, migrateOperatorInternalDatabases, migrateOperatorPalettes };
export type { IMigrateGrantsResult, IMigrateInternalResult, IMigratePalettesResult, IMigratedAttachmentRecord, IMigratedGrantRecord, IMigratedInternalProject, IMigratedPaletteRecord };

const SYSTEM_SECRET_SUBDOMAINS = ['platform', 'assistant', 'docs', 'landing'] as const;
const SYSTEM_CONTENT_SUBDOMAINS = ['platform', 'template', 'docs', 'landing', 'assistant'] as const;

export interface IMigratedScopeRecord {
  readonly subdomain: string;
  readonly fromScope: string;
  readonly toScope: string;
  readonly name: string;
}

export interface IMigrateScopesResult {
  readonly migrated: readonly IMigratedScopeRecord[];
}

export interface IMigratedContentProject {
  readonly id: string;
  readonly subdomain: string;
  readonly entities: readonly string[];
  readonly revision: number;
}

export interface IMigrateContentResult {
  readonly updated: readonly IMigratedContentProject[];
  readonly skipped: readonly string[];
}

interface IProjectRow {
  readonly id: string;
  readonly subdomain: string;
  readonly mode: string;
  readonly storage_bucket: string | null;
  readonly storage_prefix: string;
  readonly created_at: string;
  readonly public_origin: string | null;
  readonly namespace: string;
  readonly disabled_distributions: string | null;
  readonly ready: number;
}

interface ILiveEntityRow {
  readonly resource_id: string;
  readonly kind: 'pages' | 'prefabs';
  readonly name: string;
  readonly blob_key: string;
}

function projectRecordOf(row: IProjectRow): IProjectRecord {
  return {
    id: row.id,
    subdomain: row.subdomain,
    status: 'active',
    mode: row.mode as IProjectRecord['mode'],
    storage: { bucket: row.storage_bucket, prefix: row.storage_prefix },
    createdAt: row.created_at,
    publicOrigin: row.public_origin,
    namespace: row.namespace || row.subdomain,
    disabledDistributions: JSON.parse(row.disabled_distributions || '[]') as string[],
    ready: row.ready === 1,
  };
}

function pickUnusedSyntheticTile(entries: readonly { readonly scope: string }[], ns: string): string {
  for (let i = 0; i < 1000; i++) {
    const candidate = i === 0 ? 'scope-migration' : `scope-migration-${i}`;
    if (!entries.some((entry) => entry.scope === `/${ns}/${candidate}`)) return candidate;
  }
  return `scope-migration-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Operator-only migration: re-seals legacy `/<ns>` and `/<ns>/<tile>` secrets under `/@mosetta/<ns>`
 * so AES-GCM additional data matches package-native module scopes without exposing secret values.
 */
export async function migrateOperatorScopes(input: {
  readonly database: ISqlDatabase;
  readonly secrets: ProjectSecrets;
  readonly projectSubdomain?: string;
}): Promise<IMigrateScopesResult> {
  const targets = input.projectSubdomain ? [input.projectSubdomain] : [...SYSTEM_SECRET_SUBDOMAINS];
  const placeholders = targets.map(() => '?').join(', ');
  const { results } = await input.database.prepare(
    `SELECT id, subdomain, COALESCE(namespace, subdomain) AS namespace FROM projects WHERE subdomain IN (${placeholders}) AND status = 'active' AND ready = 1 ORDER BY subdomain`,
  ).bind(...targets).all<{ id: string; subdomain: string; namespace: string }>();

  const migrated: IMigratedScopeRecord[] = [];
  for (const project of results) {
    const ns = project.namespace.startsWith('@') ? project.subdomain : project.namespace;
    if (!ns || ns.startsWith('@')) continue;
    const entries = await input.secrets.list(project.id);
    const existing = new Set(entries.map((e) => `${e.scope}\n${e.name}`));
    const sources = ns === 'platform' ? ['@mosetta/cabinet', 'cabinet', ns] : [ns];
    for (const entry of entries) {
      const source = sources.find((name) => entry.scope === `/${name}` || entry.scope.startsWith(`/${name}/`));
      if (!source) continue;
      const toScope = `/@mosetta/${ns}${entry.scope.slice(source.length + 1)}`;
      if (existing.has(`${toScope}\n${entry.name}`)) continue;
      const tile = entry.scope.slice(source.length + 2) || pickUnusedSyntheticTile(entries, source);
      const plaintext = entry.secret ? await input.secrets.resolve(project.id, source, tile, entry.name) : (entry.value ?? '');
      if (plaintext === null) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const setRes = await input.secrets.set(project.id, { scope: toScope, name: entry.name, value: plaintext, secret: entry.secret }, entry.updatedBy);
      if (!setRes.ok) throw new IdentityError('INVALID_REQUEST');
      existing.add(`${toScope}\n${entry.name}`);
      migrated.push({ subdomain: project.subdomain, fromScope: entry.scope, toScope, name: entry.name });
    }
  }
  return { migrated };
}

async function migrateProjectEntities(input: {
  readonly database: ISqlDatabase;
  readonly manifests: SqlContentManifest;
  readonly store: IStoreCapability;
  readonly project: IProjectRecord;
  readonly latestVersions: ReadonlyMap<string, string>;
}): Promise<IMigratedContentProject | null> {
  const { database, manifests, store, project, latestVersions } = input;
  const rows = await database.prepare(
    'SELECT e.resource_id, e.kind, e.name, v.blob_key FROM project_content_entities e '
    + 'JOIN project_content_versions v ON v.project_id = e.project_id AND v.resource_id = e.resource_id AND v.rev = e.live_rev '
    + 'WHERE e.project_id = ? AND e.deleted = 0 AND e.live_rev IS NOT NULL ORDER BY e.kind, e.name',
  ).bind(project.id).all<ILiveEntityRow>();

  const nowMs = Date.now();
  const statements: ISqlStatement[] = [];
  const updatedEntities: string[] = [];
  for (const row of rows.results) {
    const res = await store.get(row.blob_key);
    if (!res.ok) {
      await res.body?.cancel();
      continue;
    }
    const rawDoc = await res.json().catch(() => null) as unknown;
    if (!rawDoc || typeof rawDoc !== 'object') continue;
    const rewritten = rewriteLegacyDoc(rawDoc, project.namespace, latestVersions);
    if (!rewritten.changed) continue;

    const uploaded = await putImmutableBlob(store, rewritten.value);
    const pattern = row.kind === 'pages' && typeof (rewritten.value as { pattern?: unknown }).pattern === 'string'
      ? (rewritten.value as { pattern: string }).pattern
      : null;
    const rootsEntryJson = JSON.stringify(rootsEntryOf(row.kind, rewritten.value));
    statements.push(
      database.prepare('UPDATE project_content_versions SET status = \'archived\' WHERE project_id = ? AND resource_id = ? AND status = \'published\'')
        .bind(project.id, row.resource_id),
      database.prepare(
        'INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms) '
        + 'SELECT e.project_id, e.resource_id, e.next_rev, \'published\', ?, ?, ?, ?, ? FROM project_content_entities e '
        + 'WHERE e.project_id = ? AND e.resource_id = ? AND e.deleted = 0',
      ).bind(uploaded.key, uploaded.sha256, pattern, rootsEntryJson, nowMs, project.id, row.resource_id),
      database.prepare('UPDATE project_content_entities SET live_rev = next_rev, next_rev = next_rev + 1 WHERE project_id = ? AND resource_id = ? AND deleted = 0')
        .bind(project.id, row.resource_id),
    );
    updatedEntities.push(`${row.kind}/${row.name}`);
  }
  if (statements.length === 0) return null;

  const head = await manifests.readHead(project.id);
  const nextRevision = (head?.revision ?? 0) + 1;
  statements.push(
    database.prepare(
      'INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms) '
      + 'VALUES (?, 1, ?, \'{}\', 0, ?) ON CONFLICT (project_id) DO UPDATE SET '
      + 'revision = project_content_heads.revision + 1, generation = excluded.generation, updated_at_ms = excluded.updated_at_ms',
    ).bind(project.id, `${nextRevision}-${crypto.randomUUID()}`, nowMs),
  );
  await database.batch(statements);
  const synced = await syncSiteManifest(store, manifests, project.id, nextRevision);
  return { id: project.id, subdomain: project.subdomain, entities: updatedEntities, revision: synced.revision };
}

/**
 * Operator-only migration: rewrites legacy module refs in live `project_content_entities`
 * (including `locked = 1` workbench pages), publishes immutable blobs, and syncs `manifest.json`.
 */
export async function migrateOperatorContent(input: {
  readonly database: ISqlDatabase;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly openStore: (project: IProjectRecord) => IStoreCapability | null;
  readonly contentFetch: typeof fetch;
  readonly projectId?: string;
  readonly projectSubdomain?: string;
}): Promise<IMigrateContentResult> {
  const rows = input.projectId
    ? await input.database.prepare('SELECT id, subdomain, mode, storage_bucket, storage_prefix, created_at, public_origin, namespace, disabled_distributions, ready FROM projects WHERE id = ? AND status = \'active\' AND ready = 1').bind(input.projectId).all<IProjectRow>()
    : await (async () => {
      const targets = input.projectSubdomain ? [input.projectSubdomain] : [...SYSTEM_CONTENT_SUBDOMAINS];
      const placeholders = targets.map(() => '?').join(', ');
      return input.database.prepare(
        `SELECT id, subdomain, mode, storage_bucket, storage_prefix, created_at, public_origin, namespace, disabled_distributions, ready FROM projects WHERE subdomain IN (${placeholders}) AND status = 'active' AND ready = 1 ORDER BY subdomain`,
      ).bind(...targets).all<IProjectRow>();
    })();

  if (rows.results.length === 0) return { updated: [], skipped: [] };
  const manifests = new SqlContentManifest(input.database);
  const latestVersions = await loadLatestCatalogVersions(input.providers, input.contentFetch, projectRecordOf(rows.results[0]));
  const updated: IMigratedContentProject[] = [];
  const skipped: string[] = [];

  for (const row of rows.results) {
    const project = projectRecordOf(row);
    const store = input.openStore(project);
    if (!store) {
      skipped.push(project.subdomain);
      continue;
    }
    const migrated = await migrateProjectEntities({ database: input.database, manifests, store, project, latestVersions });
    if (migrated) updated.push(migrated);
    else skipped.push(project.subdomain);
  }
  return { updated, skipped };
}

const optTrimmed = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

const contentStoreFor = (
  providers: (project: IProjectRecord) => readonly IStoreConnector[],
  contentFetch: typeof fetch,
) => (project: IProjectRecord): IStoreCapability | null => {
  const provider = providers(project).find((one) => one.store === 'content');
  return provider ? new StoreCapabilityCore({ provider, mode: 'read-write' }, contentFetch) : null;
};

const wantFlag = (raw: Record<string, unknown> | null, search: URLSearchParams, name: string): boolean => raw?.[name] === true || search.get(name) === '1';

const mergeMigrated = (
  scopes: IMigrateScopesResult | null,
  grants: IMigrateGrantsResult | null,
): readonly (IMigratedScopeRecord | IMigratedGrantRecord)[] | undefined => {
  if (scopes && grants) return [...scopes.migrated, ...grants.migrated];
  return grants?.migrated ?? scopes?.migrated;
};

const checkMigrationPrereqs = (
  flags: { readonly wantScopes: boolean; readonly wantInternal: boolean },
  input: { readonly secrets: ProjectSecrets | null; readonly internalDatabase?: unknown; readonly internalMigrations?: readonly unknown[] },
): Response | null => {
  if (flags.wantScopes && !input.secrets) {
    return Response.json({ ok: false, error: { code: 'NO_SECRETS', message: 'Host secrets store is not configured' } }, { status: 503 });
  }
  if (flags.wantInternal && (!input.internalDatabase || !input.internalMigrations?.length)) {
    return Response.json({ ok: false, error: { code: 'NO_INTERNAL_DATABASE', message: 'Host internal database migrations are not configured' } }, { status: 503 });
  }
  return null;
};

/** Dispatches `/internal/platform/content/rebuild-manifests` and `/internal/platform/operator/migrate`. */
export async function runOperatorMigrationRequest(input: {
  readonly request: Request;
  readonly isRebuild: boolean;
  readonly database: ISqlDatabase;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly contentFetch: typeof fetch;
  readonly secrets: ProjectSecrets | null;
  readonly internalDatabase?: (projectId: string) => IDatabaseRpc | null;
  readonly internalMigrations?: Parameters<IDatabaseRpc['migrate']>[0];
}): Promise<Response> {
  const raw = await input.request.json().catch(() => null) as Record<string, unknown> | null;
  const search = new URL(input.request.url).searchParams;
  const projectId = optTrimmed(raw?.projectId);
  const projectSubdomain = optTrimmed(raw?.projectSubdomain);
  const openStore = contentStoreFor(input.providers, input.contentFetch);
  if (input.isRebuild) {
    return Response.json({ ok: true, ...(await rebuildProjectManifests({ database: input.database, projectId, openStore })) }, { headers: { 'cache-control': 'private, no-store' } });
  }
  const wantScopes = wantFlag(raw, search, 'migrateScopes');
  const wantInternal = wantFlag(raw, search, 'migrateInternal');
  const blocked = checkMigrationPrereqs({ wantScopes, wantInternal }, input);
  if (blocked) return blocked;
  const scopes = wantScopes ? await migrateOperatorScopes({ database: input.database, secrets: input.secrets!, projectSubdomain }) : null;
  const content = wantFlag(raw, search, 'migrateContent') ? await migrateOperatorContent({ database: input.database, providers: input.providers, openStore, contentFetch: input.contentFetch, projectId, projectSubdomain }) : null;
  const grants = wantFlag(raw, search, 'migrateGrants') ? await migrateOperatorGrants({ database: input.database, projectId }) : null;
  const palettes = wantFlag(raw, search, 'migratePalettes') ? await migrateOperatorPalettes({ database: input.database }) : null;
  const internalDatabases = wantInternal ? await migrateOperatorInternalDatabases({ database: input.database, openInternal: input.internalDatabase!, migrations: input.internalMigrations!, projectId, projectSubdomain }) : null;
  const manifests = wantFlag(raw, search, 'rebuildManifests') ? await rebuildProjectManifests({ database: input.database, projectId, openStore }) : null;
  const migrated = mergeMigrated(scopes, grants);
  return Response.json({ ok: true, ...(migrated ? { migrated } : {}), ...content, ...palettes, ...(internalDatabases ? { internalDatabases } : {}), ...(manifests ? { manifests } : {}) }, { headers: { 'cache-control': 'private, no-store' } });
}
