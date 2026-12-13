import type { TContentKind } from '@mosetta/content';
import type { IContentEntityRecord, SqlContentManifest } from '@mosetta/tenancy';
import { available } from './resourceReadAuthority';
import type { FixedCredentialStoreReadAuthority } from './resourceReadAuthority';

function workbenchListEntry(entity: IContentEntityRecord) {
  const { resourceId, incarnation, accessVersion } = entity.ownership;
  const live = entity.versions.find((version) => version.rev === entity.liveRev);
  return {
    name: entity.name,
    target: { resourceId, incarnation, accessVersion },
    meta: entity.meta,
    ...(entity.paletteOrigin ? { managed: { palette: entity.paletteOrigin.palette, version: entity.paletteOrigin.version } } : {}),
    drafts: [...entity.drafts].sort((a, b) => a.draftId < b.draftId ? -1 : a.draftId > b.draftId ? 1 : 0)
      .map((draft) => ({
        id: draft.draftId,
        seq: draft.seq,
        createdAt: draft.createdAt ?? '',
        ...(draft.baseRev === null ? {} : { baseRev: draft.baseRev }),
        ...(draft.title === null ? {} : { title: draft.title }),
        pattern: entity.kind === 'pages' ? draft.pattern : null,
      })),
    livePattern: entity.kind === 'pages' && live?.pattern ? live.pattern : null,
  };
}

function isLiveWorkbenchCandidate(entity: IContentEntityRecord, projectId: string): boolean {
  const held = entity.ownership;
  return !entity.deleted && held.projectId === projectId && held.kind === entity.kind
    && held.state === 'live' && held.scopeId !== null;
}

/** Project a private Workbench listing without fetching any draft or published document bodies. */
export async function readWorkbenchList(
  manifests: SqlContentManifest, authority: FixedCredentialStoreReadAuthority, kind: TContentKind,
): Promise<Response> {
  authority.checkpoint();
  const entities = await available(() => manifests.listEntities(authority.projectId, kind));
  const candidates = entities.filter((entity) => isLiveWorkbenchCandidate(entity, authority.projectId));
  const allowed = await authority.confirmReadableBatch(candidates.map((entity) => entity.ownership));
  const pages = candidates
    .filter((entity) => allowed.has(entity.ownership.resourceId))
    .map(workbenchListEntry);
  authority.checkpoint();
  return Response.json({ pages }, { headers: { 'cache-control': 'private, no-store' } });
}

/** Project both pages and prefabs in one SQL read and one batch authorization confirmation. */
export async function readWorkbenchAll(
  manifests: SqlContentManifest, authority: FixedCredentialStoreReadAuthority,
): Promise<Response> {
  authority.checkpoint();
  const entities = await available(() => manifests.listAllEntities(authority.projectId));
  const candidates = entities.filter((entity) => isLiveWorkbenchCandidate(entity, authority.projectId));
  const allowed = await authority.confirmReadableBatch(candidates.map((entity) => entity.ownership));
  const pages: ReturnType<typeof workbenchListEntry>[] = [];
  const prefabs: ReturnType<typeof workbenchListEntry>[] = [];
  for (const entity of candidates) {
    if (!allowed.has(entity.ownership.resourceId)) continue;
    const entry = workbenchListEntry(entity);
    if (entity.kind === 'prefabs') prefabs.push(entry);
    else pages.push(entry);
  }
  authority.checkpoint();
  return Response.json({ pages, prefabs }, { headers: { 'cache-control': 'private, no-store' } });
}
