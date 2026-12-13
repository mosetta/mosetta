// Initial inventory and published-route scanning helpers for `DevContentCommands`.
import type { TContentSchemas, IContentMeta } from '@mosetta/content';
import { metaPath } from '@mosetta/content/paths';
import { metaRejection, publishedKeysFrom } from '@mosetta/content/policy';
import { DevDiskTransport } from './devContentTransport';
import type { IDevContentPersistence, IResource, IState } from './devContentTransport';
import type { IDevContentEnv } from './devContentProject';
import { devScopesOf, resourceScope } from './devContentScopes';
import { DevContentFailure } from './errors';

export interface IInitialInventoryOptions {
  readonly persistence: IDevContentPersistence;
  readonly root: string;
  readonly env: IDevContentEnv;
  readonly schemas: TContentSchemas;
  readonly check: () => void;
}

function assertInventoryMeta(meta: IContentMeta | null, scopes: ReadonlySet<string>): asserts meta is IContentMeta {
  if (!meta || !scopes.has(meta.scopeId) || !Number.isSafeInteger(meta.accessVersion) || meta.accessVersion < 1) {
    throw new DevContentFailure(503, 'LOCAL_INVENTORY_REQUIRED');
  }
}

async function readInventory(transport: DevDiskTransport, schemas: TContentSchemas, env: IDevContentEnv): Promise<IResource[]> {
  const archived = env.DEV_ARCHIVE?.resources;
  const scopes = new Set(devScopesOf(env).map(({ id }) => id));
  const live = new Map(archived?.filter(({ state }) => state === 'live').map((entry) => [`${entry.kind}/${entry.name}`, entry]));
  const resources: IResource[] = [];
  for (const kind of ['pages', 'prefabs'] as const) {
    for (const name of await transport.list(`${kind}/`)) {
      if (!schemas.entityName.safeParse(name).success) throw new DevContentFailure(503, 'LOCAL_INVENTORY_REQUIRED');
      const meta = await transport.read(metaPath(kind, name)) as IContentMeta | null;
      assertInventoryMeta(meta, scopes);
      const imported = live.get(`${kind}/${name}`);
      if (archived && (!imported || imported.scopeId !== meta.scopeId || imported.accessVersion !== meta.accessVersion)) {
        throw new DevContentFailure(503, 'LOCAL_INVENTORY_REQUIRED');
      }
      resources.push(imported ? { ...imported } : {
        resourceId: crypto.randomUUID(), incarnation: crypto.randomUUID(), accessVersion: meta.accessVersion,
        kind, name, state: 'live',
      });
      live.delete(`${kind}/${name}`);
    }
  }
  if (live.size) throw new DevContentFailure(503, 'LOCAL_INVENTORY_REQUIRED');
  for (const entry of archived ?? []) {
    if (entry.state === 'tombstone') resources.push({ ...entry });
  }
  return resources;
}

/** Inventories existing source pages/prefabs once when initializing a managed-local project. */
export async function runInitialInventory(options: IInitialInventoryOptions): Promise<void> {
  const { persistence, root, env, schemas, check } = options;
  check();
  const state = persistence.read();
  if (state) {
    if (state.v !== 1 || state.root !== root || !state.initialized || state.active) {
      throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
    }
    return;
  }
  const initial: IState = { v: 1, root, initialized: false, resources: [], operations: [], active: 'initial-inventory' };
  persistence.write(initial);
  const resources = await readInventory(new DevDiskTransport({ env, check }), schemas, env);
  check();
  persistence.write({ ...initial, resources, initialized: true, active: null });
}

/** Collects public published page route keys from live persisted resources. */
export async function collectPublicPublishedKeys(
  state: IState,
  env: IDevContentEnv,
  check: () => void,
): Promise<string[]> {
  const disk = new DevDiskTransport({ env, check });
  const entities = [];
  for (const resource of state.resources) {
    if (resource.state !== 'live' || resource.kind !== 'pages') continue;
    const meta = await disk.read(metaPath('pages', resource.name)) as IContentMeta | null;
    if (!meta || meta.scopeId !== resourceScope(resource) || meta.accessVersion !== resource.accessVersion || metaRejection(null, meta) || meta.live === null) {
      continue;
    }
    const doc = await disk.read(`pages/${resource.name}/versions/${meta.live}.json`) as { pattern?: unknown } | null;
    entities.push({ name: resource.name, meta, doc });
  }
  return publishedKeysFrom(entities);
}
