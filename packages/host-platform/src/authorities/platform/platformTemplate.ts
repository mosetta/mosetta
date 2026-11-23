import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { ContentKind, ContentSchemas } from '@mosetta/content';
import { mediaReferences } from '@mosetta/content/media';
import { metaPath, versionPath } from '@mosetta/content/paths';
import type { IProjectTemplateSource } from '@mosetta/tenancy';
import type { IStoreConnector } from '@mosetta/stores';
import { contentStoreBinding } from '../content/contentStore';

export interface IProjectTemplateEntity {
  readonly locked: boolean; readonly kind: ContentKind; readonly name: string; readonly type?: 'page' | 'unit'; readonly revision: number;
  readonly resourceId: string; readonly incarnation: string; readonly accessVersion: number;
  readonly metaDigest: string; readonly documentDigest: string; readonly document: unknown;
}
export interface IProjectTemplateSnapshot { readonly entities: readonly IProjectTemplateEntity[]; readonly digest: string }

/** Only reference fields are rewritten. Settings, user text and opaque attributes remain byte-for-byte values. */
export function remapTemplateDocument(kind: ContentKind, document: unknown, from: string, to: string): unknown {
  const copy: unknown = structuredClone(document);
  const reference = (value: unknown): unknown=>typeof value === 'string' && value.startsWith(`_ns_${from}_t_prefab_n_`) ? `_ns_${to}_t_prefab_n_` + value.slice(`_ns_${from}_t_prefab_n_`.length) : value;
  const node = (value: unknown): void=>{
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (typeof record.reference === 'string')record.reference = reference(record.reference);
    if (Array.isArray(record.children))record.children.forEach(node);
  };
  if (!copy || typeof copy !== 'object') throw new IdentityError('IDENTITY_UNAVAILABLE');
  const record = copy as Record<string, unknown>;
  if (kind === 'prefabs')node(record.root); else {
    node(record); if (typeof record.fallback === 'string')record.fallback = reference(record.fallback);
  }
  // Published versions are the only input. Working state is never adopted into the new project.
  for (const key of ['history', 'redo', 'seq', 'createdAt', 'baseRev', 'title']) delete record[key];
  return copy;
}

/** Known primary tuples select public metadata and its current immutable version; never enumerate storage. */
export async function readProjectTemplate(snapshot: IProjectTemplateSource, schemas: ContentSchemas,
  providers: (project: IProjectTemplateSource['source']['project']) => readonly IStoreConnector[], send: typeof fetch): Promise<IProjectTemplateSnapshot> {
  const binding = contentStoreBinding(snapshot.source, providers, send);
  const store = binding.open((_request, _init, operation)=>operation());
  let total = 0;
  const read = async (key: string): Promise<string>=>{
    const response = await store.get(key);
    if (!response.ok) {
      await response.body?.cancel(); throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const text = await response.text(); total += new TextEncoder().encode(text).length;
    if (total > 16 * 1024 * 1024) throw new IdentityError('IDENTITY_UNAVAILABLE'); return text;
  };
  // Prefabs must be published before pages referring to them.
  const rows = [...snapshot.ownership].sort((a, b)=>Number(a.kind === 'pages') - Number(b.kind === 'pages') || a.lookupKey.localeCompare(b.lookupKey));
  const entities = await Promise.all(rows.map(async (one): Promise<IProjectTemplateEntity> => {
    const [kind, name, extra] = one.lookupKey.split('/');
    if (extra !== undefined || kind !== 'pages' && kind !== 'prefabs' || one.kind !== kind || !schemas.entityName.safeParse(name).success) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const rawMeta = await read(metaPath(kind, name)); const meta = schemas.meta.safeParse(JSON.parse(rawMeta));
    if (!meta.success || meta.data.scopeId !== one.scopeId || meta.data.accessVersion !== one.accessVersion) throw new IdentityError('IDENTITY_UNAVAILABLE');
    // An owned but unpublished entity is deliberately excluded, including all of its drafts.
    const expected = snapshot.manifest?.find(entry=>entry.kind === kind && entry.name === name);
    if (!expected || Boolean(meta.data.locked) !== Boolean(expected.locked) || meta.data.live === null) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const revision = meta.data.live;
    if (meta.data.versions[String(revision)] !== 'published') throw new IdentityError('IDENTITY_UNAVAILABLE');
    const raw = await read(versionPath(kind, name, revision)); const parsed = (kind === 'pages' ? schemas.pageDoc : schemas.prefabDoc).safeParse(JSON.parse(raw));
    if (!parsed.success) throw new IdentityError('IDENTITY_UNAVAILABLE');
    // Relative private assets belong to the source project. Adoption requires a separate ownership plan.
    if (mediaReferences(parsed.data).length) throw new IdentityError('FORBIDDEN');
    // Read the live pointer again; a concurrent publication is never silently combined with old bytes.
    if (await read(metaPath(kind, name)) !== rawMeta) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const [metaDigest, documentDigest] = await Promise.all([ProjectCataloguePolicy.hash(rawMeta), ProjectCataloguePolicy.hash(raw)]);
    return { locked: Boolean(expected.locked), kind, name, ...(meta.data.type ? { type: meta.data.type } : {}), revision, resourceId: one.resourceId, incarnation: one.incarnation,
      accessVersion: one.accessVersion, metaDigest, documentDigest, document: parsed.data };
  }));
  return { entities, digest: await ProjectCataloguePolicy.hash(JSON.stringify(entities)) };
}
