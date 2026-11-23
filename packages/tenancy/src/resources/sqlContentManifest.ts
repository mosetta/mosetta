import {
  blobPath,
  DRAFT_ID_RE,
  EMPTY_ROOTS,
  ENTITY_NAME_RE,
  isBlobPath,
  parseRoots,
  sortManifestRoutes,
} from '@mosetta/content';
import type {
  ContentKind,
  IContentMeta,
  IRootsEntry,
  ISiteManifest,
  ISiteManifestConfig,
  ISiteManifestIcon,
  ISiteManifestPrefab,
  ISiteManifestRoute,
  PrefabType,
  RevisionStatus,
} from '@mosetta/content';
import { AccessPassPolicy, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { ISqlDatabase, ISqlStatement } from '../sql';
import type { IResourceAuthorityCheck, IResourceOwnership } from './model';
import {
  RESOURCE_AUTHORITY_CTE,
  RESOURCE_CURRENT_GUARD,
  RESOURCE_FAMILY_GUARD,
  RESOURCE_SQL_NOW,
} from './reserveSql';
import { SqlResourceOwnership } from './sqlOwnership';
import type { IResourceOwnershipRow } from './sqlOwnership';

const SHA256_RE = /^[a-f0-9]{64}$/;
const ICON_TAG_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ACCESS_VERSION = 9007199254740991;
const MAX_SEED_ENTITIES = 256;
const MAX_LEASE_ASSETS = 128;

// Keep the audited SQLite guard fragments intact with bounded Boolean AST depth.
const LIVE_AUTHORITY_WHERE = `(1 = 1 ${RESOURCE_CURRENT_GUARD}) AND (1 = 1 ${RESOURCE_FAMILY_GUARD})`;
const AUTHORITY_EXISTS_SQL = `SELECT 1 FROM input i, clock t
JOIN projects p ON p.id = ?
JOIN project_access_versions v ON v.project_id = p.id
JOIN project_resource_catalogues c ON c.project_id = p.id
JOIN identity_sessions s ON s.id = json_extract(i.authority, '$.proof.sessionId')
WHERE ${LIVE_AUTHORITY_WHERE}`;
const AUTHORITY_GATE_SQL = `${RESOURCE_AUTHORITY_CTE}INSERT INTO project_io_assert (required)
SELECT NULL WHERE NOT EXISTS (${AUTHORITY_EXISTS_SQL})`;
const ASSERT_CHANGED_SQL = 'INSERT INTO project_io_assert (required) SELECT NULL WHERE changes() <> 1';

export type TContentManifestFailure = { readonly ok: false; readonly code: 'FORBIDDEN' }
  | { readonly ok: false; readonly code: 'CONFLICT'; readonly currentSeq?: number }
  | { readonly ok: false; readonly code: 'NOT_FOUND' }
  | { readonly ok: false; readonly code: 'EXISTS' }
  | { readonly ok: false; readonly code: 'LOCKED' };

export interface IContentHeadRecord {
  readonly projectId: string;
  readonly revision: number;
  readonly generation: string;
  readonly config: ISiteManifestConfig;
  readonly icon: ISiteManifestIcon | null;
  readonly syncedRevision: number;
  readonly manifestEtag: string | null;
  readonly updatedAtMs: number;
}

export interface IContentVersionRecord {
  readonly rev: number;
  readonly status: RevisionStatus;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly pattern: string | null;
  readonly rootsEntry: IRootsEntry | null;
  readonly createdAtMs: number;
}

export interface IContentDraftRecord {
  readonly draftId: string;
  readonly seq: number;
  readonly baseRev: number | null;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly createdAt: string | null;
  readonly title: string | null;
  readonly pattern: string | null;
  readonly updatedAtMs: number;
}

export interface IContentEntityRecord {
  readonly ownership: IResourceOwnership;
  readonly kind: ContentKind;
  readonly name: string;
  readonly liveRev: number | null;
  readonly nextRev: number;
  readonly locked: boolean;
  readonly type: PrefabType | null;
  readonly endpoint: 'handler' | 'action' | null;
  readonly names: Readonly<Record<string, string>> | null;
  readonly deleted: boolean;
  readonly meta: IContentMeta;
  readonly versions: readonly IContentVersionRecord[];
  readonly drafts: readonly IContentDraftRecord[];
}

export interface IContentSeedVersion {
  readonly rev: number;
  readonly status: RevisionStatus;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly pattern?: string | null;
  readonly rootsEntry?: IRootsEntry | null;
  readonly createdAtMs?: number;
}

export interface IContentSeedDraft {
  readonly draftId: string;
  readonly seq: number;
  readonly baseRev?: number | null;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly createdAt?: string | null;
  readonly title?: string | null;
  readonly pattern?: string | null;
  readonly updatedAtMs?: number;
}

export interface IContentSeedEntity {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly scopeId: string;
  readonly kind: ContentKind;
  readonly name: string;
  readonly liveRev?: number | null;
  readonly nextRev?: number;
  readonly locked?: boolean;
  readonly type?: PrefabType | null;
  readonly endpoint?: 'handler' | 'action' | null;
  readonly names?: Readonly<Record<string, string>> | null;
  readonly versions?: readonly IContentSeedVersion[];
  readonly drafts?: readonly IContentSeedDraft[];
}

export interface IContentSeedInitialInput {
  readonly projectId: string;
  readonly generation: string;
  readonly revision?: number;
  readonly config?: ISiteManifestConfig;
  readonly icon?: ISiteManifestIcon | null;
  readonly entities: readonly IContentSeedEntity[];
  readonly gone?: readonly string[];
  readonly nowMs?: number;
}

export interface IContentCreateInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly scopeId: string;
  readonly kind: ContentKind;
  readonly name: string;
  readonly locked?: boolean;
  readonly type?: PrefabType | null;
  readonly endpoint?: 'handler' | 'action' | null;
  readonly initialDraft?: {
    readonly draftId: string;
    readonly blobKey: string;
    readonly blobSha256: string;
    readonly createdAt?: string | null;
    readonly title?: string | null;
    readonly pattern?: string | null;
  };
  readonly nowMs?: number;
}

export type TContentCreateResult = { readonly ok: true; readonly ownership: IResourceOwnership; readonly draftId?: string }
  | TContentManifestFailure;

export interface IContentSaveDraftInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly draftId: string;
  readonly expectedSeq: number;
  readonly baseRev?: number | null;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly createdAt?: string | null;
  readonly title?: string | null;
  readonly pattern?: string | null;
  readonly nowMs?: number;
}

export type TContentSaveDraftResult = { readonly ok: true; readonly seq: number }
  | TContentManifestFailure;

export interface IContentForkDraftInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly draftId: string;
  readonly baseRev?: number | null;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly createdAt?: string | null;
  readonly title?: string | null;
  readonly pattern?: string | null;
  readonly nowMs?: number;
}

export type TContentForkDraftResult = { readonly ok: true; readonly draftId: string; readonly seq: 1 }
  | TContentManifestFailure;

export interface IContentDiscardDraftInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly draftId: string;
}

export type TContentDiscardDraftResult = { readonly ok: true }
  | TContentManifestFailure;

export interface IContentManifestPublishInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly blobKey: string;
  readonly blobSha256: string;
  readonly pattern?: string | null;
  readonly rootsEntry?: IRootsEntry | null;
  readonly generation: string;
  readonly draftId?: string;
  readonly title?: string | null;
  readonly type?: PrefabType | null;
  readonly endpoint?: 'handler' | 'action' | null;
  readonly nowMs?: number;
}

export type TContentPublishResult = {
  readonly ok: true;
  readonly rev: number;
  readonly revision: number;
  readonly generation: string;
  readonly manifest: ISiteManifest;
}
  | TContentManifestFailure;

export interface IContentDeleteEntityInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly generation: string;
  readonly nowMs?: number;
}

export type TContentDeleteEntityResult = {
  readonly ok: true;
  readonly wasLive: boolean;
  readonly revision: number;
  readonly generation: string;
  readonly manifest: ISiteManifest;
}
  | TContentManifestFailure;

export interface IContentMoveEntityInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly scopeId: string;
  readonly name?: string;
  readonly generation: string;
  readonly nowMs?: number;
}

export type TContentMoveEntityResult = {
  readonly ok: true;
  readonly accessVersion: number;
  readonly wasLive: boolean;
  readonly revision: number;
  readonly generation: string;
  readonly manifest: ISiteManifest;
}
  | TContentManifestFailure;

export interface IContentSetIconInput {
  readonly projectId: string;
  readonly tag: string;
  readonly type: string;
  readonly generation: string;
  readonly nowMs?: number;
}

export interface IContentRemoveIconInput {
  readonly projectId: string;
  readonly generation: string;
  readonly nowMs?: number;
}

export interface IContentUpdateConfigInput {
  readonly projectId: string;
  readonly config: ISiteManifestConfig;
  readonly generation: string;
  readonly nowMs?: number;
}

export interface IContentBumpGenerationInput {
  readonly projectId: string;
  readonly generation: string;
  readonly nowMs?: number;
}

export type TContentHeadMutationResult = {
  readonly ok: true;
  readonly revision: number;
  readonly generation: string;
  readonly manifest: ISiteManifest;
}
  | TContentManifestFailure;

export interface IContentPreviewLeaseAsset {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly version: string;
  readonly sha256: string;
}

export interface ICreatePreviewLeaseDirectInput {
  readonly leaseId: string;
  readonly projectId: string;
  readonly pageResourceId: string;
  readonly pageIncarnation: string;
  readonly pageAccessVersion: number;
  readonly previewToken: string;
  readonly assets: readonly IContentPreviewLeaseAsset[];
  readonly expiresAtMs: number;
}

export type TCreatePreviewLeaseDirectResult = { readonly ok: true; readonly leaseId: string }
  | TContentManifestFailure;

interface IHeadRow {
  project_id: string;
  revision: number;
  generation: string;
  config_json: string;
  icon_tag: string | null;
  icon_type: string | null;
  synced_revision: number;
  manifest_etag: string | null;
  updated_at_ms: number;
}

interface IEntityJoinedRow extends IResourceOwnershipRow {
  entity_kind: ContentKind;
  entity_name: string;
  live_rev: number | null;
  next_rev: number;
  locked: number;
  entity_type: PrefabType | null;
  entity_endpoint: 'handler' | 'action' | null;
  names_json: string | null;
  deleted: number;
}

interface IVersionRow {
  resource_id: string;
  rev: number;
  status: RevisionStatus;
  blob_key: string;
  blob_sha256: string;
  pattern: string | null;
  roots_entry_json: string | null;
  created_at_ms: number;
}

interface IDraftRow {
  resource_id: string;
  draft_id: string;
  seq: number;
  base_rev: number | null;
  blob_key: string;
  blob_sha256: string;
  created_at: string | null;
  title: string | null;
  pattern: string | null;
  updated_at_ms: number;
}

interface ILiveManifestRow {
  kind: ContentKind;
  name: string;
  live_rev: number;
  type: PrefabType | null;
  endpoint: 'handler' | 'action' | null;
  blob_key: string;
  pattern: string | null;
  roots_entry_json: string | null;
}

function isArrayValue(value: unknown): boolean {
  return Array.isArray(value);
}

function isKind(value: unknown): value is ContentKind {
  return value === 'pages' || value === 'prefabs';
}

function isPrefabType(value: unknown): value is PrefabType {
  return value === 'page' || value === 'unit';
}

function isEndpointKind(value: unknown): value is 'handler' | 'action' {
  return value === 'handler' || value === 'action';
}

function assertBlobPair(blobKey: string, blobSha256: string): void {
  if (!SHA256_RE.test(blobSha256) || !isBlobPath(blobKey) || blobKey !== blobPath(blobSha256)) {
    throw new IdentityError('INVALID_REQUEST');
  }
}

function assertPositiveInt(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new IdentityError('INVALID_REQUEST');
}

function assertNonNegativeInt(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new IdentityError('INVALID_REQUEST');
}

function assertEntityName(name: string): void {
  if (typeof name !== 'string' || !ENTITY_NAME_RE.test(name)) throw new IdentityError('INVALID_REQUEST');
}

function assertDraftId(draftId: string): void {
  if (typeof draftId !== 'string' || !DRAFT_ID_RE.test(draftId)) throw new IdentityError('INVALID_REQUEST');
}

function assertPattern(pattern: string | null | undefined): string | null {
  if (pattern === undefined || pattern === null) return null;
  if (typeof pattern !== 'string' || !pattern.startsWith('/') || pattern.length > 512) {
    throw new IdentityError('INVALID_REQUEST');
  }
  return pattern;
}

function normalizeConfig(raw: unknown): ISiteManifestConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const data = raw as Record<string, unknown>;
  const ignored = Array.isArray(data.ignoredQueryParams)
    ? data.ignoredQueryParams.filter((one): one is string => typeof one === 'string' && one.length > 0)
    : undefined;
  return {
    ...(data.languages !== undefined ? { languages: data.languages } : {}),
    ...(typeof data.namespace === 'string' || data.namespace === null ? { namespace: data.namespace } : {}),
    ...(ignored !== undefined ? { ignoredQueryParams: ignored } : {}),
  };
}

function parseConfigJson(json: string): ISiteManifestConfig {
  try {
    return normalizeConfig(JSON.parse(json) as unknown);
  } catch {
    return {};
  }
}

function parseNamesJson(json: string | null): Readonly<Record<string, string>> | null {
  if (!json) return null;
  try {
    const raw = JSON.parse(json) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === 'string') out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

function parseRootsEntryJson(json: string | null): IRootsEntry | null {
  if (!json) return null;
  try {
    const raw = JSON.parse(json) as unknown;
    const parsed = parseRoots({ pages: { entry: raw } });
    return parsed.pages.entry ?? null;
  } catch {
    return null;
  }
}

function serializeRootsEntry(entry: IRootsEntry | null | undefined): string | null {
  if (entry === undefined || entry === null) return null;
  return JSON.stringify(entry);
}

/** Sanitize and validate an authority check so raw credentials can never enter SQL bindings. */
function serializeAuthority(source: IResourceAuthorityCheck): string {
  const proof = source?.proof;
  let catalogue: IResourceAuthorityCheck['catalogue'];
  try {
    catalogue = ProjectCataloguePolicy.witness(source?.catalogue);
  } catch {
    throw new IdentityError('INVALID_REQUEST');
  }
  if (!proof
    || !AccessPassPolicy.text(proof.issuer, 2048)
    || !AccessPassPolicy.text(proof.audience, 512)
    || !AccessPassPolicy.text(proof.personId)
    || !AccessPassPolicy.text(proof.sessionId)
    || !AccessPassPolicy.text(proof.tokenId)
    || !AccessPassPolicy.kind(proof.kind)
    || !AccessPassPolicy.chain(proof.via)
    || !Number.isSafeInteger(proof.issuedAt) || proof.issuedAt < 0
    || !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= proof.issuedAt
    || (proof.kind === 'session' ? proof.grantId !== undefined || proof.parentTokenId !== undefined : !AccessPassPolicy.text(proof.grantId))
    || (proof.kind === 'delegated' ? !AccessPassPolicy.text(proof.parentTokenId) : proof.parentTokenId !== undefined)
    || !Number.isSafeInteger(source.accessRevision) || source.accessRevision < 0
    || typeof source.cacheable !== 'boolean'
    || ![source.checkedAtMs, source.decisionDeadlineMs, source.sourceDeadlineMs].every((one) => Number.isSafeInteger(one) && one >= 0)
    || source.sourceDeadlineMs <= source.checkedAtMs
    || (source.cacheable ? source.decisionDeadlineMs <= source.checkedAtMs : source.decisionDeadlineMs !== source.checkedAtMs)
    || !SHA256_RE.test(source.ceilingDigest)) {
    throw new IdentityError('INVALID_REQUEST');
  }
  const sourcePolicy = source.sourcePolicy;
  if (sourcePolicy !== undefined && (!sourcePolicy
    || !['personal', 'platform', 'content'].includes(sourcePolicy.slot)
    || Object.keys(sourcePolicy).some((key) => !['slot', 'deploymentId', 'revision', 'pinId'].includes(key))
    || !AccessPassPolicy.text(sourcePolicy.deploymentId, 512)
    || !Number.isSafeInteger(sourcePolicy.revision) || sourcePolicy.revision < 1
    || !SHA256_RE.test(sourcePolicy.pinId))) {
    throw new IdentityError('INVALID_REQUEST');
  }
  const clean: IResourceAuthorityCheck = {
    ...(sourcePolicy ? { sourcePolicy: { slot: sourcePolicy.slot, deploymentId: sourcePolicy.deploymentId, revision: sourcePolicy.revision, pinId: sourcePolicy.pinId } } : {}),
    catalogue,
    proof: {
      issuer: proof.issuer,
      audience: proof.audience,
      personId: proof.personId,
      sessionId: proof.sessionId,
      tokenId: proof.tokenId,
      kind: proof.kind,
      issuedAt: proof.issuedAt,
      expiresAt: proof.expiresAt,
      via: [...proof.via],
      ...(proof.grantId === undefined ? {} : { grantId: proof.grantId }),
      ...(proof.parentTokenId === undefined ? {} : { parentTokenId: proof.parentTokenId }),
    },
    accessRevision: source.accessRevision,
    checkedAtMs: source.checkedAtMs,
    decisionDeadlineMs: source.decisionDeadlineMs,
    sourceDeadlineMs: source.sourceDeadlineMs,
    cacheable: source.cacheable,
    ceilingDigest: source.ceilingDigest,
  };
  return JSON.stringify(clean);
}

function isBatchGuardError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /project_io_assert|constraint failed|invalid resource ownership transition/i.test(message);
}

function versionOf(row: IVersionRow): IContentVersionRecord {
  return {
    rev: row.rev,
    status: row.status,
    blobKey: row.blob_key,
    blobSha256: row.blob_sha256,
    pattern: row.pattern,
    rootsEntry: parseRootsEntryJson(row.roots_entry_json),
    createdAtMs: row.created_at_ms,
  };
}

function draftOf(row: IDraftRow): IContentDraftRecord {
  return {
    draftId: row.draft_id,
    seq: row.seq,
    baseRev: row.base_rev,
    blobKey: row.blob_key,
    blobSha256: row.blob_sha256,
    createdAt: row.created_at,
    title: row.title,
    pattern: row.pattern,
    updatedAtMs: row.updated_at_ms,
  };
}

function entityOf(
  row: IEntityJoinedRow,
  versions: readonly IContentVersionRecord[],
  drafts: readonly IContentDraftRecord[],
): IContentEntityRecord {
  const ownership = SqlResourceOwnership.of(row);
  const names = parseNamesJson(row.names_json);
  const locked = row.locked === 1;
  const versionMap: Record<string, RevisionStatus> = {};
  for (const version of versions) versionMap[String(version.rev)] = version.status;
  const meta: IContentMeta = {
    scopeId: ownership.scopeId ?? '',
    accessVersion: ownership.accessVersion,
    live: row.live_rev,
    versions: versionMap,
    ...(names ? { names } : {}),
    ...(row.entity_type ? { type: row.entity_type } : {}),
    ...(locked ? { locked: true } : {}),
    ...(row.entity_endpoint ? { endpoint: row.entity_endpoint } : {}),
  };
  return {
    ownership,
    kind: row.entity_kind,
    name: row.entity_name,
    liveRev: row.live_rev,
    nextRev: row.next_rev,
    locked,
    type: row.entity_type,
    endpoint: row.entity_endpoint,
    names,
    deleted: row.deleted === 1,
    meta,
    versions,
    drafts,
  };
}

/**
 * Lock-free SQLite content control plane over immutable R2 blobs.
 * Every authorized mutation runs in one atomic `db.batch()` gated by live SQLite authority guards.
 */
export class SqlContentManifest {
  constructor(private readonly db: ISqlDatabase, private readonly now: () => number = Date.now) {}

  private authorityGate(authorityJson: string, projectId: string): ISqlStatement {
    return this.db.prepare(AUTHORITY_GATE_SQL).bind(authorityJson, '{}', '', '', projectId);
  }

  private assertChanged(): ISqlStatement {
    return this.db.prepare(ASSERT_CHANGED_SQL);
  }

  private async isAuthorityLive(authorityJson: string, projectId: string): Promise<boolean> {
    const row = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}${AUTHORITY_EXISTS_SQL}`)
      .bind(authorityJson, '{}', '', '', projectId)
      .first<Record<string, unknown>>();
    return row !== null;
  }

  private async readOwnershipAndEntity(projectId: string, resourceId: string): Promise<{
    ownership: IResourceOwnership | null;
    entity: { deleted: number; locked: number; kind: ContentKind; name: string } | null;
  }> {
    const ownershipRow = await this.db.prepare('SELECT * FROM resource_ownership WHERE project_id = ? AND resource_id = ?')
      .bind(projectId, resourceId)
      .first<IResourceOwnershipRow>();
    const entityRow = await this.db.prepare('SELECT deleted, locked, kind, name FROM project_content_entities WHERE project_id = ? AND resource_id = ?')
      .bind(projectId, resourceId)
      .first<{ deleted: number; locked: number; kind: ContentKind; name: string }>();
    return {
      ownership: ownershipRow ? SqlResourceOwnership.of(ownershipRow) : null,
      entity: entityRow,
    };
  }

  /** Atomic bootstrap seed for a brand-new `ready = 0` project (`createSite`). */
  async seedInitial(input: IContentSeedInitialInput): Promise<ISiteManifest> {
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || typeof input.generation !== 'string' || input.generation.length > 256
      || !isArrayValue(input.entities) || input.entities.length > MAX_SEED_ENTITIES) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const entities: readonly IContentSeedEntity[] = input.entities;
    const revision = input.revision ?? (entities.some((one) => one.liveRev != null) ? 1 : 0);
    assertNonNegativeInt(revision);
    const nowMs = input.nowMs ?? this.now();
    assertNonNegativeInt(nowMs);
    const config = normalizeConfig(input.config ?? {});
    const icon = input.icon ?? null;
    if (icon !== null && (!ICON_TAG_RE.test(icon.tag) || !AccessPassPolicy.text(icon.type, 128))) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const gone = input.gone ?? [];
    const uniqueGone = new Set<string>();
    for (const pattern of gone) {
      const checked = assertPattern(pattern);
      if (checked) uniqueGone.add(checked);
    }

    const seenIds = new Set<string>();
    const seenIncarnations = new Set<string>();
    const seenNames = new Set<string>();
    const statements: ISqlStatement[] = [
      this.db.prepare(
        'INSERT INTO project_content_heads (project_id, revision, generation, config_json, icon_tag, icon_type, synced_revision, manifest_etag, updated_at_ms) '
        + 'SELECT ?, ?, ?, ?, ?, ?, 0, NULL, ? '
        + 'WHERE EXISTS (SELECT 1 FROM projects WHERE id = ? AND status = \'active\' AND ready = 0)',
      ).bind(
        input.projectId,
        revision,
        input.generation,
        JSON.stringify(config),
        icon?.tag ?? null,
        icon?.type ?? null,
        nowMs,
        input.projectId,
      ),
      this.assertChanged(),
    ];

    for (const entity of entities) {
      if (!entity
        || !AccessPassPolicy.text(entity.resourceId, 512)
        || !AccessPassPolicy.text(entity.incarnation, 512)
        || !AccessPassPolicy.text(entity.scopeId, 512)
        || !isKind(entity.kind)
        || (entity.type !== undefined && entity.type !== null && !isPrefabType(entity.type))
        || (entity.endpoint !== undefined && entity.endpoint !== null && !isEndpointKind(entity.endpoint))) {
        throw new IdentityError('INVALID_REQUEST');
      }
      assertEntityName(entity.name);
      const nameKey = `${entity.kind}\0${entity.name}`;
      if (seenIds.has(entity.resourceId) || seenIncarnations.has(entity.incarnation) || seenNames.has(nameKey)) {
        throw new IdentityError('INVALID_REQUEST');
      }
      seenIds.add(entity.resourceId);
      seenIncarnations.add(entity.incarnation);
      seenNames.add(nameKey);

      const versions = entity.versions ?? [];
      let maxRev = 0;
      for (const version of versions) {
        assertPositiveInt(version.rev);
        if (version.status !== 'published' && version.status !== 'archived') throw new IdentityError('INVALID_REQUEST');
        assertBlobPair(version.blobKey, version.blobSha256);
        assertPattern(version.pattern);
        if (version.rev > maxRev) maxRev = version.rev;
      }
      const liveRev = entity.liveRev ?? null;
      if (liveRev !== null) assertPositiveInt(liveRev);
      const nextRev = entity.nextRev ?? Math.max(maxRev + 1, liveRev !== null ? liveRev + 1 : 1);
      assertPositiveInt(nextRev);
      const namesJson = entity.names && Object.keys(entity.names).length > 0 ? JSON.stringify(entity.names) : null;

      statements.push(
        this.db.prepare(
          'INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state) '
          + 'VALUES (?, ?, ?, ?, ?, ?, 1, \'live\')',
        ).bind(input.projectId, entity.resourceId, entity.kind, `${entity.kind}/${entity.name}`, entity.incarnation, entity.scopeId),
        this.db.prepare(
          'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, deleted) '
          + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
        ).bind(
          input.projectId,
          entity.resourceId,
          entity.kind,
          entity.name,
          liveRev,
          nextRev,
          entity.locked ? 1 : 0,
          entity.type ?? null,
          entity.endpoint ?? null,
          namesJson,
        ),
      );

      for (const version of versions) {
        const createdAtMs = version.createdAtMs ?? nowMs;
        assertNonNegativeInt(createdAtMs);
        statements.push(
          this.db.prepare(
            'INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms) '
            + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          ).bind(
            input.projectId,
            entity.resourceId,
            version.rev,
            version.status,
            version.blobKey,
            version.blobSha256,
            version.pattern ?? null,
            serializeRootsEntry(version.rootsEntry),
            createdAtMs,
          ),
        );
      }

      for (const draft of entity.drafts ?? []) {
        assertDraftId(draft.draftId);
        assertPositiveInt(draft.seq);
        if (draft.baseRev !== undefined && draft.baseRev !== null) assertPositiveInt(draft.baseRev);
        assertBlobPair(draft.blobKey, draft.blobSha256);
        assertPattern(draft.pattern);
        const updatedAtMs = draft.updatedAtMs ?? nowMs;
        assertNonNegativeInt(updatedAtMs);
        statements.push(
          this.db.prepare(
            'INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms) '
            + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          ).bind(
            input.projectId,
            entity.resourceId,
            draft.draftId,
            draft.seq,
            draft.baseRev ?? null,
            draft.blobKey,
            draft.blobSha256,
            draft.createdAt ?? null,
            draft.title ?? null,
            draft.pattern ?? null,
            updatedAtMs,
          ),
        );
      }
    }

    for (const pattern of uniqueGone) {
      statements.push(
        this.db.prepare('INSERT INTO project_content_gone (project_id, pattern) VALUES (?, ?)').bind(input.projectId, pattern),
      );
    }

    try {
      await this.db.batch(statements);
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    return this.buildManifest(input.projectId);
  }

  /** Atomically create a new content entity (and optional initial draft at seq=1) with live authority checks. */
  async create(authority: IResourceAuthorityCheck, input: IContentCreateInput): Promise<TContentCreateResult> {
    const authorityJson = serializeAuthority(authority);
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !AccessPassPolicy.text(input.resourceId, 512)
      || !AccessPassPolicy.text(input.incarnation, 512)
      || !AccessPassPolicy.text(input.scopeId, 512)
      || !isKind(input.kind)
      || (input.type !== undefined && input.type !== null && !isPrefabType(input.type))
      || (input.endpoint !== undefined && input.endpoint !== null && !isEndpointKind(input.endpoint))) {
      throw new IdentityError('INVALID_REQUEST');
    }
    assertEntityName(input.name);
    const nowMs = input.nowMs ?? this.now();
    assertNonNegativeInt(nowMs);

    const draft = input.initialDraft;
    if (draft) {
      assertDraftId(draft.draftId);
      assertBlobPair(draft.blobKey, draft.blobSha256);
      assertPattern(draft.pattern);
    }
    const lookupKey = `${input.kind}/${input.name}`;
    const statements: ISqlStatement[] = [
      this.authorityGate(authorityJson, input.projectId),
      this.db.prepare(
        'INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state) '
        + 'SELECT ?, ?, ?, ?, ?, ?, 1, \'live\' '
        + 'WHERE EXISTS (SELECT 1 FROM project_scopes WHERE project_id = ? AND id = ?) '
        + 'AND NOT EXISTS (SELECT 1 FROM resource_ownership WHERE project_id = ? AND kind = ? AND lookup_key = ? AND state = \'live\') '
        + 'AND NOT EXISTS (SELECT 1 FROM project_content_entities WHERE project_id = ? AND kind = ? AND name = ? AND deleted = 0)',
      ).bind(
        input.projectId,
        input.resourceId,
        input.kind,
        lookupKey,
        input.incarnation,
        input.scopeId,
        input.projectId,
        input.scopeId,
        input.projectId,
        input.kind,
        lookupKey,
        input.projectId,
        input.kind,
        input.name,
      ),
      this.assertChanged(),
      this.db.prepare(
        'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, deleted) '
        + 'VALUES (?, ?, ?, ?, NULL, 1, ?, ?, ?, NULL, 0)',
      ).bind(
        input.projectId,
        input.resourceId,
        input.kind,
        input.name,
        input.locked ? 1 : 0,
        input.type ?? null,
        input.endpoint ?? null,
      ),
    ];

    if (draft) {
      statements.push(
        this.db.prepare(
          'INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms) '
          + 'VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, ?)',
        ).bind(
          input.projectId,
          input.resourceId,
          draft.draftId,
          draft.blobKey,
          draft.blobSha256,
          draft.createdAt ?? null,
          draft.title ?? null,
          draft.pattern ?? null,
          nowMs,
        ),
      );
    }

    try {
      await this.db.batch(statements);
    } catch (error) {
      if (!isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (!(await this.isAuthorityLive(authorityJson, input.projectId))) return { ok: false, code: 'FORBIDDEN' };
      const scope = await this.db.prepare('SELECT 1 AS ok FROM project_scopes WHERE project_id = ? AND id = ?')
        .bind(input.projectId, input.scopeId)
        .first<{ ok: number }>();
      if (!scope) return { ok: false, code: 'NOT_FOUND' };
      const existing = await this.db.prepare(
        'SELECT 1 AS hit FROM resource_ownership WHERE project_id = ? AND ((kind = ? AND lookup_key = ? AND state = \'live\') OR resource_id = ? OR incarnation = ?) '
        + 'UNION ALL SELECT 1 AS hit FROM project_content_entities WHERE project_id = ? AND kind = ? AND name = ? AND deleted = 0 LIMIT 1',
      ).bind(input.projectId, input.kind, lookupKey, input.resourceId, input.incarnation, input.projectId, input.kind, input.name).first<{ hit: number }>();
      return existing ? { ok: false, code: 'EXISTS' } : { ok: false, code: 'CONFLICT' };
    }

    const ownership: IResourceOwnership = {
      projectId: input.projectId,
      resourceId: input.resourceId,
      kind: input.kind,
      lookupKey,
      incarnation: input.incarnation,
      scopeId: input.scopeId,
      accessVersion: 1,
      state: 'live',
    };
    return draft ? { ok: true, ownership, draftId: draft.draftId } : { ok: true, ownership };
  }

  /** Optimistic CAS draft save (`expectedSeq === 0` creates at `seq = 1`, `>= 1` advances `seq -> seq + 1`). */
  async saveDraft(authority: IResourceAuthorityCheck, input: IContentSaveDraftInput): Promise<TContentSaveDraftResult> {
    const authorityJson = serializeAuthority(authority);
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !AccessPassPolicy.text(input.resourceId, 512)
      || !AccessPassPolicy.text(input.incarnation, 512)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    assertPositiveInt(input.accessVersion);
    assertDraftId(input.draftId);
    assertNonNegativeInt(input.expectedSeq);
    if (input.baseRev !== undefined && input.baseRev !== null) assertPositiveInt(input.baseRev);
    assertBlobPair(input.blobKey, input.blobSha256);
    assertPattern(input.pattern);
    const nowMs = input.nowMs ?? this.now();
    assertNonNegativeInt(nowMs);

    const writeStatement = input.expectedSeq === 0
      ? this.db.prepare(
        'INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms) '
        + 'SELECT r.project_id, r.resource_id, ?, 1, ?, ?, ?, ?, ?, ?, ? '
        + 'FROM resource_ownership r '
        + 'JOIN project_content_entities e ON e.project_id = r.project_id AND e.resource_id = r.resource_id '
        + 'WHERE r.project_id = ? AND r.resource_id = ? AND r.incarnation = ? AND r.access_version = ? '
        + 'AND r.state = \'live\' '
        + 'AND e.deleted = 0 AND e.locked = 0 '
        + 'AND NOT EXISTS (SELECT 1 FROM project_content_drafts d WHERE d.project_id = r.project_id AND d.resource_id = r.resource_id AND d.draft_id = ?)',
      ).bind(
        input.draftId,
        input.baseRev ?? null,
        input.blobKey,
        input.blobSha256,
        input.createdAt ?? null,
        input.title ?? null,
        input.pattern ?? null,
        nowMs,
        input.projectId,
        input.resourceId,
        input.incarnation,
        input.accessVersion,
        input.draftId,
      )
      : this.db.prepare(
        'UPDATE project_content_drafts '
        + 'SET seq = seq + 1, blob_key = ?, blob_sha256 = ?, '
        + 'title = CASE WHEN ? THEN ? ELSE title END, '
        + 'pattern = CASE WHEN ? THEN ? ELSE pattern END, '
        + 'updated_at_ms = ? '
        + 'WHERE project_id = ? AND resource_id = ? AND draft_id = ? AND seq = ? '
        + 'AND EXISTS (SELECT 1 FROM resource_ownership r '
        + 'JOIN project_content_entities e ON e.project_id = r.project_id AND e.resource_id = r.resource_id '
        + 'WHERE r.project_id = project_content_drafts.project_id AND r.resource_id = project_content_drafts.resource_id '
        + 'AND r.incarnation = ? AND r.access_version = ? AND r.state = \'live\' '
        + 'AND e.deleted = 0 AND e.locked = 0)',
      ).bind(
        input.blobKey,
        input.blobSha256,
        input.title !== undefined ? 1 : 0,
        input.title ?? null,
        input.pattern !== undefined ? 1 : 0,
        input.pattern ?? null,
        nowMs,
        input.projectId,
        input.resourceId,
        input.draftId,
        input.expectedSeq,
        input.incarnation,
        input.accessVersion,
      );

    try {
      await this.db.batch([
        this.authorityGate(authorityJson, input.projectId),
        writeStatement,
        this.assertChanged(),
      ]);
      return { ok: true, seq: input.expectedSeq + 1 };
    } catch (error) {
      if (!isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (!(await this.isAuthorityLive(authorityJson, input.projectId))) return { ok: false, code: 'FORBIDDEN' };
      const { ownership, entity } = await this.readOwnershipAndEntity(input.projectId, input.resourceId);
      if (!ownership || !entity || ownership.state !== 'live' || entity.deleted === 1) return { ok: false, code: 'NOT_FOUND' };
      if (entity.locked === 1) return { ok: false, code: 'LOCKED' };
      if (ownership.incarnation !== input.incarnation || ownership.accessVersion !== input.accessVersion) {
        return { ok: false, code: 'CONFLICT' };
      }
      const existing = await this.db.prepare('SELECT seq FROM project_content_drafts WHERE project_id = ? AND resource_id = ? AND draft_id = ?')
        .bind(input.projectId, input.resourceId, input.draftId)
        .first<{ seq: number }>();
      return { ok: false, code: 'CONFLICT', currentSeq: existing?.seq ?? 0 };
    }
  }

  /** Create a new forked draft (`seq = 1`) on an existing unlocked live entity. */
  async forkDraft(authority: IResourceAuthorityCheck, input: IContentForkDraftInput): Promise<TContentForkDraftResult> {
    const authorityJson = serializeAuthority(authority);
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !AccessPassPolicy.text(input.resourceId, 512)
      || !AccessPassPolicy.text(input.incarnation, 512)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    assertPositiveInt(input.accessVersion);
    assertDraftId(input.draftId);
    if (input.baseRev !== undefined && input.baseRev !== null) assertPositiveInt(input.baseRev);
    assertBlobPair(input.blobKey, input.blobSha256);
    assertPattern(input.pattern);
    const nowMs = input.nowMs ?? this.now();
    assertNonNegativeInt(nowMs);

    try {
      await this.db.batch([
        this.authorityGate(authorityJson, input.projectId),
        this.db.prepare(
          'INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms) '
          + 'SELECT r.project_id, r.resource_id, ?, 1, ?, ?, ?, ?, ?, ?, ? '
          + 'FROM resource_ownership r '
          + 'JOIN project_content_entities e ON e.project_id = r.project_id AND e.resource_id = r.resource_id '
          + 'WHERE r.project_id = ? AND r.resource_id = ? AND r.incarnation = ? AND r.access_version = ? '
          + 'AND r.state = \'live\' '
          + 'AND e.deleted = 0 AND e.locked = 0 '
          + 'AND NOT EXISTS (SELECT 1 FROM project_content_drafts d WHERE d.project_id = r.project_id AND d.resource_id = r.resource_id AND d.draft_id = ?)',
        ).bind(
          input.draftId,
          input.baseRev ?? null,
          input.blobKey,
          input.blobSha256,
          input.createdAt ?? null,
          input.title ?? null,
          input.pattern ?? null,
          nowMs,
          input.projectId,
          input.resourceId,
          input.incarnation,
          input.accessVersion,
          input.draftId,
        ),
        this.assertChanged(),
      ]);
      return { ok: true, draftId: input.draftId, seq: 1 };
    } catch (error) {
      if (!isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (!(await this.isAuthorityLive(authorityJson, input.projectId))) return { ok: false, code: 'FORBIDDEN' };
      const { ownership, entity } = await this.readOwnershipAndEntity(input.projectId, input.resourceId);
      if (!ownership || !entity || ownership.state !== 'live' || entity.deleted === 1) return { ok: false, code: 'NOT_FOUND' };
      if (entity.locked === 1) return { ok: false, code: 'LOCKED' };
      const existing = await this.db.prepare('SELECT 1 AS hit FROM project_content_drafts WHERE project_id = ? AND resource_id = ? AND draft_id = ?')
        .bind(input.projectId, input.resourceId, input.draftId)
        .first<{ hit: number }>();
      return existing ? { ok: false, code: 'EXISTS' } : { ok: false, code: 'CONFLICT' };
    }
  }

  /** Discard one draft on a live entity under live authority and ownership CAS guards. */
  async discardDraft(authority: IResourceAuthorityCheck, input: IContentDiscardDraftInput): Promise<TContentDiscardDraftResult> {
    const authorityJson = serializeAuthority(authority);
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !AccessPassPolicy.text(input.resourceId, 512)
      || !AccessPassPolicy.text(input.incarnation, 512)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    assertPositiveInt(input.accessVersion);
    assertDraftId(input.draftId);

    try {
      await this.db.batch([
        this.authorityGate(authorityJson, input.projectId),
        this.db.prepare(
          'DELETE FROM project_content_drafts '
          + 'WHERE project_id = ? AND resource_id = ? AND draft_id = ? '
          + 'AND EXISTS (SELECT 1 FROM resource_ownership r '
          + 'JOIN project_content_entities e ON e.project_id = r.project_id AND e.resource_id = r.resource_id '
          + 'WHERE r.project_id = project_content_drafts.project_id AND r.resource_id = project_content_drafts.resource_id '
          + 'AND r.incarnation = ? AND r.access_version = ? AND r.state = \'live\' '
          + 'AND e.deleted = 0 AND e.locked = 0)',
        ).bind(input.projectId, input.resourceId, input.draftId, input.incarnation, input.accessVersion),
        this.assertChanged(),
      ]);
      return { ok: true };
    } catch (error) {
      if (!isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (!(await this.isAuthorityLive(authorityJson, input.projectId))) return { ok: false, code: 'FORBIDDEN' };
      const { ownership, entity } = await this.readOwnershipAndEntity(input.projectId, input.resourceId);
      if (!ownership || !entity || ownership.state !== 'live' || entity.deleted === 1) return { ok: false, code: 'NOT_FOUND' };
      if (entity.locked === 1) return { ok: false, code: 'LOCKED' };
      if (ownership.incarnation !== input.incarnation || ownership.accessVersion !== input.accessVersion) {
        return { ok: false, code: 'CONFLICT' };
      }
      return { ok: false, code: 'NOT_FOUND' };
    }
  }

  /** Atomically publish the next immutable revision, archive the prior live version, clear `gone`, and bump manifest revision. */
  async publish(authority: IResourceAuthorityCheck, input: IContentManifestPublishInput): Promise<TContentPublishResult> {
    const authorityJson = serializeAuthority(authority);
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !AccessPassPolicy.text(input.resourceId, 512)
      || !AccessPassPolicy.text(input.incarnation, 512)
      || !AccessPassPolicy.text(input.generation, 256)
      || (input.type !== undefined && input.type !== null && !isPrefabType(input.type))
      || (input.endpoint !== undefined && input.endpoint !== null && !isEndpointKind(input.endpoint))) {
      throw new IdentityError('INVALID_REQUEST');
    }
    assertPositiveInt(input.accessVersion);
    assertBlobPair(input.blobKey, input.blobSha256);
    const pattern = assertPattern(input.pattern);
    if (input.draftId !== undefined) assertDraftId(input.draftId);
    const nowMs = input.nowMs ?? this.now();
    assertNonNegativeInt(nowMs);
    const title = typeof input.title === 'string' && input.title.trim().length > 0 ? input.title.trim() : null;

    const statements: ISqlStatement[] = [
      this.authorityGate(authorityJson, input.projectId),
      this.db.prepare(
        'UPDATE project_content_versions SET status = \'archived\' '
        + 'WHERE project_id = ? AND resource_id = ? AND status = \'published\' '
        + 'AND EXISTS (SELECT 1 FROM resource_ownership r '
        + 'JOIN project_content_entities e ON e.project_id = r.project_id AND e.resource_id = r.resource_id '
        + 'WHERE r.project_id = project_content_versions.project_id AND r.resource_id = project_content_versions.resource_id '
        + 'AND r.incarnation = ? AND r.access_version = ? AND r.state = \'live\' '
        + 'AND e.deleted = 0 AND e.locked = 0)',
      ).bind(input.projectId, input.resourceId, input.incarnation, input.accessVersion),
      this.db.prepare(
        'INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms) '
        + 'SELECT e.project_id, e.resource_id, e.next_rev, \'published\', ?, ?, ?, ?, ? '
        + 'FROM project_content_entities e '
        + 'JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id '
        + 'WHERE e.project_id = ? AND e.resource_id = ? AND e.deleted = 0 AND e.locked = 0 '
        + 'AND r.incarnation = ? AND r.access_version = ? AND r.state = \'live\' '
        + 'AND (? IS NULL OR e.kind <> \'pages\' OR NOT EXISTS ('
        + '  SELECT 1 FROM project_content_entities other '
        + '  JOIN project_content_versions ov ON ov.project_id = other.project_id AND ov.resource_id = other.resource_id AND ov.rev = other.live_rev '
        + '  WHERE other.project_id = e.project_id AND other.kind = \'pages\' AND other.deleted = 0 AND other.locked = 1 '
        + '  AND other.resource_id <> e.resource_id AND ov.pattern = ?'
        + '))',
      ).bind(
        input.blobKey,
        input.blobSha256,
        pattern,
        serializeRootsEntry(input.rootsEntry),
        nowMs,
        input.projectId,
        input.resourceId,
        input.incarnation,
        input.accessVersion,
        pattern,
        pattern,
      ),
      this.assertChanged(),
      this.db.prepare(
        'UPDATE project_content_entities '
        + 'SET live_rev = next_rev, '
        + 'next_rev = next_rev + 1, '
        + 'names_json = CASE WHEN ? IS NOT NULL THEN json_set(COALESCE(names_json, \'{}\'), \'$."\' || next_rev || \'"\', ?) ELSE names_json END, '
        + 'type = CASE WHEN ? THEN ? ELSE type END, '
        + 'endpoint = CASE WHEN ? THEN ? ELSE endpoint END '
        + 'WHERE project_id = ? AND resource_id = ? AND deleted = 0 AND locked = 0',
      ).bind(
        title,
        title,
        input.type !== undefined ? 1 : 0,
        input.type ?? null,
        input.endpoint !== undefined ? 1 : 0,
        input.endpoint ?? null,
        input.projectId,
        input.resourceId,
      ),
      this.assertChanged(),
    ];

    if (input.draftId !== undefined) {
      statements.push(
        this.db.prepare('DELETE FROM project_content_drafts WHERE project_id = ? AND resource_id = ? AND draft_id = ?')
          .bind(input.projectId, input.resourceId, input.draftId),
        this.assertChanged(),
      );
    }

    if (pattern !== null) {
      statements.push(
        this.db.prepare('DELETE FROM project_content_gone WHERE project_id = ? AND pattern = ?')
          .bind(input.projectId, pattern),
      );
    }

    statements.push(
      this.db.prepare(
        'INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms) '
        + 'VALUES (?, 1, ?, \'{}\', 0, ?) '
        + 'ON CONFLICT (project_id) DO UPDATE SET '
        + 'revision = project_content_heads.revision + 1, '
        + 'generation = excluded.generation, '
        + 'updated_at_ms = excluded.updated_at_ms',
      ).bind(input.projectId, input.generation, nowMs),
      this.assertChanged(),
    );

    try {
      await this.db.batch(statements);
    } catch (error) {
      if (!isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (!(await this.isAuthorityLive(authorityJson, input.projectId))) return { ok: false, code: 'FORBIDDEN' };
      const { ownership, entity } = await this.readOwnershipAndEntity(input.projectId, input.resourceId);
      if (!ownership || !entity || ownership.state !== 'live' || entity.deleted === 1) return { ok: false, code: 'NOT_FOUND' };
      if (entity.locked === 1) return { ok: false, code: 'LOCKED' };
      if (ownership.incarnation !== input.incarnation || ownership.accessVersion !== input.accessVersion) {
        return { ok: false, code: 'CONFLICT' };
      }
      if (pattern !== null && entity.kind === 'pages') {
        const frozen = await this.db.prepare(
          'SELECT 1 AS hit FROM project_content_entities other '
          + 'JOIN project_content_versions ov ON ov.project_id = other.project_id AND ov.resource_id = other.resource_id AND ov.rev = other.live_rev '
          + 'WHERE other.project_id = ? AND other.kind = \'pages\' AND other.deleted = 0 AND other.locked = 1 '
          + 'AND other.resource_id <> ? AND ov.pattern = ?',
        ).bind(input.projectId, input.resourceId, pattern).first<{ hit: number }>();
        if (frozen) return { ok: false, code: 'LOCKED' };
      }
      if (input.draftId !== undefined) {
        const existingDraft = await this.db.prepare('SELECT 1 AS hit FROM project_content_drafts WHERE project_id = ? AND resource_id = ? AND draft_id = ?')
          .bind(input.projectId, input.resourceId, input.draftId)
          .first<{ hit: number }>();
        if (!existingDraft) return { ok: false, code: 'NOT_FOUND' };
      }
      return { ok: false, code: 'CONFLICT' };
    }

    const versionRow = await this.db.prepare(
      'SELECT rev FROM project_content_versions WHERE project_id = ? AND resource_id = ? AND blob_key = ? AND created_at_ms = ? ORDER BY rev DESC LIMIT 1',
    ).bind(input.projectId, input.resourceId, input.blobKey, nowMs).first<{ rev: number }>();
    const liveRow = versionRow ?? await this.db.prepare('SELECT live_rev AS rev FROM project_content_entities WHERE project_id = ? AND resource_id = ?')
      .bind(input.projectId, input.resourceId)
      .first<{ rev: number }>();
    const manifest = await this.buildManifest(input.projectId);
    return {
      ok: true,
      rev: liveRow?.rev ?? 1,
      revision: manifest.revision,
      generation: manifest.generation,
      manifest,
    };
  }

  /** Atomically tombstone an unlocked entity, delete its drafts, record `gone` if live page, and bump manifest revision if live. */
  async deleteEntity(authority: IResourceAuthorityCheck, input: IContentDeleteEntityInput): Promise<TContentDeleteEntityResult> {
    const authorityJson = serializeAuthority(authority);
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !AccessPassPolicy.text(input.resourceId, 512)
      || !AccessPassPolicy.text(input.incarnation, 512)
      || !AccessPassPolicy.text(input.generation, 256)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    assertPositiveInt(input.accessVersion);
    const nowMs = input.nowMs ?? this.now();
    assertNonNegativeInt(nowMs);

    let results: { meta: { changes?: number } }[];
    try {
      results = await this.db.batch([
        this.authorityGate(authorityJson, input.projectId),
        this.db.prepare(
          'UPDATE project_content_entities SET deleted = 1 '
          + 'WHERE project_id = ? AND resource_id = ? AND deleted = 0 AND locked = 0 '
          + 'AND EXISTS (SELECT 1 FROM resource_ownership r '
          + 'WHERE r.project_id = project_content_entities.project_id AND r.resource_id = project_content_entities.resource_id '
          + 'AND r.incarnation = ? AND r.access_version = ? AND r.state = \'live\' '
          + `AND r.access_version < ${MAX_ACCESS_VERSION})`,
        ).bind(input.projectId, input.resourceId, input.incarnation, input.accessVersion),
        this.assertChanged(),
        this.db.prepare(
          'UPDATE resource_ownership SET state = \'tombstone\', scope_id = NULL, access_version = access_version + 1 '
          + 'WHERE project_id = ? AND resource_id = ? AND incarnation = ? AND access_version = ? '
          + `AND state = 'live' AND access_version < ${MAX_ACCESS_VERSION}`,
        ).bind(input.projectId, input.resourceId, input.incarnation, input.accessVersion),
        this.assertChanged(),
        this.db.prepare('DELETE FROM project_content_drafts WHERE project_id = ? AND resource_id = ?')
          .bind(input.projectId, input.resourceId),
        this.db.prepare(
          'INSERT OR IGNORE INTO project_content_gone (project_id, pattern) '
          + 'SELECT e.project_id, v.pattern FROM project_content_entities e '
          + 'JOIN project_content_versions v ON v.project_id = e.project_id AND v.resource_id = e.resource_id AND v.rev = e.live_rev '
          + 'WHERE e.project_id = ? AND e.resource_id = ? AND e.kind = \'pages\' '
          + 'AND e.live_rev IS NOT NULL AND v.pattern IS NOT NULL '
          + 'AND NOT EXISTS ('
          + '  SELECT 1 FROM project_content_entities other '
          + '  JOIN project_content_versions ov ON ov.project_id = other.project_id AND ov.resource_id = other.resource_id AND ov.rev = other.live_rev '
          + '  WHERE other.project_id = e.project_id AND other.kind = \'pages\' AND other.deleted = 0 '
          + '  AND other.resource_id <> e.resource_id AND ov.pattern = v.pattern'
          + ')',
        ).bind(input.projectId, input.resourceId),
        this.db.prepare(
          'INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms) '
          + 'SELECT e.project_id, 1, ?, \'{}\', 0, ? FROM project_content_entities e '
          + 'WHERE e.project_id = ? AND e.resource_id = ? AND e.live_rev IS NOT NULL '
          + 'ON CONFLICT (project_id) DO UPDATE SET '
          + 'revision = project_content_heads.revision + 1, '
          + 'generation = excluded.generation, '
          + 'updated_at_ms = excluded.updated_at_ms',
        ).bind(input.generation, nowMs, input.projectId, input.resourceId),
      ]);
    } catch (error) {
      if (!isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (!(await this.isAuthorityLive(authorityJson, input.projectId))) return { ok: false, code: 'FORBIDDEN' };
      const { ownership, entity } = await this.readOwnershipAndEntity(input.projectId, input.resourceId);
      if (!ownership || !entity || ownership.state !== 'live' || entity.deleted === 1) return { ok: false, code: 'NOT_FOUND' };
      if (entity.locked === 1) return { ok: false, code: 'LOCKED' };
      return { ok: false, code: 'CONFLICT' };
    }

    const wasLive = (results[7]?.meta.changes ?? 0) === 1;
    const manifest = await this.buildManifest(input.projectId);
    return {
      ok: true,
      wasLive,
      revision: manifest.revision,
      generation: manifest.generation,
      manifest,
    };
  }

  /** Zero-copy atomic rename and/or scope move; bumps `access_version` and bumps manifest revision if live. */
  async moveEntity(authority: IResourceAuthorityCheck, input: IContentMoveEntityInput): Promise<TContentMoveEntityResult> {
    const authorityJson = serializeAuthority(authority);
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !AccessPassPolicy.text(input.resourceId, 512)
      || !AccessPassPolicy.text(input.incarnation, 512)
      || !AccessPassPolicy.text(input.scopeId, 512)
      || !AccessPassPolicy.text(input.generation, 256)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    assertPositiveInt(input.accessVersion);
    if (input.name !== undefined) assertEntityName(input.name);
    const nowMs = input.nowMs ?? this.now();
    assertNonNegativeInt(nowMs);
    const nextName = input.name ?? null;

    let results: { meta: { changes?: number } }[];
    try {
      results = await this.db.batch([
        this.authorityGate(authorityJson, input.projectId),
        this.db.prepare(
          'UPDATE project_content_entities SET name = COALESCE(?, name) '
          + 'WHERE project_id = ? AND resource_id = ? AND deleted = 0 AND locked = 0 '
          + 'AND EXISTS (SELECT 1 FROM project_scopes WHERE project_id = project_content_entities.project_id AND id = ?) '
          + 'AND EXISTS (SELECT 1 FROM resource_ownership r '
          + 'WHERE r.project_id = project_content_entities.project_id AND r.resource_id = project_content_entities.resource_id '
          + 'AND r.incarnation = ? AND r.access_version = ? AND r.state = \'live\' '
          + `AND r.access_version < ${MAX_ACCESS_VERSION}) `
          + 'AND (? IS NULL OR ('
          + '  NOT EXISTS (SELECT 1 FROM project_content_entities other '
          + '    WHERE other.project_id = project_content_entities.project_id AND other.kind = project_content_entities.kind '
          + '    AND other.name = ? AND other.resource_id <> project_content_entities.resource_id AND other.deleted = 0) '
          + '  AND NOT EXISTS (SELECT 1 FROM resource_ownership target '
          + '    WHERE target.project_id = project_content_entities.project_id AND target.kind = project_content_entities.kind '
          + '    AND target.lookup_key = project_content_entities.kind || \'/\' || ? AND target.resource_id <> project_content_entities.resource_id AND target.state = \'live\')'
          + '))',
        ).bind(
          nextName,
          input.projectId,
          input.resourceId,
          input.scopeId,
          input.incarnation,
          input.accessVersion,
          nextName,
          nextName,
          nextName,
        ),
        this.assertChanged(),
        this.db.prepare(
          'UPDATE resource_ownership SET '
          + 'lookup_key = kind || \'/\' || (SELECT e.name FROM project_content_entities e WHERE e.project_id = resource_ownership.project_id AND e.resource_id = resource_ownership.resource_id), '
          + 'scope_id = ?, '
          + 'access_version = access_version + 1 '
          + 'WHERE project_id = ? AND resource_id = ? AND incarnation = ? AND access_version = ? '
          + `AND state = 'live' AND access_version < ${MAX_ACCESS_VERSION}`,
        ).bind(input.scopeId, input.projectId, input.resourceId, input.incarnation, input.accessVersion),
        this.assertChanged(),
        this.db.prepare(
          'INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms) '
          + 'SELECT e.project_id, 1, ?, \'{}\', 0, ? FROM project_content_entities e '
          + 'WHERE e.project_id = ? AND e.resource_id = ? AND e.live_rev IS NOT NULL '
          + 'ON CONFLICT (project_id) DO UPDATE SET '
          + 'revision = project_content_heads.revision + 1, '
          + 'generation = excluded.generation, '
          + 'updated_at_ms = excluded.updated_at_ms',
        ).bind(input.generation, nowMs, input.projectId, input.resourceId),
      ]);
    } catch (error) {
      if (!isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (!(await this.isAuthorityLive(authorityJson, input.projectId))) return { ok: false, code: 'FORBIDDEN' };
      const { ownership, entity } = await this.readOwnershipAndEntity(input.projectId, input.resourceId);
      if (!ownership || !entity || ownership.state !== 'live' || entity.deleted === 1) return { ok: false, code: 'NOT_FOUND' };
      if (entity.locked === 1) return { ok: false, code: 'LOCKED' };
      if (ownership.incarnation !== input.incarnation || ownership.accessVersion !== input.accessVersion) {
        return { ok: false, code: 'CONFLICT' };
      }
      const scope = await this.db.prepare('SELECT 1 AS ok FROM project_scopes WHERE project_id = ? AND id = ?')
        .bind(input.projectId, input.scopeId)
        .first<{ ok: number }>();
      if (!scope) return { ok: false, code: 'NOT_FOUND' };
      if (nextName !== null) {
        const occupied = await this.db.prepare(
          'SELECT 1 AS hit FROM project_content_entities WHERE project_id = ? AND kind = ? AND name = ? AND resource_id <> ? AND deleted = 0 '
          + 'UNION ALL SELECT 1 AS hit FROM resource_ownership WHERE project_id = ? AND kind = ? AND lookup_key = ? AND resource_id <> ? AND state = \'live\' LIMIT 1',
        ).bind(
          input.projectId,
          entity.kind,
          nextName,
          input.resourceId,
          input.projectId,
          entity.kind,
          `${entity.kind}/${nextName}`,
          input.resourceId,
        ).first<{ hit: number }>();
        if (occupied) return { ok: false, code: 'EXISTS' };
      }
      return { ok: false, code: 'CONFLICT' };
    }

    const wasLive = (results[5]?.meta.changes ?? 0) === 1;
    const manifest = await this.buildManifest(input.projectId);
    return {
      ok: true,
      accessVersion: input.accessVersion + 1,
      wasLive,
      revision: manifest.revision,
      generation: manifest.generation,
      manifest,
    };
  }

  /** Atomically set the site icon metadata on the project manifest head and bump revision. */
  async setIcon(authority: IResourceAuthorityCheck, input: IContentSetIconInput): Promise<TContentHeadMutationResult> {
    const authorityJson = serializeAuthority(authority);
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !ICON_TAG_RE.test(input.tag)
      || !AccessPassPolicy.text(input.type, 128)
      || !AccessPassPolicy.text(input.generation, 256)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const nowMs = input.nowMs ?? this.now();
    assertNonNegativeInt(nowMs);
    return this.mutateHead(
      authorityJson,
      input.projectId,
      this.db.prepare(
        'INSERT INTO project_content_heads (project_id, revision, generation, config_json, icon_tag, icon_type, synced_revision, updated_at_ms) '
        + 'VALUES (?, 1, ?, \'{}\', ?, ?, 0, ?) '
        + 'ON CONFLICT (project_id) DO UPDATE SET '
        + 'revision = project_content_heads.revision + 1, '
        + 'generation = excluded.generation, '
        + 'icon_tag = excluded.icon_tag, '
        + 'icon_type = excluded.icon_type, '
        + 'updated_at_ms = excluded.updated_at_ms',
      ).bind(input.projectId, input.generation, input.tag, input.type, nowMs),
    );
  }

  /** Atomically clear the site icon metadata on the project manifest head and bump revision. */
  async removeIcon(authority: IResourceAuthorityCheck, input: IContentRemoveIconInput): Promise<TContentHeadMutationResult> {
    const authorityJson = serializeAuthority(authority);
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !AccessPassPolicy.text(input.generation, 256)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const nowMs = input.nowMs ?? this.now();
    assertNonNegativeInt(nowMs);
    return this.mutateHead(
      authorityJson,
      input.projectId,
      this.db.prepare(
        'INSERT INTO project_content_heads (project_id, revision, generation, config_json, icon_tag, icon_type, synced_revision, updated_at_ms) '
        + 'VALUES (?, 1, ?, \'{}\', NULL, NULL, 0, ?) '
        + 'ON CONFLICT (project_id) DO UPDATE SET '
        + 'revision = project_content_heads.revision + 1, '
        + 'generation = excluded.generation, '
        + 'icon_tag = NULL, '
        + 'icon_type = NULL, '
        + 'updated_at_ms = excluded.updated_at_ms',
      ).bind(input.projectId, input.generation, nowMs),
    );
  }

  /** Atomically update `config_json` on the project manifest head and bump revision. */
  async updateConfig(authority: IResourceAuthorityCheck, input: IContentUpdateConfigInput): Promise<TContentHeadMutationResult> {
    const authorityJson = serializeAuthority(authority);
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !input.config || typeof input.config !== 'object' || Array.isArray(input.config)
      || !AccessPassPolicy.text(input.generation, 256)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const nowMs = input.nowMs ?? this.now();
    assertNonNegativeInt(nowMs);
    const config = normalizeConfig(input.config);
    return this.mutateHead(
      authorityJson,
      input.projectId,
      this.db.prepare(
        'INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms) '
        + 'VALUES (?, 1, ?, ?, 0, ?) '
        + 'ON CONFLICT (project_id) DO UPDATE SET '
        + 'revision = project_content_heads.revision + 1, '
        + 'generation = excluded.generation, '
        + 'config_json = excluded.config_json, '
        + 'updated_at_ms = excluded.updated_at_ms',
      ).bind(input.projectId, input.generation, JSON.stringify(config), nowMs),
    );
  }

  /** Atomically bump the site generation and manifest revision (`refreshLiveSite`). */
  async bumpGeneration(authority: IResourceAuthorityCheck, input: IContentBumpGenerationInput): Promise<TContentHeadMutationResult> {
    const authorityJson = serializeAuthority(authority);
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !AccessPassPolicy.text(input.generation, 256)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const nowMs = input.nowMs ?? this.now();
    assertNonNegativeInt(nowMs);
    return this.mutateHead(
      authorityJson,
      input.projectId,
      this.db.prepare(
        'INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms) '
        + 'VALUES (?, 1, ?, \'{}\', 0, ?) '
        + 'ON CONFLICT (project_id) DO UPDATE SET '
        + 'revision = project_content_heads.revision + 1, '
        + 'generation = excluded.generation, '
        + 'updated_at_ms = excluded.updated_at_ms',
      ).bind(input.projectId, input.generation, nowMs),
    );
  }

  private async mutateHead(
    authorityJson: string,
    projectId: string,
    upsertStatement: ISqlStatement,
  ): Promise<TContentHeadMutationResult> {
    try {
      await this.db.batch([
        this.authorityGate(authorityJson, projectId),
        upsertStatement,
        this.assertChanged(),
      ]);
    } catch (error) {
      if (!isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return { ok: false, code: 'FORBIDDEN' };
    }
    const manifest = await this.buildManifest(projectId);
    return { ok: true, revision: manifest.revision, generation: manifest.generation, manifest };
  }

  /** Monotonically record the latest revision and ETag synced to public `manifest.json` in R2. */
  async markManifestSynced(projectId: string, revision: number, etag: string | null): Promise<boolean> {
    if (!AccessPassPolicy.text(projectId, 512)) throw new IdentityError('INVALID_REQUEST');
    assertNonNegativeInt(revision);
    if (etag !== null && !AccessPassPolicy.text(etag, 512)) throw new IdentityError('INVALID_REQUEST');
    const result = await this.db.prepare(
      'UPDATE project_content_heads SET synced_revision = ?, manifest_etag = ? '
      + 'WHERE project_id = ? AND (synced_revision < ? OR (synced_revision = ? AND manifest_etag IS NULL AND ? IS NOT NULL))',
    ).bind(revision, etag, projectId, revision, revision, etag).run();
    return (result.meta.changes ?? 0) === 1;
  }

  /** Lock-free atomic preview lease insertion gated by live authority and live page ownership tuple. */
  async createPreviewLeaseDirect(
    authority: IResourceAuthorityCheck,
    input: ICreatePreviewLeaseDirectInput,
  ): Promise<TCreatePreviewLeaseDirectResult> {
    const authorityJson = serializeAuthority(authority);
    if (!input
      || !SHA256_RE.test(input.leaseId)
      || !AccessPassPolicy.text(input.projectId, 512)
      || !AccessPassPolicy.text(input.pageResourceId, 512)
      || !AccessPassPolicy.text(input.pageIncarnation, 512)
      || !AccessPassPolicy.text(input.previewToken, 512)
      || !isArrayValue(input.assets) || input.assets.length === 0 || input.assets.length > MAX_LEASE_ASSETS) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const assets: readonly IContentPreviewLeaseAsset[] = input.assets;
    assertPositiveInt(input.pageAccessVersion);
    assertPositiveInt(input.expiresAtMs);
    for (const asset of assets) {
      if (!asset
        || !AccessPassPolicy.text(asset.resourceId, 512)
        || !AccessPassPolicy.text(asset.incarnation, 512)
        || !Number.isSafeInteger(asset.accessVersion) || asset.accessVersion < 1
        || !AccessPassPolicy.text(asset.version, 512)
        || !SHA256_RE.test(asset.sha256)) {
        throw new IdentityError('INVALID_REQUEST');
      }
    }

    const assetsJson = JSON.stringify(assets.map((one) => ({
      resourceId: one.resourceId,
      incarnation: one.incarnation,
      accessVersion: one.accessVersion,
      version: one.version,
      sha256: one.sha256,
    })));

    try {
      await this.db.batch([
        this.authorityGate(authorityJson, input.projectId),
        this.db.prepare(
          'INSERT INTO media_preview_leases (id, project_id, operation_id, preview_token, assets_json, expires_at_ms) '
          + 'SELECT ?, r.project_id, NULL, ?, ?, ? FROM resource_ownership r '
          + 'WHERE r.project_id = ? AND r.resource_id = ? AND r.incarnation = ? AND r.access_version = ? '
          + 'AND r.kind IN (\'pages\', \'prefabs\') AND r.state = \'live\' AND r.scope_id IS NOT NULL '
          + `AND ? > ${RESOURCE_SQL_NOW}`,
        ).bind(
          input.leaseId,
          input.previewToken,
          assetsJson,
          input.expiresAtMs,
          input.projectId,
          input.pageResourceId,
          input.pageIncarnation,
          input.pageAccessVersion,
          input.expiresAtMs,
        ),
        this.assertChanged(),
      ]);
      return { ok: true, leaseId: input.leaseId };
    } catch (error) {
      if (!isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (!(await this.isAuthorityLive(authorityJson, input.projectId))) return { ok: false, code: 'FORBIDDEN' };
      const ownershipRow = await this.db.prepare('SELECT * FROM resource_ownership WHERE project_id = ? AND resource_id = ?')
        .bind(input.projectId, input.pageResourceId)
        .first<IResourceOwnershipRow>();
      if (!ownershipRow || ownershipRow.state !== 'live') return { ok: false, code: 'NOT_FOUND' };
      return { ok: false, code: 'CONFLICT' };
    }
  }

  /** Build the complete public `ISiteManifest` from SQLite alone (zero R2 reads). */
  async buildManifest(projectId: string): Promise<ISiteManifest> {
    if (!AccessPassPolicy.text(projectId, 512)) throw new IdentityError('INVALID_REQUEST');
    const [head, liveRows, goneRows] = await Promise.all([
      this.db.prepare('SELECT * FROM project_content_heads WHERE project_id = ?').bind(projectId).first<IHeadRow>(),
      this.db.prepare(
        'SELECT e.kind, e.name, e.live_rev, e.type, e.endpoint, v.blob_key, v.pattern, v.roots_entry_json '
        + 'FROM project_content_entities e '
        + 'JOIN project_content_versions v ON v.project_id = e.project_id AND v.resource_id = e.resource_id AND v.rev = e.live_rev '
        + 'WHERE e.project_id = ? AND e.deleted = 0 AND e.live_rev IS NOT NULL '
        + 'ORDER BY e.kind, e.name',
      ).bind(projectId).all<ILiveManifestRow>(),
      this.db.prepare('SELECT pattern FROM project_content_gone WHERE project_id = ? ORDER BY pattern')
        .bind(projectId)
        .all<{ pattern: string }>(),
    ]);

    const routes: ISiteManifestRoute[] = [];
    const prefabs: Record<string, ISiteManifestPrefab> = {};
    const pageRoots: Record<string, unknown> = {};
    const prefabRoots: Record<string, unknown> = {};

    for (const row of liveRows.results) {
      if (row.kind === 'pages') {
        if (typeof row.pattern === 'string' && row.pattern.startsWith('/')) {
          routes.push({
            pattern: row.pattern,
            name: row.name,
            rev: row.live_rev,
            blob: row.blob_key,
            ...(row.endpoint ? { endpoint: row.endpoint } : {}),
          });
        }
        if (row.roots_entry_json) {
          try {
            pageRoots[row.name] = JSON.parse(row.roots_entry_json) as unknown;
          } catch {
            // Ignore malformed roots hint; never fail manifest assembly.
          }
        }
      } else {
        prefabs[row.name] = {
          rev: row.live_rev,
          blob: row.blob_key,
          ...(row.type ? { type: row.type } : {}),
          ...(row.endpoint ? { endpoint: row.endpoint } : {}),
        };
        if (row.roots_entry_json) {
          try {
            prefabRoots[row.name] = JSON.parse(row.roots_entry_json) as unknown;
          } catch {
            // Ignore malformed roots hint; never fail manifest assembly.
          }
        }
      }
    }

    const roots = Object.keys(pageRoots).length > 0 || Object.keys(prefabRoots).length > 0
      ? parseRoots({ pages: pageRoots, prefabs: prefabRoots })
      : EMPTY_ROOTS;

    return {
      version: 1,
      revision: head?.revision ?? 0,
      generation: head?.generation ?? '',
      config: head ? parseConfigJson(head.config_json) : {},
      icon: head?.icon_tag && head?.icon_type ? { tag: head.icon_tag, type: head.icon_type } : null,
      routes: sortManifestRoutes(routes),
      gone: [...new Set(goneRows.results.map((r) => r.pattern).filter((p) => p.startsWith('/')))].sort(),
      prefabs,
      roots,
    };
  }

  /** Read the manifest head row for a project, or `null` if never initialized. */
  async readHead(projectId: string): Promise<IContentHeadRecord | null> {
    if (!AccessPassPolicy.text(projectId, 512)) throw new IdentityError('INVALID_REQUEST');
    const row = await this.db.prepare('SELECT * FROM project_content_heads WHERE project_id = ?')
      .bind(projectId)
      .first<IHeadRow>();
    if (!row) return null;
    return {
      projectId: row.project_id,
      revision: row.revision,
      generation: row.generation,
      config: parseConfigJson(row.config_json),
      icon: row.icon_tag && row.icon_type ? { tag: row.icon_tag, type: row.icon_type } : null,
      syncedRevision: row.synced_revision,
      manifestEtag: row.manifest_etag,
      updatedAtMs: row.updated_at_ms,
    };
  }

  /** List all live entities of a kind for a project, with ownership, meta, versions, and drafts. */
  async listEntities(projectId: string, kind: ContentKind): Promise<readonly IContentEntityRecord[]> {
    if (!AccessPassPolicy.text(projectId, 512) || !isKind(kind)) throw new IdentityError('INVALID_REQUEST');
    const [entityRows, versionRows, draftRows] = await Promise.all([
      this.db.prepare(
        'SELECT r.*, e.kind AS entity_kind, e.name AS entity_name, e.live_rev, e.next_rev, e.locked, '
        + 'e.type AS entity_type, e.endpoint AS entity_endpoint, e.names_json, e.deleted '
        + 'FROM project_content_entities e '
        + 'JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id '
        + 'WHERE e.project_id = ? AND e.kind = ? AND e.deleted = 0 AND r.state = \'live\' '
        + 'ORDER BY e.name',
      ).bind(projectId, kind).all<IEntityJoinedRow>(),
      this.db.prepare(
        'SELECT v.resource_id, v.rev, v.status, v.blob_key, v.blob_sha256, v.pattern, v.roots_entry_json, v.created_at_ms '
        + 'FROM project_content_versions v '
        + 'JOIN project_content_entities e ON e.project_id = v.project_id AND e.resource_id = v.resource_id '
        + 'WHERE e.project_id = ? AND e.kind = ? AND e.deleted = 0 '
        + 'ORDER BY v.resource_id, v.rev',
      ).bind(projectId, kind).all<IVersionRow>(),
      this.db.prepare(
        'SELECT d.resource_id, d.draft_id, d.seq, d.base_rev, d.blob_key, d.blob_sha256, d.created_at, d.title, d.pattern, d.updated_at_ms '
        + 'FROM project_content_drafts d '
        + 'JOIN project_content_entities e ON e.project_id = d.project_id AND e.resource_id = d.resource_id '
        + 'WHERE e.project_id = ? AND e.kind = ? AND e.deleted = 0 '
        + 'ORDER BY d.resource_id, d.updated_at_ms DESC, d.draft_id',
      ).bind(projectId, kind).all<IDraftRow>(),
    ]);

    const versionsByResource = new Map<string, IContentVersionRecord[]>();
    for (const row of versionRows.results) {
      const list = versionsByResource.get(row.resource_id) ?? [];
      list.push(versionOf(row));
      versionsByResource.set(row.resource_id, list);
    }
    const draftsByResource = new Map<string, IContentDraftRecord[]>();
    for (const row of draftRows.results) {
      const list = draftsByResource.get(row.resource_id) ?? [];
      list.push(draftOf(row));
      draftsByResource.set(row.resource_id, list);
    }

    return entityRows.results.map((row) => entityOf(
      row,
      versionsByResource.get(row.resource_id) ?? [],
      draftsByResource.get(row.resource_id) ?? [],
    ));
  }

  /** Read one live entity by `(projectId, kind, name)` with ownership, meta, versions, and drafts. */
  async readEntity(projectId: string, kind: ContentKind, name: string): Promise<IContentEntityRecord | null> {
    if (!AccessPassPolicy.text(projectId, 512) || !isKind(kind)) throw new IdentityError('INVALID_REQUEST');
    assertEntityName(name);
    const row = await this.db.prepare(
      'SELECT r.*, e.kind AS entity_kind, e.name AS entity_name, e.live_rev, e.next_rev, e.locked, '
      + 'e.type AS entity_type, e.endpoint AS entity_endpoint, e.names_json, e.deleted '
      + 'FROM project_content_entities e '
      + 'JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id '
      + 'WHERE e.project_id = ? AND e.kind = ? AND e.name = ? AND e.deleted = 0 AND r.state = \'live\'',
    ).bind(projectId, kind, name).first<IEntityJoinedRow>();
    if (!row) return null;
    return this.hydrateEntity(row);
  }

  /** Read one entity by `(projectId, resourceId)` (including tombstoned/deleted records). */
  async readEntityById(projectId: string, resourceId: string): Promise<IContentEntityRecord | null> {
    if (!AccessPassPolicy.text(projectId, 512) || !AccessPassPolicy.text(resourceId, 512)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const row = await this.db.prepare(
      'SELECT r.*, e.kind AS entity_kind, e.name AS entity_name, e.live_rev, e.next_rev, e.locked, '
      + 'e.type AS entity_type, e.endpoint AS entity_endpoint, e.names_json, e.deleted '
      + 'FROM project_content_entities e '
      + 'JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id '
      + 'WHERE e.project_id = ? AND e.resource_id = ?',
    ).bind(projectId, resourceId).first<IEntityJoinedRow>();
    if (!row) return null;
    return this.hydrateEntity(row);
  }

  private async hydrateEntity(row: IEntityJoinedRow): Promise<IContentEntityRecord> {
    const [versions, drafts] = await Promise.all([
      this.db.prepare(
        'SELECT resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms '
        + 'FROM project_content_versions WHERE project_id = ? AND resource_id = ? ORDER BY rev',
      ).bind(row.project_id, row.resource_id).all<IVersionRow>(),
      this.db.prepare(
        'SELECT resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms '
        + 'FROM project_content_drafts WHERE project_id = ? AND resource_id = ? ORDER BY updated_at_ms DESC, draft_id',
      ).bind(row.project_id, row.resource_id).all<IDraftRow>(),
    ]);
    return entityOf(row, versions.results.map(versionOf), drafts.results.map(draftOf));
  }

  /** Read one draft pointer by `(projectId, kind, name, draftId)` for a live entity. */
  async readDraft(projectId: string, kind: ContentKind, name: string, draftId: string): Promise<IContentDraftRecord | null> {
    if (!AccessPassPolicy.text(projectId, 512) || !isKind(kind)) throw new IdentityError('INVALID_REQUEST');
    assertEntityName(name);
    assertDraftId(draftId);
    const row = await this.db.prepare(
      'SELECT d.resource_id, d.draft_id, d.seq, d.base_rev, d.blob_key, d.blob_sha256, d.created_at, d.title, d.pattern, d.updated_at_ms '
      + 'FROM project_content_drafts d '
      + 'JOIN project_content_entities e ON e.project_id = d.project_id AND e.resource_id = d.resource_id '
      + 'JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id '
      + 'WHERE e.project_id = ? AND e.kind = ? AND e.name = ? AND e.deleted = 0 AND r.state = \'live\' AND d.draft_id = ?',
    ).bind(projectId, kind, name, draftId).first<IDraftRow>();
    return row ? draftOf(row) : null;
  }

  /** Read one version pointer by `(projectId, kind, name, rev)` for a live entity. */
  async readVersion(projectId: string, kind: ContentKind, name: string, rev: number): Promise<IContentVersionRecord | null> {
    if (!AccessPassPolicy.text(projectId, 512) || !isKind(kind)) throw new IdentityError('INVALID_REQUEST');
    assertEntityName(name);
    assertPositiveInt(rev);
    const row = await this.db.prepare(
      'SELECT v.resource_id, v.rev, v.status, v.blob_key, v.blob_sha256, v.pattern, v.roots_entry_json, v.created_at_ms '
      + 'FROM project_content_versions v '
      + 'JOIN project_content_entities e ON e.project_id = v.project_id AND e.resource_id = v.resource_id '
      + 'JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id '
      + 'WHERE e.project_id = ? AND e.kind = ? AND e.name = ? AND e.deleted = 0 AND r.state = \'live\' AND v.rev = ?',
    ).bind(projectId, kind, name, rev).first<IVersionRow>();
    return row ? versionOf(row) : null;
  }

  /** Read the sorted live page routes of a project directly from SQLite. */
  async liveRoutes(projectId: string): Promise<readonly ISiteManifestRoute[]> {
    if (!AccessPassPolicy.text(projectId, 512)) throw new IdentityError('INVALID_REQUEST');
    const rows = await this.db.prepare(
      'SELECT e.name, e.live_rev, e.endpoint, v.blob_key, v.pattern '
      + 'FROM project_content_entities e '
      + 'JOIN project_content_versions v ON v.project_id = e.project_id AND v.resource_id = e.resource_id AND v.rev = e.live_rev '
      + 'WHERE e.project_id = ? AND e.kind = \'pages\' AND e.deleted = 0 AND e.live_rev IS NOT NULL AND v.pattern IS NOT NULL',
    ).bind(projectId).all<{
      name: string;
      live_rev: number;
      endpoint: 'handler' | 'action' | null;
      blob_key: string;
      pattern: string;
    }>();
    const routes: ISiteManifestRoute[] = [];
    for (const row of rows.results) {
      if (!row.pattern.startsWith('/')) continue;
      routes.push({
        pattern: row.pattern,
        name: row.name,
        rev: row.live_rev,
        blob: row.blob_key,
        ...(row.endpoint ? { endpoint: row.endpoint } : {}),
      });
    }
    return sortManifestRoutes(routes);
  }
}
