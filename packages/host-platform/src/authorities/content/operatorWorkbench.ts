import type { IPageDoc } from '@mosetta/content';
import { IdentityError } from '@mosetta/identity';
import { StoreCapabilityCore } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { SqlContentManifest, SqlRegistry } from '@mosetta/tenancy';
import type { IContentEntityRecord, IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { isTrustedSystemPaletteSource } from '../../palettes/systemPaletteOwners';
import { WORKBENCH_ADDED_SLOTS, workbenchOrigin } from '../platform/platformWorkbenchSeed';
import { systemPageBundle, systemPageCommand } from './systemPageBundle';
import type { ISystemPageCommand, ISystemPageEntry } from './systemPageBundle';
import { calculateChanges, commitPageBundleChanges, publishSystemPages } from './systemPageRelease';
import { SystemPageError } from './systemPageArtifacts';

// One project per operator invocation. The actual write checks the head revision, resource
// incarnation and previous palette origin in the same transaction as the new live versions.
const NEXT_PROJECT = `SELECT p.id FROM projects p
  WHERE p.id > ? AND p.mode = 'shared' AND p.ready = 1 AND p.status = 'active'
    AND NOT EXISTS (SELECT 1 FROM json_each(p.disabled_distributions) WHERE value = '@mosetta/editor')
    AND EXISTS (
      SELECT 1 FROM project_content_entities e
        JOIN project_content_heads h ON h.project_id = e.project_id
        WHERE e.project_id = p.id AND e.deleted = 0 AND e.locked = 1 AND e.kind = 'pages' AND e.live_rev IS NOT NULL
          AND json_extract(e.palette_origin_json, '$.palette') = '@mosetta/editor'
          AND json_extract(e.palette_origin_json, '$.entry') = e.name
          AND json_extract(e.palette_origin_json, '$.routeOverride') IS NULL
          AND (json_extract(e.palette_origin_json, '$.version') <> ? OR h.synced_revision < h.revision)
    )
  ORDER BY p.id LIMIT 1`;

function eligible(entry: ISystemPageEntry, entities: readonly IContentEntityRecord[], version: string): boolean {
  const origin = workbenchOrigin(entry, entry.document);
  if (!origin || origin.version !== version) throw new SystemPageError('INVALID_BUNDLE', 'Expected the released Workbench pages');
  const held = entities.find((entity) => entity.kind === 'pages' && entity.name === entry.name);
  if (!held && WORKBENCH_ADDED_SLOTS.has(entry.name)) {
    const pattern = (entry.document as IPageDoc).pattern;
    // Add the new slot only to a managed shell and never displace a local route.
    return entities.some((entity) => entity.name === 'workbench' && entity.locked
      && entity.paletteOrigin?.palette === origin.palette && !entity.paletteOrigin.routeOverride)
      && !entities.some((entity) => entity.versions.some((v) => v.rev === entity.liveRev && v.pattern === pattern));
  }
  if (!held?.locked || held.paletteOrigin?.palette !== origin.palette || held.paletteOrigin.entry !== entry.name
    || held.paletteOrigin.routeOverride) return false;
  const live = held.versions.find((release) => release.rev === held.liveRev);
  return live?.pattern === (entry.document as IPageDoc).pattern;
}

async function publishNextWorkbench(input: {
  readonly command: ISystemPageCommand;
  readonly database: ISqlDatabase;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly fetch: typeof fetch;
}): Promise<{ next: string | null; updated: number }> {
  const { database, command } = input;
  const candidate = await database.prepare(NEXT_PROJECT).bind(command.cursor ?? '', command.version).first<{ id: string }>();
  if (!candidate) return { next: null, updated: 0 };
  const project = await new SqlRegistry(database).byId(candidate.id);
  if (!project?.ready || project.status !== 'active' || project.disabledDistributions?.includes('@mosetta/editor')) {
    return { next: candidate.id, updated: 0 };
  }
  const manifests = new SqlContentManifest(database);
  const head = await manifests.readHead(project.id);
  if (!head) throw new IdentityError('IDENTITY_UNAVAILABLE');
  // Keep only primary host connectors and the canonical trusted editor + ui-kit sources; no third-party code.
  const providers = input.providers(project).filter((entry) => (
    !entry.source
    || isTrustedSystemPaletteSource(entry.source, '@mosetta/editor')
    || isTrustedSystemPaletteSource(entry.source, '@mosetta/ui-kit-react')
  ));
  const provider = providers.find((one) => one.store === 'content' && one.intent === 'read-write');
  if (!provider) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const store = new StoreCapabilityCore({ provider, mode: 'read-write' }, input.fetch);
  const [bundle, entities] = await Promise.all([
    systemPageBundle({ command, providers, namespace: project.namespace, disabled: new Set(project.disabledDistributions),
      existingPrefabs: new Set(), fetch: input.fetch }),
    manifests.listEntities(project.id, 'pages'),
  ]);
  const incoming = bundle.entries.map((entry) => ({ ...entry, locked: true }))
    .filter((entry) => eligible(entry, entities, command.version));
  const changes = calculateChanges(incoming, entities);
  if (changes.length) await commitPageBundleChanges({ database, manifests, store, project, revision: head.revision, changes });
  return { next: candidate.id, updated: changes.filter((change) => change.operation !== 'unchanged').length };
}

const PRIVATE_HEADERS = { 'cache-control': 'private, no-store' } as const;

export async function runSystemPageRequest(input: {
  readonly request: Request;
  readonly database: ISqlDatabase;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly fetch: typeof fetch;
}): Promise<Response> {
  try {
    const command = systemPageCommand(await input.request.json().catch(() => null));
    const publish = command.site === 'editor' ? publishNextWorkbench : publishSystemPages;
    return Response.json({ ok: true, ...await publish({ ...input, command }) }, { headers: PRIVATE_HEADERS });
  } catch (error) {
    if (error instanceof SystemPageError || error instanceof IdentityError) {
      return Response.json({ ok: false, error: { code: error.code, message: error.message } }, { status: error.status, headers: PRIVATE_HEADERS });
    }
    throw error;
  }
}
