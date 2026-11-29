import {
  ContentError,
  ContentPublisher,
  ContentRepository,
  endpointSpecOf,
  homeFrameOf,
  pageAsPrefab,
  prefabAsPage,
  startedPage,
} from '@mosetta/content';
import type {
  TContentKind,
  TContentSchemas,
  IContentMeta,
  IContentMutationTarget,
  IContentPublicationCatalog,
  IPageDoc,
  IPrefabDoc,
} from '@mosetta/content';
import { PageEditEngine } from '@mosetta/content/pageEdits';
import { metaPath } from '@mosetta/content/paths';
import { parseContentPath } from '@mosetta/content/policy';
import { Errors } from '@mosetta/core';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import type { ICatalogSettingsEntry } from '@mosetta/settings/check';
import { isManagedContentKind } from './devContentTransport';
import type { DevPlanningTransport } from './devContentTransport';
import type { IDevContentResource, IDevContentState, TDevContentMutationAction } from './devContentTypes';
import { deepClone } from './devShared';

const ALLOWED_FIELDS: Record<TDevContentMutationAction, readonly string[]> = {
  create: ['kind', 'name', 'scopeId', 'document', 'type', 'preset'],
  fork: ['target', 'source'],
  save: ['target', 'draftId', 'document', 'replacement'],
  discard: ['target', 'draftId'],
  publish: ['target', 'draftId', 'title'],
  delete: ['target'],
  move: ['target', 'scopeId', 'name'],
};

const DRAFT_ACTIONS = new Set<TDevContentMutationAction>(['save', 'discard', 'publish']);
const FORBIDDEN_DOC_KEYS = ['scopeId', 'accessVersion', 'locked', 'versions', 'live'];
const TARGET_KEYS = ['resourceId', 'incarnation', 'accessVersion'];
const PRESERVED_REPLACE_FIELDS = ['createdAt', 'title', 'baseRev'];

export interface IResourceResolution {
  readonly resource: IDevContentResource;
  readonly created: boolean;
}

export interface IActionExecutionContext {
  readonly action: TDevContentMutationAction;
  readonly input: Record<string, unknown>;
  readonly state: IDevContentState;
  readonly resource: IDevContentResource;
  readonly meta: IContentMeta | null;
  readonly transport: DevPlanningTransport;
  readonly repository: ContentRepository;
  readonly schemas: TContentSchemas;
  readonly catalogue: IContentPublicationCatalog;
}

export function resourceTargetOf(resource: IDevContentResource): IContentMutationTarget {
  return {
    resourceId: resource.resourceId,
    incarnation: resource.incarnation,
    accessVersion: resource.accessVersion,
  };
}

export function isValidMutationInput(
  action: TDevContentMutationAction,
  input: unknown,
  schemas: TContentSchemas,
): input is Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const record = input as Record<string, unknown>;
  const allowed = ALLOWED_FIELDS[action];
  if (Object.keys(record).some((key) => !allowed.includes(key))) return false;
  if (DRAFT_ACTIONS.has(action) && !schemas.draftId.safeParse(record.draftId).success) return false;
  if (record.title !== undefined && (typeof record.title !== 'string' || record.title.length > 200)) return false;
  if (record.replacement !== undefined && typeof record.replacement !== 'boolean') return false;
  return true;
}

function isValidCreateInput(input: Record<string, unknown>, schemas: TContentSchemas): boolean {
  const validKind = input.kind === 'pages' || input.kind === 'prefabs';
  const validType = input.type === undefined || input.type === 'unit' || input.type === 'page';
  const validPreset = input.preset === undefined || typeof input.preset === 'boolean';
  return validKind && schemas.entityName.safeParse(input.name).success && input.scopeId === 'common' && validType && validPreset;
}

export function resolveMutationResource(options: {
  readonly action: TDevContentMutationAction;
  readonly input: Record<string, unknown>;
  readonly state: IDevContentState;
  readonly schemas: TContentSchemas;
}): IResourceResolution | null {
  const { action, input, state, schemas } = options;
  if (action === 'create') {
    if (!isValidCreateInput(input, schemas)) return null;
    if (state.resources.some((one) => one.state === 'live' && one.kind === input.kind && one.name === input.name)) {
      throw new ContentError('ALREADY_EXISTS', 'Resource exists');
    }
    return {
      created: true,
      resource: {
        resourceId: crypto.randomUUID(),
        incarnation: crypto.randomUUID(),
        accessVersion: 1,
        kind: input.kind as TContentKind,
        name: input.name as string,
        state: 'live',
      },
    };
  }
  const target = input.target as IContentMutationTarget | undefined;
  if (!target || Object.keys(target).some((key) => !TARGET_KEYS.includes(key))) return null;
  const found = state.resources.find((one) => one.resourceId === target.resourceId && one.state === 'live');
  if (!found) throw new ContentError('NOT_FOUND', 'Unknown resource');
  if (found.incarnation !== target.incarnation || found.accessVersion !== target.accessVersion) {
    throw new ContentError('CONFLICT', 'Resource changed');
  }
  return { created: false, resource: found };
}

export function validateContentDocument(kind: TContentKind, value: unknown, schemas: TContentSchemas): unknown {
  if (!value || typeof value !== 'object' || FORBIDDEN_DOC_KEYS.some((key) => Object.hasOwn(value, key))) {
    throw new ContentError('CONFLICT', 'Invalid document');
  }
  const parsed = (kind === 'pages' ? schemas.pageDoc : schemas.prefabDoc).safeParse(value);
  if (!parsed.success) throw new ContentError('CONFLICT', 'Invalid document');
  return deepClone(parsed.data);
}

async function loadPublishedDoc(repository: ContentRepository, kind: TContentKind, entity: string): Promise<IPageDoc | null> {
  try {
    const loaded = await repository.load(kind, entity);
    return kind === 'prefabs' ? prefabAsPage(loaded.doc as IPrefabDoc) : loaded.doc as IPageDoc;
  } catch (error) {
    if (error instanceof ContentError && (error.code === 'NOT_FOUND' || error.code === 'NO_REVISION')) return null;
    throw error;
  }
}

async function applyCreateAction(ctx: IActionExecutionContext): Promise<Record<string, unknown>> {
  const { kind, name } = ctx.resource;
  let document = validateContentDocument(kind, ctx.input.document, ctx.schemas);
  const result: Record<string, unknown> = {};
  if (kind === 'pages' && ctx.input.preset) {
    const preset = await loadPublishedDoc(ctx.repository, 'prefabs', 'pagePreset');
    const home = preset ? null : await loadPublishedDoc(ctx.repository, 'pages', 'home');
    const blocks = preset ? preset.children ?? [] : home ? homeFrameOf(home.children ?? []) : [];
    const page = document as IPageDoc;
    const placed = startedPage(blocks, page.children ?? []);
    if (placed.started) {
      document = validateContentDocument(kind, { ...page, children: placed.children }, ctx.schemas);
      result.started = preset ? 'pagePreset' : 'home';
    }
  }
  result.draftId = await ctx.repository.create(kind, name, document, 'common', ctx.input.type as 'page' | 'unit' | undefined);
  result.target = resourceTargetOf(ctx.resource);
  return result;
}

async function applyForkAction(ctx: IActionExecutionContext): Promise<Record<string, unknown>> {
  const { kind, name } = ctx.resource;
  const source = ctx.input.source as { document?: unknown; revision?: number } | null;
  const badKeys = !source || Object.keys(source).some((key) => key !== 'document' && key !== 'revision');
  const bothPresent = Boolean(source && Object.hasOwn(source, 'document') && Object.hasOwn(source, 'revision'));
  if (badKeys || bothPresent) throw new ContentError('CONFLICT', 'Invalid fork');
  if (source.revision !== undefined && (!Number.isSafeInteger(source.revision) || source.revision < 1)) {
    throw new ContentError('CONFLICT', 'Invalid revision');
  }
  const forked = Object.hasOwn(source, 'document')
    ? await ctx.repository.forkDraft(kind, name, validateContentDocument(kind, source.document, ctx.schemas))
    : await ctx.repository.createDraft(kind, name, source.revision);
  if (endpointSpecOf(forked.doc)?.kind !== ctx.meta!.endpoint) {
    throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
  }
  return { draftId: forked.id };
}

async function applySaveAction(ctx: IActionExecutionContext): Promise<Record<string, unknown>> {
  const { kind, name } = ctx.resource;
  const draftId = ctx.input.draftId as string;
  let next = validateContentDocument(kind, ctx.input.document, ctx.schemas);
  if (ctx.input.replacement) {
    const old = (await ctx.repository.loadDraft<Record<string, unknown>>(kind, name, draftId)).doc;
    if (!Number.isSafeInteger(old.seq) || (old.seq as number) < 1 || (old.seq as number) >= Number.MAX_SAFE_INTEGER) {
      throw new ContentError('CONFLICT', 'Invalid sequence');
    }
    const proposed = next as Record<string, unknown>;
    const fields = Object.fromEntries(PRESERVED_REPLACE_FIELDS.filter((key) => Object.hasOwn(old, key)).map((key) => [key, old[key]]));
    const previous = kind === 'prefabs' ? prefabAsPage(old as unknown as IPrefabDoc) : old as unknown as IPageDoc;
    const page = kind === 'prefabs' ? prefabAsPage(proposed as unknown as IPrefabDoc) : proposed as unknown as IPageDoc;
    const replaced = { ...PageEditEngine.replacedPage(previous, { ...page, ...fields }), seq: proposed.seq as number };
    next = kind === 'prefabs' ? pageAsPrefab(replaced) : replaced;
  }
  if (endpointSpecOf(next)?.kind !== ctx.meta!.endpoint) {
    throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
  }
  await ctx.repository.saveDraft(kind, name, draftId, next);
  return {};
}

async function applyPublishAction(ctx: IActionExecutionContext): Promise<Record<string, unknown>> {
  const { kind, name } = ctx.resource;
  const draftId = ctx.input.draftId as string;
  const draft = await ctx.repository.loadDraft(kind, name, draftId);
  if (endpointSpecOf(draft.doc)?.kind !== ctx.meta!.endpoint) {
    throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
  }
  const publisher = new ContentPublisher(
    ctx.repository,
    ctx.catalogue,
    ctx.transport,
    (page, descriptors) => treeSettingsIssues(page, blockSchemas(descriptors as readonly ICatalogSettingsEntry[])).map(settingsIssueLine),
  );
  const live = await publisher.publish(ctx.schemas, { kind, name, draftId, title: ctx.input.title as string | undefined });
  return { live };
}

async function applyMoveAction(ctx: IActionExecutionContext): Promise<Record<string, unknown>> {
  const { kind, name } = ctx.resource;
  const destination = (ctx.input.name as string | undefined) ?? name;
  if (ctx.input.scopeId !== 'common' || !ctx.schemas.entityName.safeParse(destination).success) {
    throw new ContentError('CONFLICT', 'Local profile has one scope');
  }
  if (destination !== name && ctx.state.resources.some((one) => one.state === 'live' && one.kind === kind && one.name === destination)) {
    throw new ContentError('ALREADY_EXISTS', 'Destination exists');
  }
  const nextMeta = { ...ctx.meta!, accessVersion: ctx.resource.accessVersion + 1 };
  if (destination === name) {
    await ctx.transport.write(metaPath(kind, name), nextMeta);
  } else {
    if ((await ctx.transport.keys(`${kind}/${destination}/`)).length) {
      throw new ContentError('ALREADY_EXISTS', 'Destination exists');
    }
    const sourcePrefix = `${kind}/${name}/`;
    for (const key of await ctx.transport.keys(sourcePrefix)) {
      const parsed = parseContentPath(key);
      if (!parsed || !isManagedContentKind(parsed.kind)) {
        throw new ContentError('CONFLICT', 'Unknown local content requires inventory');
      }
      if (parsed.kind === 'meta') continue;
      const bytes = await ctx.transport.bytes(key);
      if (bytes === null) throw new ContentError('CONFLICT', 'Local source changed');
      await ctx.transport.writeBytes(`${kind}/${destination}/${key.slice(sourcePrefix.length)}`, bytes);
    }
    await ctx.transport.write(metaPath(kind, destination), nextMeta);
    await ctx.transport.delete(`${kind}/${name}`);
  }
  return { target: { ...resourceTargetOf(ctx.resource), accessVersion: ctx.resource.accessVersion + 1 } };
}

export async function executeContentAction(ctx: IActionExecutionContext): Promise<Record<string, unknown>> {
  switch (ctx.action) {
    case 'create':
      return applyCreateAction(ctx);
    case 'fork':
      return applyForkAction(ctx);
    case 'save':
      return applySaveAction(ctx);
    case 'discard':
      await ctx.repository.discardDraft(ctx.resource.kind, ctx.resource.name, ctx.input.draftId as string);
      return {};
    case 'publish':
      return applyPublishAction(ctx);
    case 'delete':
      await ctx.repository.delete(ctx.resource.kind, ctx.resource.name);
      return {};
    case 'move':
      return applyMoveAction(ctx);
    default:
      return Errors.assertNever(ctx.action, 'executeContentAction');
  }
}
