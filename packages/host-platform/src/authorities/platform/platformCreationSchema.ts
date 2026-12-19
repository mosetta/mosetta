import { IdentityError } from '@mosetta/identity';
import { createProjectMemorySchemas } from '@mosetta/content';
import type { TContentSchemas } from '@mosetta/content';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { IStoreConnector } from '@mosetta/stores';
import { subdomainIssue } from '@mosetta/tenancy';
import type {
  IPerson,
  IProjectCreationReceipt,
  IProjectMediaStorageBinding,
  IProjectRecord,
  IProjectTemplateEntry,
  ISqlDatabase,
  ISqlStatement,
} from '@mosetta/tenancy';
import type { IPortableProjectMemoryRuntime } from '../projectMemory/projectMemoryRuntime';
import { readBoundedResponseBody } from '../resourceReadAuthority';

export interface IRootProjectInitializationPlan {
  readonly notes?: string;
  readonly resources?: readonly ({ readonly kind: 'web'; readonly url: string } | { readonly kind: 'github'; readonly fullName: string; readonly installationId: number })[];
  readonly task?: Readonly<Record<string, unknown>>;
}

export interface IRootProjectCreateRequest {
  readonly requestId: string;
  readonly subdomain: string;
  readonly initialization?: IRootProjectInitializationPlan;
}

export interface IRootProjectCreateInitializedRequest {
  readonly requestId: string;
  readonly subdomain: string;
  /** Root-normalized semantic caller intent, excluding generated timestamps/display metadata. */
  readonly intent: Readonly<Record<string, unknown>>;
}

export interface IRootProjectCreationContext {
  readonly createdAt: string;
  readonly person: IPerson;
  readonly projectId: string;
  readonly creationId: string;
}

export type TProjectInitializationBuilder = (context: IRootProjectCreationContext) => Promise<IRootProjectInitializationPlan>;

/** Portable project creation runtime: all media, service-migration and per-project DB ports are injected. */
export interface IPortableProjectCreationRuntime extends IPortableProjectMemoryRuntime {
  readonly createMediaBinding: (project: IProjectRecord, providers: readonly IStoreConnector[]) => Promise<IProjectMediaStorageBinding>;
  readonly assertPublishedMedia: (database: ISqlDatabase, projectId: string, document: unknown) => Promise<void>;
  readonly internalMigrations: Parameters<IDatabaseRpc['migrate']>[0];
  readonly templateEntities: readonly IProjectTemplateEntry[];
  readonly templateSubdomain: string;
  readonly configurationId: string;
  readonly storageBucket: string | null;
  readonly newcomerLimit: number;
  readonly schemas: TContentSchemas;
  readonly fetch: typeof fetch;
}

export type TRootProjectCreationResult
  = | { readonly ok: true; readonly createdNow: boolean; readonly receipt: IProjectCreationReceipt }
  | { readonly ok: false; readonly code: 'INVALID_SUBDOMAIN' | 'CONFLICT' | 'SUBDOMAIN_TAKEN' | 'LIMIT_REACHED' | 'TEMPLATE_CHANGED' | 'CREATION_HELD' | 'PROJECT_DELETED' | 'PROJECT_RETIRED'; readonly receipt?: IProjectCreationReceipt };

export function canonicalJson(value: unknown): string {
  let visited = 0;
  const visit = (item: unknown, depth: number): unknown => {
    if (++visited > 100_000 || depth > 128 || (typeof item === 'number' && !Number.isFinite(item))) throw new IdentityError('INVALID_REQUEST');
    if (Array.isArray(item)) return item.map((entry) => visit(entry, depth + 1));
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, visit(entry, depth + 1)]));
    }
    return item;
  };
  return JSON.stringify(visit(value, 0));
}

type TInitResource = NonNullable<IRootProjectInitializationPlan['resources']>[number];

function normalizeInitializationResources(
  rawResources: IRootProjectInitializationPlan['resources'],
  metadata: ReturnType<typeof createProjectMemorySchemas>['inputs'],
): readonly TInitResource[] | undefined {
  if (rawResources === undefined) return undefined;
  if (!Array.isArray(rawResources) || rawResources.length > 32) throw new IdentityError('INVALID_REQUEST');
  return (rawResources as readonly TInitResource[]).map((one): TInitResource => {
    if (!metadata.linkResource.safeParse({ scopeId: 'common', link: one }).success) throw new IdentityError('INVALID_REQUEST');
    if (one.kind === 'web' && Object.keys(one).every((key) => ['kind', 'url'].includes(key)) && typeof one.url === 'string') {
      return { kind: 'web', url: one.url };
    }
    if (one.kind === 'github' && Object.keys(one).every((key) => ['kind', 'fullName', 'installationId'].includes(key))
      && typeof one.fullName === 'string' && Number.isSafeInteger(one.installationId)) {
      return { kind: 'github', fullName: one.fullName, installationId: one.installationId };
    }
    throw new IdentityError('INVALID_REQUEST');
  });
}

function normalizeInitializationTask(rawTask: IRootProjectInitializationPlan['task']): Record<string, unknown> | undefined {
  if (rawTask === undefined) return undefined;
  if (!rawTask || typeof rawTask !== 'object' || Array.isArray(rawTask)) throw new IdentityError('INVALID_REQUEST');
  const task: Record<string, unknown> = { ...rawTask };
  delete task.by;
  delete task.at;
  if (typeof task.task !== 'string' || !task.task.trim() || task.task.length > 40_000) throw new IdentityError('INVALID_REQUEST');
  return task;
}

function normalizeInitializationPlan(init: IRootProjectInitializationPlan | undefined): IRootProjectInitializationPlan | undefined {
  if (!init) return undefined;
  if (Object.keys(init).some((key) => !['notes', 'resources', 'task'].includes(key))) throw new IdentityError('INVALID_REQUEST');
  const metadata = createProjectMemorySchemas(serverSchemaBuilder).inputs;
  if (init.notes !== undefined) {
    if (typeof init.notes !== 'string' || init.notes.length > 100_000 || !metadata.createNotes.safeParse({ scopeId: 'common', text: init.notes }).success) {
      throw new IdentityError('INVALID_REQUEST');
    }
  }
  const task = normalizeInitializationTask(init.task);
  const resources = normalizeInitializationResources(init.resources, metadata);
  return {
    ...(init.notes !== undefined ? { notes: init.notes } : {}),
    ...(resources ? { resources } : {}),
    ...(task ? { task } : {}),
  };
}

export function normalizeCreateRequest(input: IRootProjectCreateRequest): IRootProjectCreateRequest {
  if (!input || Object.keys(input).some((key) => !['requestId', 'subdomain', 'initialization'].includes(key))
    || !/^[A-Za-z0-9_.-]{8,128}$/.test(input.requestId)
    || typeof input.subdomain !== 'string' || subdomainIssue(input.subdomain)) {
    throw new IdentityError('INVALID_REQUEST');
  }
  const initialization = normalizeInitializationPlan(input.initialization);
  const result: IRootProjectCreateRequest = {
    requestId: input.requestId,
    subdomain: input.subdomain,
    ...(initialization ? { initialization } : {}),
  };
  const encoded = canonicalJson(result);
  if (encoded.length > 256_000) throw new IdentityError('INVALID_REQUEST');
  return JSON.parse(encoded) as IRootProjectCreateRequest;
}

export async function bufferedResponse(response: Response): Promise<Response> {
  const limit = 16 * 1024 * 1024;
  const advertised = Number(response.headers.get('content-length'));
  if (Number.isFinite(advertised) && advertised > limit) {
    await response.body?.cancel();
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  const { bytes } = await readBoundedResponseBody(response);
  return new Response([101, 204, 205, 304].includes(response.status) ? null : bytes, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function createGuardedDatabase(raw: ISqlDatabase, checkpoint: () => void): ISqlDatabase {
  const statements = new WeakMap<ISqlStatement, { sql: string; params: readonly unknown[] }>();
  const statement = (sql: string, params: readonly unknown[] = []): ISqlStatement => {
    const one: ISqlStatement = {
      bind: (...values) => statement(sql, values),
      first: <T>() => {
        checkpoint();
        return raw.prepare(sql).bind(...params).first<T>();
      },
      all: <T>() => {
        checkpoint();
        return raw.prepare(sql).bind(...params).all<T>();
      },
      run: () => {
        checkpoint();
        return raw.prepare(sql).bind(...params).run();
      },
    };
    statements.set(one, { sql, params });
    return one;
  };
  return {
    prepare: (sql) => statement(sql),
    batch: (pending) => {
      checkpoint();
      return raw.batch(pending.map((one) => {
        const value = statements.get(one);
        if (!value) throw new IdentityError('FORBIDDEN');
        return raw.prepare(value.sql).bind(...value.params);
      }));
    },
  };
}
