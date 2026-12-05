import { IdentityError } from '@mosetta/identity';
import type { TContentKind } from '@mosetta/content';
import type { IContentEntityRecord, SqlContentManifest } from '@mosetta/tenancy';
import { available } from './resourceReadAuthority';
import type { FixedCredentialStoreReadAuthority } from './resourceReadAuthority';

async function workbenchListEntry(authority: FixedCredentialStoreReadAuthority, entity: IContentEntityRecord) {
  const held = entity.ownership;
  if (entity.deleted || held.projectId !== authority.projectId || held.kind !== entity.kind
    || held.state !== 'live' || held.scopeId === null) return null;
  try {
    const lease = await authority.read(held);
    lease.checkpoint();
  } catch (error) {
    if (!(error instanceof IdentityError && error.code === 'FORBIDDEN')) throw error;
    return null;
  }

  const { resourceId, incarnation, accessVersion } = held;
  const live = entity.versions.find((version) => version.rev === entity.liveRev);
  return {
    name: entity.name,
    target: { resourceId, incarnation, accessVersion },
    meta: entity.meta,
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

/** Project a private Workbench listing without fetching any draft or published document bodies. */
export async function readWorkbenchList(
  manifests: SqlContentManifest, authority: FixedCredentialStoreReadAuthority, kind: TContentKind,
): Promise<Response> {
  authority.checkpoint();
  const entities = await available(() => manifests.listEntities(authority.projectId, kind));
  const pages: NonNullable<Awaited<ReturnType<typeof workbenchListEntry>>>[] = [];
  for (let offset = 0; offset < entities.length; offset += 6) {
    const batch = await Promise.allSettled(entities.slice(offset, offset + 6).map((entity) => workbenchListEntry(authority, entity)));
    for (const entry of batch) {
      if (entry.status === 'rejected') throw entry.reason;
      if (entry.value !== null) pages.push(entry.value);
    }
  }
  authority.checkpoint();
  return Response.json({ pages }, { headers: { 'cache-control': 'private, no-store' } });
}
