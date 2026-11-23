import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { ContentKind, ContentSchemas } from '@mosetta/content';
import { MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import { mediaReferences } from '@mosetta/content/media';
import type { IProjectTemplateSource } from '@mosetta/tenancy';
import type { IStoreConnector } from '@mosetta/stores';
import { contentStoreBinding } from '../content/contentStore';

export interface IProjectTemplateEntity {
  readonly locked: boolean;
  readonly kind: ContentKind;
  readonly name: string;
  readonly type?: 'page' | 'unit';
  readonly revision: number;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly metaDigest: string;
  readonly documentDigest: string;
  readonly document: unknown;
}

export interface IProjectTemplateSnapshot {
  readonly entities: readonly IProjectTemplateEntity[];
  readonly digest: string;
}

/** Only reference fields are rewritten. Settings, user text and opaque attributes remain byte-for-byte values. */
export function remapTemplateDocument(kind: ContentKind, document: unknown, from: string, to: string): unknown {
  const copy: unknown = structuredClone(document);
  const reference = (value: unknown): unknown => (
    typeof value === 'string' && value.startsWith(`_ns_${from}_t_prefab_n_`)
      ? `_ns_${to}_t_prefab_n_` + value.slice(`_ns_${from}_t_prefab_n_`.length)
      : value
  );
  const node = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (typeof record.reference === 'string') record.reference = reference(record.reference);
    if (Array.isArray(record.children)) record.children.forEach(node);
  };
  if (!copy || typeof copy !== 'object') throw new IdentityError('IDENTITY_UNAVAILABLE');
  const record = copy as Record<string, unknown>;
  if (kind === 'prefabs') node(record.root);
  else {
    node(record);
    if (typeof record.fallback === 'string') record.fallback = reference(record.fallback);
  }
  // Published versions are the only input. Working state is never adopted into the new project.
  for (const key of ['history', 'redo', 'seq', 'createdAt', 'baseRev', 'title']) delete record[key];
  return copy;
}

/** Reads the template project's single `manifest.json` and the exact immutable blobs for declared template entities. */
export async function readProjectTemplate(
  snapshot: IProjectTemplateSource,
  schemas: ContentSchemas,
  providers: (project: IProjectTemplateSource['source']['project']) => readonly IStoreConnector[],
  send: typeof fetch,
): Promise<IProjectTemplateSnapshot> {
  const binding = contentStoreBinding(snapshot.source, providers, send);
  const store = binding.open((_request, _init, operation) => operation());
  let total = 0;
  const read = async (key: string): Promise<string> => {
    const response = await store.get(key);
    if (!response.ok) {
      await response.body?.cancel();
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const text = await response.text();
    total += new TextEncoder().encode(text).length;
    if (total > 16 * 1024 * 1024) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return text;
  };

  const rawManifest = await read(MANIFEST_PATH);
  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(rawManifest) as unknown;
  } catch {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  const manifest = parseSiteManifest(manifestJson);
  if (!manifest) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const metaDigest = await ProjectCataloguePolicy.hash(rawManifest);

  // Prefabs must be validated/published before pages referring to them.
  const rows = [...snapshot.ownership].sort((a, b) => Number(a.kind === 'pages') - Number(b.kind === 'pages') || a.lookupKey.localeCompare(b.lookupKey));
  const entities = await Promise.all(rows.map(async (one): Promise<IProjectTemplateEntity> => {
    const [kind, name, extra] = one.lookupKey.split('/');
    if (extra !== undefined || (kind !== 'pages' && kind !== 'prefabs') || one.kind !== kind || !schemas.entityName.safeParse(name).success) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const expected = snapshot.manifest?.find((entry) => entry.kind === kind && entry.name === name);
    if (!expected) throw new IdentityError('IDENTITY_UNAVAILABLE');

    let revision: number;
    let blobKey: string;
    let type: 'page' | 'unit' | undefined;
    if (kind === 'pages') {
      const route = manifest.routes.find((entry) => entry.name === name);
      if (!route) throw new IdentityError('IDENTITY_UNAVAILABLE');
      revision = route.rev;
      blobKey = route.blob;
    } else {
      const prefab = manifest.prefabs[name];
      if (!prefab) throw new IdentityError('IDENTITY_UNAVAILABLE');
      revision = prefab.rev;
      blobKey = prefab.blob;
      type = prefab.type;
    }

    const raw = await read(blobKey);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw) as unknown;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const parsed = (kind === 'pages' ? schemas.pageDoc : schemas.prefabDoc).safeParse(parsedJson);
    if (!parsed.success) throw new IdentityError('IDENTITY_UNAVAILABLE');
    // Relative private assets belong to the source project. Adoption requires a separate ownership plan.
    if (mediaReferences(parsed.data).length) throw new IdentityError('FORBIDDEN');

    const documentDigest = await ProjectCataloguePolicy.hash(raw);
    return {
      locked: Boolean(expected.locked),
      kind,
      name,
      ...(type ? { type } : {}),
      revision,
      resourceId: one.resourceId,
      incarnation: one.incarnation,
      accessVersion: one.accessVersion,
      metaDigest,
      documentDigest,
      document: parsed.data,
    };
  }));
  return { entities, digest: await ProjectCataloguePolicy.hash(JSON.stringify(entities)) };
}
