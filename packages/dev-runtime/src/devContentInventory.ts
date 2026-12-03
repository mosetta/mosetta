// Initial inventory and published-route scanning helpers for `DevContentCommands`.
import type { TContentSchemas, IContentMeta } from '@mosetta/content';
import { metaPath } from '@mosetta/content/paths';
import { metaRejection, publishedKeysFrom } from '@mosetta/content/policy';
import { DevDiskTransport } from './devContentTransport';
import type { IDevContentPersistence, IDevStorage, IState } from './devContentTransport';
import { DevContentFailure } from './errors';

export interface IInitialInventoryOptions {
  readonly persistence: IDevContentPersistence;
  readonly root: string;
  readonly env: IDevStorage['env'];
  readonly schemas: TContentSchemas;
  readonly check: () => void;
}

/** Inventories existing source pages/prefabs once when initializing a managed-local project. */
export async function runInitialInventory(options: IInitialInventoryOptions): Promise<void> {
  const { persistence, root, env, schemas, check } = options;
  check();
  let state = persistence.read();
  if (state) {
    if (state.v !== 1 || state.root !== root || !state.initialized || state.active) {
      throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
    }
    return;
  }
  state = { v: 1, root, initialized: false, resources: [], operations: [], active: 'initial-inventory' };
  persistence.write(state);
  const transport = new DevDiskTransport({ env, check });
  for (const kind of ['pages', 'prefabs'] as const) {
    for (const name of await transport.list(`${kind}/`)) {
      if (!schemas.entityName.safeParse(name).success) {
        throw new DevContentFailure(503, 'LOCAL_INVENTORY_REQUIRED');
      }
      const meta = await transport.read(metaPath(kind, name)) as IContentMeta | null;
      if (!meta || meta.scopeId !== 'common' || !Number.isSafeInteger(meta.accessVersion) || meta.accessVersion < 1) {
        throw new DevContentFailure(503, 'LOCAL_INVENTORY_REQUIRED');
      }
      state.resources.push({
        resourceId: crypto.randomUUID(),
        incarnation: crypto.randomUUID(),
        accessVersion: meta.accessVersion,
        kind,
        name,
        state: 'live',
      });
    }
  }
  check();
  state.initialized = true;
  state.active = null;
  persistence.write(state);
}

/** Collects public published page route keys from live persisted resources. */
export async function collectPublicPublishedKeys(
  state: IState,
  env: IDevStorage['env'],
  check: () => void,
): Promise<string[]> {
  const disk = new DevDiskTransport({ env, check });
  const entities = [];
  for (const resource of state.resources) {
    if (resource.state !== 'live' || resource.kind !== 'pages') continue;
    const meta = await disk.read(metaPath('pages', resource.name)) as IContentMeta | null;
    if (!meta || meta.scopeId !== 'common' || meta.accessVersion !== resource.accessVersion || metaRejection(null, meta) || meta.live === null) {
      continue;
    }
    const doc = await disk.read(`pages/${resource.name}/versions/${meta.live}.json`) as { pattern?: unknown } | null;
    entities.push({ name: resource.name, meta, doc });
  }
  return publishedKeysFrom(entities);
}
