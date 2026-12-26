import { AppError } from '@mosetta/core';
import { ContentError, homeFrameOf, prefabAsPage, unitOf } from '@mosetta/content';
import type {
  TContentKind,
  TContentSchemas,
  IContentMutationTarget,
  IContentPublicationCatalog,
  IPageDoc,
  IPrefabDoc,
  TContentMutationResult,
} from '@mosetta/content';
import { underFrozenRoute } from '@mosetta/content/paths';
import { routePatternIssue, routePatternsConflict } from '@mosetta/core/internal';
import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { IStoreCapability } from '@mosetta/stores';
import type {
  IContentEntityRecord,
  IResourceAuthorityCheck,
  IResourceMutationIntent,
  IResourceOwnership,
  ISqlDatabase,
  ResourceReservationAuthority,
  SqlContentManifest,
  TContentManifestFailure,
} from '@mosetta/tenancy';
import { isSafePageRoutePattern } from './managedRoutes';

export type TContentAction = 'create' | 'fork' | 'save' | 'discard' | 'publish' | 'delete' | 'move';

export type TContentPhysicalGate = (request: RequestInfo | URL, init: RequestInit | undefined, send: () => Promise<Response>) => Promise<Response>;

export interface IRootContentStoreBinding {
  readonly projectId: string;
  readonly sourceKey: string;
  readonly sourceGeneration: number;
  open(gate: TContentPhysicalGate): IStoreCapability;
}

export interface IRootContentExecutorInput {
  readonly database: ISqlDatabase;
  readonly authority: ResourceReservationAuthority;
  /** Built from the same primary descriptor/generation as the fixed provider, never client metadata. */
  readonly binding: IRootContentStoreBinding;
  readonly schemas: TContentSchemas;
  readonly catalogue: IContentPublicationCatalog;
  readonly assertCopyRead?: (ownership: IResourceOwnership, check: IResourceAuthorityCheck) => Promise<void>;
  readonly assertPublishedMedia?: (document: unknown) => Promise<void>;
  /** Read-only disclosure after definite cancellation. Absent or refused means generic failure. */
  readonly validationDetails?: (ownership: IResourceOwnership, original: IResourceAuthorityCheck, issues: readonly string[]) => Promise<readonly string[] | undefined>;
}

export interface IContentActionHost {
  readonly state: IRootContentExecutorInput;
  readonly manifests: SqlContentManifest;
  validateDocument(kind: TContentKind, value: unknown): unknown;
  authorize(intent: IResourceMutationIntent, ownership: IResourceOwnership): Promise<IResourceAuthorityCheck>;
  openStore(check: IResourceAuthorityCheck): IStoreCapability;
  openSyncStore(): IStoreCapability;
  readBlob(store: IStoreCapability, blobKey: string): Promise<unknown>;
  loadTarget(input: unknown): Promise<IContentEntityRecord>;
  loadPreset(store: IStoreCapability): Promise<{ from: 'pagePreset' | 'home'; blocks: IPageDoc['children'] } | null>;
  pagePublishIssues(options: { readonly projectId: string; readonly name: string; readonly livePattern: string | null; readonly refs: readonly string[] }): Promise<string[]>;
}

export interface IParsedTargetAction {
  readonly saveDoc?: unknown;
  readonly forkSource?: { readonly document?: unknown; readonly revision?: number };
  readonly draftId?: string;
  readonly publishTitle?: string;
  readonly expectedDraftSeq?: number;
  readonly destination?: { readonly scopeId: string; readonly lookupKey: string };
  readonly moveName?: string;
}

export const ACTION_KEYS: Readonly<Record<TContentAction, readonly string[]>> = {
  create: ['kind', 'name', 'scopeId', 'document', 'type', 'preset'],
  fork: ['target', 'source'],
  save: ['target', 'draftId', 'document', 'replacement'],
  discard: ['target', 'draftId'],
  publish: ['target', 'draftId', 'title', 'expectedDraftSeq'],
  move: ['target', 'scopeId', 'name'],
  delete: ['target'],
};

export const KNOWN_CONTENT_ERROR_CODES = new Set(['NOT_FOUND', 'CONFLICT', 'LOCKED', 'ALREADY_EXISTS', 'NO_DRAFT', 'NO_REVISION', 'TOO_LARGE']);

/** Raised when a page document supplies an unsafe route pattern (e.g. `//foo//bar` or backslashes). */
export class InvalidPageRouteError extends AppError {
  constructor(pattern: unknown) {
    super({
      appErrorType: 'INVALID_PAGE_ROUTE',
      message: `Invalid page route pattern: ${typeof pattern === 'string' ? pattern : String(pattern)}`,
      status: 400,
      exposure: 'public',
      publicMessage: 'Page route pattern must start with a single "/" and cannot contain "//" or backslashes',
    });
  }
}

export function mapManifestFailure(failure: TContentManifestFailure): TContentMutationResult<Record<string, unknown>> {
  if (failure.code === 'FORBIDDEN') throw new IdentityError('FORBIDDEN');
  if (failure.code === 'EXISTS') return { ok: false, code: 'ALREADY_EXISTS' };
  return { ok: false, code: failure.code };
}

export function checkpointAuthority(check: IResourceAuthorityCheck): void {
  const now = Date.now();
  if (check.proof.expiresAt * 1000 <= now) throw new IdentityError('INVALID_PASS');
  if (check.sourceDeadlineMs <= now || (check.cacheable && check.decisionDeadlineMs <= now)) {
    throw new IdentityError('FORBIDDEN');
  }
}

export function validateContentDocument(schemas: TContentSchemas, kind: TContentKind, value: unknown): unknown {
  if (!value || typeof value !== 'object' || ['scopeId', 'accessVersion', 'locked', 'live', 'versions'].some((key) => Object.hasOwn(value, key))) {
    throw new ContentError('CONFLICT', 'Invalid document');
  }
  if (kind === 'pages') {
    const pattern = (value as { pattern?: unknown }).pattern;
    if (typeof pattern === 'string' && (!isSafePageRoutePattern(pattern) || routePatternIssue(pattern) !== null)) {
      throw new InvalidPageRouteError(pattern);
    }
  }
  const valid = (kind === 'pages' ? schemas.pageDoc : schemas.prefabDoc).safeParse(value);
  if (!valid.success) throw new ContentError('CONFLICT', 'Invalid document');
  try {
    return JSON.parse(JSON.stringify(valid.data)) as unknown;
  } catch {
    throw new ContentError('CONFLICT', 'Invalid JSON');
  }
}

export async function readContentBlob(store: IStoreCapability, blobKey: string): Promise<unknown> {
  const res = await store.get(blobKey);
  if (res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  try {
    return await res.json() as unknown;
  } catch {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
}

export async function loadContentTarget(manifests: SqlContentManifest, projectId: string, input: unknown): Promise<IContentEntityRecord> {
  const target = input as IContentMutationTarget | null;
  if (!target || Object.keys(target).some((key) => !['resourceId', 'incarnation', 'accessVersion'].includes(key))
    || !AccessPassPolicy.text(target.resourceId, 512) || !AccessPassPolicy.text(target.incarnation, 512)
    || !Number.isSafeInteger(target.accessVersion) || target.accessVersion < 1) {
    throw new ContentError('CONFLICT', 'Invalid target');
  }
  const entity = await manifests.readEntityById(projectId, target.resourceId);
  if (!entity || entity.deleted || entity.ownership.state !== 'live') {
    throw new ContentError('NOT_FOUND', 'Unknown resource');
  }
  if (entity.ownership.incarnation !== target.incarnation || entity.ownership.accessVersion !== target.accessVersion) {
    throw new ContentError('CONFLICT', 'Resource changed');
  }
  return entity;
}

export async function loadContentPreset(
  manifests: SqlContentManifest,
  projectId: string,
  store: IStoreCapability,
): Promise<{ from: 'pagePreset' | 'home'; blocks: IPageDoc['children'] } | null> {
  const loadLive = async (kind: TContentKind, name: string): Promise<IPageDoc | null> => {
    const entity = await manifests.readEntity(projectId, kind, name);
    if (!entity || entity.liveRev === null) return null;
    const version = entity.versions.find((v) => v.rev === entity.liveRev);
    if (!version) return null;
    const doc = await readContentBlob(store, version.blobKey);
    if (!doc || typeof doc !== 'object') return null;
    return kind === 'prefabs' ? prefabAsPage(doc as IPrefabDoc) : doc as IPageDoc;
  };
  const preset = await loadLive('prefabs', 'pagePreset');
  if (preset) return { from: 'pagePreset', blocks: preset.children ?? [] };
  const home = await loadLive('pages', 'home');
  const frame = home ? homeFrameOf(home.children ?? []) : [];
  return frame.length ? { from: 'home', blocks: frame } : null;
}

async function projectNamespaceOf(database: ISqlDatabase, manifests: SqlContentManifest, projectId: string): Promise<string | null> {
  const head = await manifests.readHead(projectId);
  if (typeof head?.config.namespace === 'string' && head.config.namespace.length > 0) return head.config.namespace;
  const row = await database.prepare('SELECT namespace FROM projects WHERE id = ?').bind(projectId).first<{ namespace: string }>();
  return row?.namespace ?? null;
}

export async function collectPagePublishIssues(
  database: ISqlDatabase,
  manifests: SqlContentManifest,
  options: { readonly projectId: string; readonly name: string; readonly livePattern: string | null; readonly refs: readonly string[] },
): Promise<string[]> {
  const issues: string[] = [];
  const units = options.refs.map(unitOf).filter(unit => unit !== null);
  const namespace = units.length ? await projectNamespaceOf(database, manifests, options.projectId) : null;
  const names = [...new Set(units.filter(unit => unit.namespace === namespace).map(unit => unit.name))];
  if (names.length) {
    const { results } = await database.prepare(
      'SELECT e.name FROM project_content_entities e JOIN resource_ownership r USING (project_id, resource_id) '
      + 'WHERE e.project_id=? AND e.kind=\'prefabs\' AND e.deleted=0 AND e.live_rev IS NOT NULL AND r.state=\'live\' '
      + 'AND e.name IN (SELECT value FROM json_each(?))',
    ).bind(options.projectId, JSON.stringify(names)).all<{ name: string }>();
    const live = new Set(results.map(row => row.name));
    for (const name of names) if (!live.has(name)) issues.push(`the prefab ${name} is not published`);
  }
  if (options.livePattern !== null) {
    if (!isSafePageRoutePattern(options.livePattern)) {
      issues.push(`pattern ${options.livePattern} must start with a single "/" and cannot contain "//" or backslashes`);
    }
    const { results } = await database.prepare(
      'SELECT e.name, e.locked, v.pattern FROM project_content_entities e '
      + 'JOIN project_content_versions v ON v.project_id=e.project_id AND v.resource_id=e.resource_id AND v.rev=e.live_rev '
      + 'JOIN resource_ownership r ON r.project_id=e.project_id AND r.resource_id=e.resource_id AND r.state=\'live\' '
      + 'WHERE e.project_id=? AND e.kind=\'pages\' AND e.name<>? AND e.deleted=0 AND e.live_rev IS NOT NULL',
    ).bind(options.projectId, options.name).all<{ name: string; locked: number; pattern: string | null }>();
    for (const other of results) {
      if (other.pattern && other.locked && underFrozenRoute(options.livePattern, other.pattern)) {
        throw new ContentError('LOCKED', `${options.livePattern} belongs to the platform's page ${other.name}`);
      }
    }
    for (const other of results) {
      if (other.pattern && routePatternsConflict(options.livePattern, other.pattern)) {
        issues.push(`pattern ${options.livePattern} is already live on page ${other.name}`);
      }
    }
  }
  return issues;
}

function parseForkSource(host: IContentActionHost, kind: TContentKind, rawSource: unknown): { readonly document?: unknown; readonly revision?: number } | null {
  const source = rawSource as { document?: unknown; revision?: unknown } | null;
  if (!source || Object.keys(source).some((key) => !['document', 'revision'].includes(key))
    || (Object.hasOwn(source, 'document') && Object.hasOwn(source, 'revision'))) return null;
  if (Object.hasOwn(source, 'document')) return { document: host.validateDocument(kind, source.document) };
  if (source.revision !== undefined) {
    return Number.isSafeInteger(source.revision) && (source.revision as number) >= 1 ? { revision: source.revision as number } : null;
  }
  return {};
}

function parseSaveInput(host: IContentActionHost, entity: IContentEntityRecord, input: Record<string, unknown>): IParsedTargetAction | null {
  if (!host.state.schemas.draftId.safeParse(input.draftId).success) return null;
  if (input.replacement !== undefined && typeof input.replacement !== 'boolean') return null;
  const saveDoc = host.validateDocument(entity.kind, input.document);
  const seq = (saveDoc as { seq?: unknown }).seq;
  if (!Number.isSafeInteger(seq) || (seq as number) < 1) return null;
  return { draftId: input.draftId as string, saveDoc };
}

function parseMoveInput(host: IContentActionHost, entity: IContentEntityRecord, input: Record<string, unknown>): IParsedTargetAction | null {
  const nextName = typeof input.name === 'string' ? input.name : entity.name;
  if (!AccessPassPolicy.text(input.scopeId, 200) || !host.state.schemas.entityName.safeParse(input.name ?? entity.name).success) return null;
  return {
    destination: { scopeId: input.scopeId, lookupKey: `${entity.kind}/${nextName}` },
    moveName: typeof input.name === 'string' && input.name !== entity.name ? input.name : undefined,
  };
}

function parsePublishInput(host: IContentActionHost, input: Record<string, unknown>): IParsedTargetAction | null {
  const { draftId, title, expectedDraftSeq } = input;
  if (!host.state.schemas.draftId.safeParse(draftId).success) return null;
  if (title !== undefined && (typeof title !== 'string' || title.length > 80)) return null;
  if (expectedDraftSeq !== undefined && (typeof expectedDraftSeq !== 'number' || !Number.isSafeInteger(expectedDraftSeq) || expectedDraftSeq < 1)) return null;
  return { draftId: draftId as string, publishTitle: title, expectedDraftSeq };
}

export function parseTargetActionInput(
  host: IContentActionHost,
  entity: IContentEntityRecord,
  options: { readonly action: Exclude<TContentAction, 'create'>; readonly input: Record<string, unknown> },
): IParsedTargetAction | null {
  const { action, input } = options;
  switch (action) {
    case 'save':
      return parseSaveInput(host, entity, input);
    case 'discard':
      return host.state.schemas.draftId.safeParse(input.draftId).success ? { draftId: input.draftId as string } : null;
    case 'publish':
      return parsePublishInput(host, input);
    case 'fork': {
      const forkSource = parseForkSource(host, entity.kind, input.source);
      return forkSource ? { forkSource } : null;
    }
    case 'move':
      return parseMoveInput(host, entity, input);
    case 'delete':
      return {};
  }
}
