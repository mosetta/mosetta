import { putAll } from '@mosetta/build/release-artifacts';
import { IdentityError } from '@mosetta/identity';
import { safeStoreKey } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { projectPrefix, SqlMediaStorageBindings, SqlProjectRetirements } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import type { IRootCodeIoConfig } from '../authorities/codeIoRuntime';
import { INTERNAL_SECRET_HEADER, normalizeInternalSecret } from '../internal/internalAuth';
import type { IHttpFetcher } from '../internal/internalAuth';
import { logTelemetry } from '../platform/telemetry';
import { GcStoreClient } from './gcStoreClient';

export interface IProjectPurgePorts {
  readonly destroyProjectDatabases: (projectId: string) => Promise<void>;
  readonly purgeCode: (projectId: string) => Promise<void>;
  readonly waitUntil?: (work: Promise<unknown>) => void;
  readonly storeFetch?: typeof fetch;
  readonly deletePrefix?: (bucket: string, prefix: string) => Promise<void>;
}

export interface IProjectPurgeConfig {
  readonly projectPurge?: IProjectPurgePorts;
  readonly cabinetProjectId?: string;
  readonly templateSubdomain?: string;
}

export interface IProjectPurgeOptions extends IProjectPurgeConfig {
  readonly database: ISqlDatabase;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
}

export function isProtectedProject(project: IProjectRecord, config: IProjectPurgeConfig): boolean {
  return project.mode !== 'shared' || !config.cabinetProjectId || project.id === config.cabinetProjectId
    || ['platform', 'cabinet', 'template', config.templateSubdomain].includes(project.subdomain);
}

function checkOwner(project: IProjectRecord, config: IProjectPurgeConfig): void {
  if (isProtectedProject(project, config)
    || !/^[a-z0-9][a-z0-9-]*$/.test(project.subdomain) || !/^[a-z0-9][a-z0-9-]*$/.test(project.id)) {
    throw new IdentityError('INVALID_CONFIG');
  }
}

function scopedStore(providers: readonly IStoreConnector[], store: string, scope: { prefix: string; bucket?: string | null }): IStoreConnector {
  const { prefix, bucket } = scope;
  const provider = providers.find((one) => one.store === store && one.intent === 'read-write' && one.connector.transport === 's3');
  if (!provider || provider.connector.transport !== 's3' || provider.connector.prefix !== prefix
    || (bucket && provider.connector.bucket !== bucket)) throw new IdentityError('INVALID_CONFIG');
  return provider;
}

async function emptyStore(provider: IStoreConnector, send: typeof fetch): Promise<void> {
  const client = new GcStoreClient(provider, send);
  // Drain one page at a time. A cursor can be invalidated by deleting its last key.
  let previous: string | undefined;
  for (;;) {
    const page = await client.firstPage();
    if (!page.length) return;
    if (page[0].key === previous) throw new IdentityError('IDENTITY_UNAVAILABLE');
    previous = page[0].key;
    await putAll(page, async ({ key }) => {
      await client.delete(safeStoreKey(key));
    }, 4);
  }
}

/** Publishing credentials stay inside the API. Only a primary registry receipt can select a code prefix. */
export async function purgeRetiredCode(config: IRootCodeIoConfig, projectId: string): Promise<void> {
  if (!projectId) throw new IdentityError('INVALID_REQUEST');
  const project = await new SqlProjectRetirements(config.database).pending(projectId);
  if (!project) throw new IdentityError('FORBIDDEN');
  checkOwner(project, config);
  const stores = config.retiredCodeStores?.(project.subdomain);
  if (!stores) throw new IdentityError('INVALID_CONFIG');
  const prefix = projectPrefix(project.subdomain);
  const targets = ['private-code', 'public-code'].map((store) => scopedStore(stores, store, { prefix }));
  for (const target of targets) await emptyStore(target, config.storeFetch ?? fetch);
}

export const PURGE_CODE_PATH = '/v1/internal/purge-retired-code';

export async function purgeCodeViaApi(api: IHttpFetcher | null | undefined, secret: string | undefined, projectId: string): Promise<void> {
  if (!api) throw new IdentityError('INVALID_CONFIG');
  const response = await api.fetch(new Request('https://api.internal' + PURGE_CODE_PATH, {
    method: 'POST', headers: { [INTERNAL_SECRET_HEADER]: normalizeInternalSecret(secret) }, body: JSON.stringify({ projectId }),
  }));
  await response.body?.cancel();
  if (response.status !== 204) throw new IdentityError('IDENTITY_UNAVAILABLE');
}

async function projectStores(options: IProjectPurgeOptions, project: IProjectRecord): Promise<IStoreConnector[]> {
  const providers = options.providers(project);
  const binding = await new SqlMediaStorageBindings(options.database).byProject(project.id);
  if (binding && (binding.privatePrefix !== project.storage.prefix || (project.storage.bucket && binding.privateBucket !== project.storage.bucket))) {
    throw new IdentityError('INVALID_CONFIG');
  }
  const stores = [
    scopedStore(providers, 'content', { prefix: project.storage.prefix, bucket: binding?.privateBucket ?? project.storage.bucket }),
    scopedStore(providers, 'media', { prefix: binding?.publicPrefix ?? projectPrefix(project.id), bucket: binding?.publicBucket }),
  ];
  for (const { connector } of stores) {
    if (connector.transport !== 's3' || !connector.prefix?.endsWith('/') || !connector.prefix.split('/').includes(project.id)) {
      throw new IdentityError('INVALID_CONFIG');
    }
    safeStoreKey(connector.prefix, { allowTrailingSlash: true });
  }
  return stores;
}

async function purgeResources(options: IProjectPurgeOptions, project: IProjectRecord): Promise<void> {
  const ports = options.projectPurge;
  checkOwner(project, options);
  if (!ports) throw new IdentityError('INVALID_CONFIG');
  const stores = await projectStores(options, project);
  for (const provider of stores) {
    const conn = provider.connector;
    if (ports.deletePrefix && conn.transport === 's3') await ports.deletePrefix(conn.bucket, conn.prefix!);
    else await emptyStore(provider, ports.storeFetch ?? fetch);
  }
  await ports.purgeCode(project.id);
  await ports.destroyProjectDatabases(project.id);
  await new SqlProjectRetirements(options.database).completePurge(project.id);
}

/** The immutable project descriptor remains pinned while concurrent retries drain the same stores. */
export async function purgeRetiredProject(options: IProjectPurgeOptions, projectId: string): Promise<void> {
  if (!projectId) throw new IdentityError('INVALID_REQUEST');
  const project = await new SqlProjectRetirements(options.database).pending(projectId);
  if (project) await purgeResources(options, project);
}

export function schedulePurge(options: IProjectPurgeOptions, projectId: string): void {
  if (!options.projectPurge) return;
  const failed = (): void => logTelemetry('warn', 'project.purge.pending', { projectId });
  const work = purgeRetiredProject(options, projectId).catch(failed);
  try {
    options.projectPurge.waitUntil?.(work);
  } catch {
    // safe: retirement has already committed. GC can replay the entire purge.
    failed();
  }
}

export interface IPurgeReport {
  readonly planned: number;
  readonly completed: number;
  readonly failed: readonly string[];
  readonly projects: readonly string[];
}

export async function collectRetirements(options: IProjectPurgeOptions, apply: boolean, pending: readonly IProjectRecord[]): Promise<IPurgeReport> {
  const failed: string[] = [];
  if (apply) {
    await putAll(pending, async (project) => {
      try {
        await purgeResources(options, project);
      } catch {
        // safe: retain the receipt and continue processing independent projects.
        failed.push(project.subdomain);
        logTelemetry('warn', 'project.purge.pending', { projectId: project.id });
      }
    }, 2);
  }
  return { planned: pending.length, completed: apply ? pending.length - failed.length : 0, failed, projects: pending.map((p) => p.subdomain) };
}
