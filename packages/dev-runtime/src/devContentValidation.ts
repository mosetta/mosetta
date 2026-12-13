// Mutation input validation and resource resolution helpers for `DevContentCommands`.
import { ContentError } from '@mosetta/content';
import type { TContentKind, TContentSchemas, IContentMutationTarget } from '@mosetta/content';
import type { IDevContentEnv } from './devContentProject';
import { isDevScope } from './devContentScopes';
import type { IResource, IState } from './devContentTransport';
import { detectVirtualWorkbench, VIRTUAL_WORKBENCH_TARGET } from './devVirtualWorkbench';

const ALLOWED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  create: ['kind', 'name', 'scopeId', 'document', 'type', 'preset'],
  fork: ['target', 'source'],
  save: ['target', 'draftId', 'document', 'replacement'],
  discard: ['target', 'draftId'],
  publish: ['target', 'draftId', 'title'],
  move: ['target', 'scopeId', 'name'],
  delete: ['target'],
  managedDetach: ['target'],
  managedCopy: ['target', 'name', 'pattern'],
};

export const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export const resourceTargetDto = (resource: IResource): IContentMutationTarget => ({
  resourceId: resource.resourceId,
  incarnation: resource.incarnation,
  accessVersion: resource.accessVersion,
});

export function validateMutationShape(action: string, input: Record<string, unknown>, schemas: TContentSchemas): boolean {
  const allowed = ALLOWED_FIELDS[action] ?? ['target'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !allowed.includes(key))) {
    return false;
  }
  if (['save', 'discard', 'publish'].includes(action) && !schemas.draftId.safeParse(input.draftId).success) {
    return false;
  }
  if (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 200)) return false;
  if (input.replacement !== undefined && typeof input.replacement !== 'boolean') return false;
  return true;
}

export function parseValidatedDocument(kind: TContentKind, value: unknown, schemas: TContentSchemas): unknown {
  if (!value || typeof value !== 'object' || ['scopeId', 'accessVersion', 'locked', 'versions', 'live'].some((key) => Object.hasOwn(value, key))) {
    throw new ContentError('CONFLICT', 'Invalid document');
  }
  const parsed = (kind === 'pages' ? schemas.pageDoc : schemas.prefabDoc).safeParse(value);
  if (!parsed.success) throw new ContentError('CONFLICT', 'Invalid document');
  return cloneJson(parsed.data);
}

export interface IResolveResourceContext {
  readonly action: string;
  readonly input: Record<string, unknown>;
  readonly state: IState;
  readonly schemas: TContentSchemas;
  readonly env: IDevContentEnv;
}

async function resolveCreateResource(
  ctx: IResolveResourceContext,
): Promise<{ readonly ok: true; readonly resource: IResource; readonly created: boolean } | { readonly ok: false }> {
  const { input, state, schemas, env } = ctx;
  const kind = input.kind;
  const validCreate = (kind === 'pages' || kind === 'prefabs')
    && schemas.entityName.safeParse(input.name).success
    && isDevScope(env, input.scopeId)
    && (input.type === undefined || input.type === 'unit' || input.type === 'page')
    && (input.preset === undefined || typeof input.preset === 'boolean');
  if (!validCreate) return { ok: false };
  if (kind === 'pages' && input.name === 'workbench' && await detectVirtualWorkbench(env)) {
    throw new ContentError('LOCKED', 'Platform resource');
  }
  if (state.resources.some((one) => one.state === 'live' && one.kind === kind && one.name === input.name)) {
    throw new ContentError('ALREADY_EXISTS', 'Resource exists');
  }
  return {
    ok: true,
    created: true,
    resource: {
      resourceId: crypto.randomUUID(),
      incarnation: crypto.randomUUID(),
      accessVersion: 1,
      kind,
      name: input.name as string,
      scopeId: input.scopeId as string,
      state: 'live',
    },
  };
}

async function resolveExistingResource(
  ctx: IResolveResourceContext,
): Promise<{ readonly ok: true; readonly resource: IResource; readonly created: boolean } | { readonly ok: false }> {
  const { input, state, env } = ctx;
  const target = input.target as IContentMutationTarget | undefined;
  if (!target || Object.keys(target).some((key) => !['resourceId', 'incarnation', 'accessVersion'].includes(key))) {
    return { ok: false };
  }
  if (target.resourceId === VIRTUAL_WORKBENCH_TARGET.resourceId && await detectVirtualWorkbench(env)) {
    throw new ContentError('LOCKED', 'Platform resource');
  }
  const found = state.resources.find((one) => one.resourceId === target.resourceId && one.state === 'live');
  if (!found) throw new ContentError('NOT_FOUND', 'Unknown resource');
  if (found.incarnation !== target.incarnation || found.accessVersion !== target.accessVersion) {
    throw new ContentError('CONFLICT', 'Resource changed');
  }
  return { ok: true, created: false, resource: found };
}

export function resolveMutationResource(
  ctx: IResolveResourceContext,
): Promise<{ readonly ok: true; readonly resource: IResource; readonly created: boolean } | { readonly ok: false }> {
  return ctx.action === 'create' ? resolveCreateResource(ctx) : resolveExistingResource(ctx);
}
