import {
  compareVersions,
  CONTENT_COMMAND_PATH,
  ContentRepository,
  ManagedContentSnapshot,
} from '@mosetta/content';
import type { IContentMeta, IContentMutationTarget, IContentTransport, IModuleDescriptor, TContentKind } from '@mosetta/content';
import { Errors } from '@mosetta/core';
import { parseTileId, tileArtifactPath } from '@mosetta/runtime/naming';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import type { TMigrationRunResult } from '@mosetta/settings/check';
import { planProjectUpgrade } from '../../src/upgrades/upgrades';
import type {
  ITargetBlockCatalogInfo,
  IUpgradePlan,
  IUpgradeSourceEntity,
  TNodeMigrationExecutor,
} from '../../src/upgrades/upgrades';
import type { CatalogService } from './contentCatalog';
import { editedFormOf } from './contentBase';

const SETTINGS_MIGRATE_PATH = '/__mosetta__/content/migrate';

export interface ILoadedTargetBlock extends ITargetBlockCatalogInfo {
  readonly migrationsCode?: string;
}

export interface IEntityMetaAndTarget {
  readonly meta: IContentMeta;
  readonly target: IContentMutationTarget;
}

interface IFullDescriptorPayload {
  readonly settings?: Record<string, unknown>;
  readonly defaultSettings?: Record<string, unknown>;
  readonly migrations?: { readonly file?: string; readonly versions?: readonly string[] };
}

function tileDirOf(id: string): string | null {
  const parsed = parseTileId(id);
  return parsed ? `${parsed.pkg}@${parsed.version}/${parsed.tile}` : null;
}

function baseUrlOf(desc: IModuleDescriptor): string | null {
  const raw = (desc as unknown as { base?: unknown }).base;
  if (typeof raw !== 'string' || !raw) return null;
  return raw.endsWith('/') ? raw : `${raw}/`;
}

async function fetchOptionalJson<T>(url: string): Promise<T | null> {
  const res = await fetch(url).catch(() => null);
  if (!res) return null;
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  return (await res.json().catch(() => null)) as T | null;
}

async function fetchOptionalText(url: string): Promise<string | undefined> {
  const res = await fetch(url).catch(() => null);
  if (!res) return undefined;
  if (!res.ok) {
    await res.body?.cancel();
    return undefined;
  }
  return res.text();
}

async function loadMigrationsCode(
  base: string | null,
  descId: string,
  migMeta: IFullDescriptorPayload['migrations'],
): Promise<string | undefined> {
  if (!base || !migMeta?.file || !migMeta.versions?.length) return undefined;
  const dir = tileDirOf(descId);
  return dir ? fetchOptionalText(`${base}${dir}/${migMeta.file}`) : undefined;
}

async function fetchDescriptorTarget(desc: IModuleDescriptor, toVersion: string): Promise<ILoadedTargetBlock> {
  const base = baseUrlOf(desc);
  const jsonRel = tileArtifactPath(desc.id, 'json');
  const full = base && jsonRel ? await fetchOptionalJson<IFullDescriptorPayload>(`${base}${jsonRel}`) : null;
  const migrationsCode = await loadMigrationsCode(base, desc.id, full?.migrations);
  return {
    block: desc.reference.name,
    version: toVersion,
    schema: full?.settings ?? desc.settings ?? null,
    defaultSettings: full?.defaultSettings ?? null,
    hasMigrations: Boolean(migrationsCode),
    migrationVersions: full?.migrations?.versions ?? [],
    ...(migrationsCode ? { migrationsCode } : {}),
  };
}

/** Resolves target version (requested or latest published) and loads block schemas, defaults, and migration bundles. */
export async function loadUpgradeTargetCatalog(
  catalog: CatalogService,
  palette: string,
  requestedVersion?: string,
): Promise<{ readonly toVersion: string; readonly blocks: Map<string, ILoadedTargetBlock> } | null> {
  const dists = (await catalog.distributions()).filter((d) => d.namespace === palette);
  const versions = [...new Set(dists.map((d) => d.version))].sort(compareVersions);
  const toVersion = requestedVersion ?? versions[versions.length - 1];
  if (!toVersion) return null;

  const descriptors = await catalog.descriptors([`${palette}@${toVersion}/__palette__/distribution`]);
  const components = descriptors.filter(
    (d) => d.reference.namespace === palette && d.reference.version === toVersion && d.reference.type === 'component',
  );
  if (!components.length) return null;

  const loaded = await Promise.all(components.map((desc) => fetchDescriptorTarget(desc, toVersion)));
  const blocks = new Map<string, ILoadedTargetBlock>(loaded.map((item) => [item.block, item]));
  return { toVersion, blocks };
}

/** Creates an isolate-backed migration executor that calls the host `/__mosetta__/content/migrate` door. */
export function createHostMigrationExecutor(
  site: ISiteOfCall,
  blocks: ReadonlyMap<string, ILoadedTargetBlock>,
): TNodeMigrationExecutor {
  return async (input): Promise<TMigrationRunResult> => {
    const target = blocks.get(input.block);
    if (!target?.migrationsCode) {
      return { ok: true, settings: input.settings, appliedSteps: [] };
    }
    try {
      const res = await site.fetch(SETTINGS_MIGRATE_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          migrationsCode: target.migrationsCode,
          items: [{ id: '0', fromVersion: input.fromVersion, toVersion: input.toVersion, settings: input.settings }],
        }),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return { ok: false, failedStep: 'host', message: `Migration runner returned status ${res.status}`, appliedSteps: [] };
      }
      const payload = (await res.json()) as { readonly results?: readonly (TMigrationRunResult & { readonly id: string })[] };
      const first = payload.results?.[0];
      return first ?? { ok: false, failedStep: 'host', message: 'Empty migration runner response', appliedSteps: [] };
    } catch (caught) {
      // fallback: isolate runner unavailability surfaces as a blocked node migration error
      return { ok: false, failedStep: 'host', message: Errors.toError(caught).message, appliedSteps: [] };
    }
  };
}

/** Loads readable pages and prefabs into source entities for the pure upgrade planner. */
export async function loadReadableUpgradeEntities(options: {
  readonly transport: IContentTransport;
  readonly kinds: readonly TContentKind[];
  readonly canRead: (meta: IContentMeta) => boolean;
}): Promise<{
  readonly entities: IUpgradeSourceEntity[];
  readonly infoByKey: Map<string, IEntityMetaAndTarget>;
}> {
  const snapshot = new ManagedContentSnapshot(options.transport);
  const repo = new ContentRepository(snapshot);
  const entities: IUpgradeSourceEntity[] = [];
  const infoByKey = new Map<string, IEntityMetaAndTarget>();

  for (const kind of options.kinds) {
    const list = await repo.list(kind);
    const readable = list.filter((item) => options.canRead(item.meta) && item.meta.live !== null);
    await Promise.all(readable.map(async (item) => {
      const loaded = await repo.load(kind, item.name).catch(() => null);
      if (!loaded) return;
      const page = editedFormOf(kind, loaded.doc);
      const target = snapshot.target(kind, item.name);
      if (target) infoByKey.set(`${kind}/${item.name}`, { meta: item.meta, target });
      entities.push({
        kind,
        name: item.name,
        title: page.title || item.name,
        liveRev: item.meta.live,
        locked: item.meta.locked === true,
        hasDrafts: item.drafts.length > 0,
        root: page,
      });
    }));
  }
  entities.sort((a, b) => `${a.kind}/${a.name}`.localeCompare(`${b.kind}/${b.name}`));
  return { entities, infoByKey };
}

/** Calls the project-scoped upgrade batch store on `CONTENT_COMMAND_PATH`. */
export async function callUpgradeBatchCommand<T>(
  site: ISiteOfCall,
  action: 'upgradeBatchRecord' | 'upgradeBatchList' | 'upgradeBatchGet' | 'upgradeBatchMarkRolledBack',
  input: Record<string, unknown>,
): Promise<T> {
  const res = await site.fetch(CONTENT_COMMAND_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, input }),
  });
  return (await res.json().catch(() => ({ ok: false }))) as T;
}

export async function managedUpgradeCommand(
  site: ISiteOfCall,
  action: 'managedReleasePlan' | 'managedReleaseApply',
  selection: { readonly palette: string; readonly version: string },
): Promise<{ readonly ok: boolean; readonly managed?: number; readonly code?: string; readonly message?: string }> {
  const response = await site.fetch(CONTENT_COMMAND_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, input: selection }),
  });
  const result = await response.json().catch(() => null) as {
    readonly ok?: boolean; readonly managed?: number; readonly code?: string; readonly message?: string;
    readonly error?: { readonly code?: string };
  } | null;
  if (!response.ok || !result) return { ok: false, code: result?.error?.code };
  return { ...result, ok: result.ok === true };
}

/** Computes a live project-wide upgrade plan for a palette version. */
export async function buildUpgradePlan(options: {
  readonly catalog: CatalogService;
  readonly transport: IContentTransport;
  readonly site: ISiteOfCall;
  readonly palette: string;
  readonly toVersion?: string;
  readonly kinds: readonly TContentKind[];
  readonly canRead: (meta: IContentMeta) => boolean;
}): Promise<{
  readonly plan: IUpgradePlan;
  readonly infoByKey: Map<string, IEntityMetaAndTarget>;
} | null> {
  const loadedTarget = await loadUpgradeTargetCatalog(options.catalog, options.palette, options.toVersion);
  if (!loadedTarget) return null;
  const [{ entities, infoByKey }, managed] = await Promise.all([
    loadReadableUpgradeEntities({ transport: options.transport, kinds: options.kinds, canRead: options.canRead }),
    managedUpgradeCommand(options.site, 'managedReleasePlan', {
      palette: options.palette, version: loadedTarget.toVersion,
    }).catch(() => null),
  ]);
  const runMigration = createHostMigrationExecutor(options.site, loadedTarget.blocks);
  const plan = await planProjectUpgrade({
    palette: options.palette,
    toVersion: loadedTarget.toVersion,
    entities,
    targetCatalog: loadedTarget.blocks,
    runMigration,
  });
  return { plan: { ...plan, ...(managed?.ok && managed.managed ? { managed: managed.managed } : {}) }, infoByKey };
}
