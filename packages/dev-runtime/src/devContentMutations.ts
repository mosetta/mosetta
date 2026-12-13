// Mutation action execution helpers for `DevContentCommands`.
import {
  ContentError,
  ContentPublisher,
  endpointSpecOf,
  homeFrameOf,
  pageAsPrefab,
  prefabAsPage,
  startedPage,
} from '@mosetta/content';
import type {
  TContentKind,
  ContentRepository,
  TContentSchemas,
  IContentMeta,
  IContentPublicationCatalog,
  IPageDoc,
  IPrefabDoc,
} from '@mosetta/content';
import { PageEditEngine } from '@mosetta/content/pageEdits';
import { metaPath } from '@mosetta/content/paths';
import { parseContentPath } from '@mosetta/content/policy';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import type { ICatalogSettingsEntry } from '@mosetta/settings/check';
import type { IDevContentEnv } from './devContentProject';
import { isDevScope, resourceScope } from './devContentScopes';
import type { DevPlanningTransport, IResource, IState } from './devContentTransport';
import {
  cloneJson,
  parseValidatedDocument,
  resolveMutationResource,
  resourceTargetDto,
  validateMutationShape,
} from './devContentValidation';
import { copyDevPalettePage, detachDevPalettePage } from './devManagedPaletteContent';
import { detectVirtualWorkbench } from './devVirtualWorkbench';

export { cloneJson, resolveMutationResource, resourceTargetDto, validateMutationShape };

export interface IMutationActionContext {
  readonly action: string;
  readonly input: Record<string, unknown>;
  readonly resource: IResource;
  readonly state: IState;
  readonly transport: DevPlanningTransport;
  readonly repository: ContentRepository;
  readonly meta: IContentMeta | null;
  readonly schemas: TContentSchemas;
  readonly catalogue: IContentPublicationCatalog;
  readonly env: IDevContentEnv;
}

async function moveFiles(
  options: {
    readonly transport: DevPlanningTransport;
    readonly kind: TContentKind;
    readonly name: string;
    readonly destination: string;
    readonly meta: IContentMeta;
    readonly version: number;
    readonly scopeId: string;
  },
): Promise<void> {
  const { transport, kind, name, destination, meta, version, scopeId } = options;
  if (destination === name) {
    await transport.write(metaPath(kind, name), { ...meta, scopeId, accessVersion: version + 1 });
    return;
  }
  if ((await transport.keys(`${kind}/${destination}/`)).length) {
    throw new ContentError('ALREADY_EXISTS', 'Destination exists');
  }
  for (const key of await transport.keys(`${kind}/${name}/`)) {
    const parsed = parseContentPath(key);
    if (!parsed || !['meta', 'version', 'draft'].includes(parsed.kind)) {
      throw new ContentError('CONFLICT', 'Unknown local content requires inventory');
    }
    if (parsed.kind === 'meta') continue;
    const bytes = await transport.bytes(key);
    if (bytes === null) throw new ContentError('CONFLICT', 'Local source changed');
    await transport.writeBytes(`${kind}/${destination}/${key.slice(`${kind}/${name}/`.length)}`, bytes);
  }
  await transport.write(metaPath(kind, destination), { ...meta, scopeId, accessVersion: version + 1 });
  await transport.delete(`${kind}/${name}`);
}

async function executeCreate(ctx: IMutationActionContext): Promise<Record<string, unknown>> {
  const { resource, input, repository, schemas } = ctx;
  const { kind, name } = resource;
  const result: Record<string, unknown> = {};
  let document = parseValidatedDocument(kind, input.document, schemas);
  if (kind === 'pages' && input.preset) {
    const loadPublished = async (collection: TContentKind, entity: string): Promise<IPageDoc | null> => {
      try {
        const loaded = await repository.load(collection, entity);
        return collection === 'prefabs' ? prefabAsPage(loaded.doc as IPrefabDoc) : loaded.doc as IPageDoc;
      } catch (error) {
        if (error instanceof ContentError && ['NOT_FOUND', 'NO_REVISION'].includes(error.code)) return null;
        throw error;
      }
    };
    const preset = await loadPublished('prefabs', 'pagePreset');
    const home = preset ? null : await loadPublished('pages', 'home');
    const blocks = preset ? preset.children ?? [] : home ? homeFrameOf(home.children ?? []) : [];
    const page = document as IPageDoc;
    const placed = startedPage(blocks, page.children ?? []);
    if (placed.started) {
      document = parseValidatedDocument(kind, { ...page, children: placed.children }, schemas);
      result.started = preset ? 'pagePreset' : 'home';
    }
  }
  result.draftId = await repository.create(kind, name, document, resourceScope(resource), input.type as 'page' | 'unit' | undefined);
  result.target = resourceTargetDto(resource);
  return result;
}

async function executeFork(ctx: IMutationActionContext): Promise<Record<string, unknown>> {
  const { resource, input, repository, meta, schemas } = ctx;
  const source = input.source as { document?: unknown; revision?: number } | null;
  if (
    !source
    || Object.keys(source).some((key) => key !== 'document' && key !== 'revision')
    || (Object.hasOwn(source, 'document') && Object.hasOwn(source, 'revision'))
  ) {
    throw new ContentError('CONFLICT', 'Invalid fork');
  }
  if (source.revision !== undefined && (!Number.isSafeInteger(source.revision) || source.revision < 1)) {
    throw new ContentError('CONFLICT', 'Invalid revision');
  }
  const forked = Object.hasOwn(source, 'document')
    ? await repository.forkDraft(resource.kind, resource.name, parseValidatedDocument(resource.kind, source.document, schemas))
    : await repository.createDraft(resource.kind, resource.name, source.revision);
  if (endpointSpecOf(forked.doc)?.kind !== meta!.endpoint) {
    throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
  }
  return { draftId: forked.id };
}

async function executeSave(ctx: IMutationActionContext): Promise<Record<string, unknown>> {
  const { resource, input, repository, meta, schemas } = ctx;
  const { kind, name } = resource;
  let next = parseValidatedDocument(kind, input.document, schemas);
  if (input.replacement) {
    const old = (await repository.loadDraft<Record<string, unknown>>(kind, name, input.draftId as string)).doc;
    if (!Number.isSafeInteger(old.seq) || (old.seq as number) < 1 || (old.seq as number) >= Number.MAX_SAFE_INTEGER) {
      throw new ContentError('CONFLICT', 'Invalid sequence');
    }
    const proposed = next as Record<string, unknown>;
    const fields = Object.fromEntries(
      ['createdAt', 'title', 'baseRev'].filter((key) => Object.hasOwn(old, key)).map((key) => [key, old[key]]),
    );
    const previous = kind === 'prefabs' ? prefabAsPage(old as unknown as IPrefabDoc) : old as unknown as IPageDoc;
    const page = kind === 'prefabs' ? prefabAsPage(proposed as unknown as IPrefabDoc) : proposed as unknown as IPageDoc;
    const replaced = { ...PageEditEngine.replacedPage(previous, { ...page, ...fields }), seq: proposed.seq as number };
    next = kind === 'prefabs' ? pageAsPrefab(replaced) : replaced;
  }
  if (endpointSpecOf(next)?.kind !== meta!.endpoint) {
    throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
  }
  await repository.saveDraft(kind, name, input.draftId as string, next);
  return {};
}

async function executeMove(ctx: IMutationActionContext): Promise<Record<string, unknown>> {
  const { resource, input, state, transport, meta, schemas, env } = ctx;
  const { kind, name } = resource;
  if (!isDevScope(env, input.scopeId) || !schemas.entityName.safeParse(input.name ?? name).success) {
    throw new ContentError('CONFLICT', 'Invalid local destination');
  }
  const destination = (input.name as string | undefined) ?? name;
  if (kind === 'pages' && destination === 'workbench' && destination !== name && await detectVirtualWorkbench(env)) {
    throw new ContentError('LOCKED', 'Platform resource');
  }
  if (destination !== name && state.resources.some((one) => one.state === 'live' && one.kind === kind && one.name === destination)) {
    throw new ContentError('ALREADY_EXISTS', 'Destination exists');
  }
  await moveFiles({ transport, kind, name, destination, meta: meta!, version: resource.accessVersion, scopeId: input.scopeId });
  return { target: { ...resourceTargetDto(resource), accessVersion: resource.accessVersion + 1 } };
}

/** Executes a single validated content mutation action against `ContentRepository`. */
export async function executeMutationAction(ctx: IMutationActionContext): Promise<Record<string, unknown>> {
  const { action, resource, input, repository, meta, schemas, catalogue, transport } = ctx;
  if (action === 'managedDetach') return detachDevPalettePage(ctx);
  if (action === 'managedCopy') return copyDevPalettePage(ctx);
  if (action === 'create') return executeCreate(ctx);
  if (action === 'fork') return executeFork(ctx);
  if (action === 'save') return executeSave(ctx);
  if (action === 'discard') {
    await repository.discardDraft(resource.kind, resource.name, input.draftId as string);
    return {};
  }
  if (action === 'publish') {
    const draft = await repository.loadDraft(resource.kind, resource.name, input.draftId as string);
    if (endpointSpecOf(draft.doc)?.kind !== meta!.endpoint) {
      throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
    }
    const publisher = new ContentPublisher(
      repository,
      catalogue,
      transport,
      (page, descriptors) => treeSettingsIssues(page, blockSchemas(descriptors as readonly ICatalogSettingsEntry[])).map(settingsIssueLine),
    );
    const live = await publisher.publish(schemas, {
      kind: resource.kind,
      name: resource.name,
      draftId: input.draftId as string,
      title: input.title as string | undefined,
    });
    return { live };
  }
  if (action === 'delete') {
    await repository.delete(resource.kind, resource.name);
    return {};
  }
  return executeMove(ctx);
}
