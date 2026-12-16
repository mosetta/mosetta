import { putAll } from '@mosetta/build/release-artifacts';
import type { IStoreConnector } from '@mosetta/stores';
import type { IGcProjectSqlState } from '@mosetta/tenancy';
import { GcStoreClient } from './gcStoreClient';
import type { IGcBindingInventory, IGcObjectInfo, TGcStorePlane } from './gcTypes';

export interface IGcStores {
  readonly publicCode: GcStoreClient | null;
  readonly privateCode: GcStoreClient | null;
  readonly content: GcStoreClient | null;
  readonly media: GcStoreClient | null;
}

export interface IGcListing {
  readonly state: IGcProjectSqlState;
  readonly stores: IGcStores;
  readonly publicCodeObjects: IGcObjectInfo[];
  readonly privateCodeObjects: IGcObjectInfo[];
  readonly contentObjects: IGcObjectInfo[];
  readonly mediaPrivateObjects: IGcObjectInfo[];
}

interface IGroup {
  readonly root: GcStoreClient;
  readonly owners: Map<string, IGcObjectInfo[]>;
  readonly suffix: string;
}

interface IListingOptions {
  readonly providers: (project: IGcProjectSqlState['project']) => readonly IStoreConnector[];
  readonly contentFetch: typeof fetch;
  readonly inventory?: IGcBindingInventory;
  readonly grouped: boolean;
}

function openStores(state: IGcProjectSqlState, options: IListingOptions): IGcStores {
  const connectors = options.providers(state.project);
  const find = (kind: TGcStorePlane): GcStoreClient | null => {
    const listable = (c: IStoreConnector): boolean => c.store === kind && c.connector.transport !== 'web';
    const conn = connectors.find((c) => listable(c) && c.intent === 'read-write') ?? connectors.find(listable);
    return conn ? new GcStoreClient(conn, options.contentFetch, options.inventory) : null;
  };
  return {
    publicCode: state.hasActiveIoOperation ? null : find('public-code'),
    privateCode: state.hasActiveIoOperation ? null : find('private-code'),
    content: find('content'),
    media: find('media'),
  };
}

function addGroup(
  groups: Map<string, IGroup>, options: IListingOptions,
  item: { client: GcStoreClient; objects: IGcObjectInfo[]; suffix: string },
): boolean {
  const { client, objects, suffix } = item;
  const provider = client.connector;
  const conn = provider.connector;
  if (!options.grouped || conn.transport !== 's3' || !conn.prefix || !/^projects\/[^/]+\/$/.test(conn.prefix)) return false;
  const key = JSON.stringify([provider.store, conn.endpoint, conn.bucket, conn.credentials]);
  let group = groups.get(key);
  if (!group) {
    const root = new GcStoreClient({ ...provider, connector: { ...conn, prefix: 'projects/' } }, options.contentFetch);
    group = { root, suffix, owners: new Map() };
    groups.set(key, group);
  }
  group.owners.set(conn.prefix.slice('projects/'.length), objects);
  return true;
}

async function listGroup(group: IGroup): Promise<void> {
  const objects = await group.root.list();
  for (const object of objects) {
    const slash = object.key.indexOf('/');
    if (slash < 0) continue;
    const owner = group.owners.get(object.key.slice(0, slash + 1));
    if (!owner) continue;
    const key = object.key.slice(slash + 1);
    if (key.startsWith(group.suffix)) owner.push({ ...object, key });
  }
}

/** Share only LIST under the standard project layout. GET/DELETE always use
 * the original project connector. SQL-backed code inventories stay scoped. */
export async function listGcProjects(states: readonly IGcProjectSqlState[], options: IListingOptions): Promise<IGcListing[]> {
  const groups = new Map<string, IGroup>();
  const jobs: (() => Promise<void>)[] = [];
  const schedule = (client: GcStoreClient | null, objects: IGcObjectInfo[], suffix = ''): void => {
    if (!client || addGroup(groups, options, { client, objects, suffix })) return;
    jobs.push(async () => {
      for (const item of await client.list(suffix)) objects.push(item);
    });
  };
  const listings = states.map((state): IGcListing => {
    const stores = openStores(state, options);
    const item: IGcListing = { state, stores, publicCodeObjects: [], privateCodeObjects: [], contentObjects: [], mediaPrivateObjects: [] };
    schedule(stores.publicCode, item.publicCodeObjects);
    schedule(stores.privateCode, item.privateCodeObjects);
    schedule(stores.content, item.contentObjects, 'blobs/');
    schedule(stores.media, item.mediaPrivateObjects, '__mosetta_media__/');
    return item;
  });
  for (const group of groups.values()) jobs.push(() => listGroup(group));
  await putAll(jobs, (run) => run(), 4);
  return listings;
}
