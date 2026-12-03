import { formatPrefabRef, parsePrefabRef } from '@mosetta/core/naming';
import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { TContentKind, TContentSchemas } from '@mosetta/content';
import { MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import type { ISiteManifest } from '@mosetta/content/manifest';
import { mediaReferences } from '@mosetta/content/media';
import type { IProjectTemplateSource, IResourceOwnership } from '@mosetta/tenancy';
import type { IStoreConnector } from '@mosetta/stores';
import { contentStoreBinding } from '../content/contentStore';

export interface IProjectTemplateEntity {
  readonly locked: boolean;
  readonly kind: TContentKind;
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
export function remapTemplateDocument(
  ...args: [kind: TContentKind, document: unknown, from: string, to: string]
): unknown {
  const [kind, document, from, to] = args;
  const copy: unknown = structuredClone(document);
  const reference = (value: unknown): unknown => {
    const parsed = typeof value === 'string' ? parsePrefabRef(value) : null;
    return parsed && parsed.pkg === from ? formatPrefabRef(to, parsed.name) : value;
  };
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
  for (const key of ['history', 'redo', 'seq', 'createdAt', 'baseRev', 'title']) delete record[key];
  return copy;
}

function parseJsonOrUnavailable(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
}

interface IReadEntityOptions {
  readonly one: IResourceOwnership;
  readonly snapshot: IProjectTemplateSource;
  readonly manifest: ISiteManifest;
  readonly metaDigest: string;
  readonly schemas: TContentSchemas;
  readonly read: (key: string) => Promise<string>;
}

async function readTemplateEntity(options: IReadEntityOptions): Promise<IProjectTemplateEntity> {
  const { one, snapshot, manifest, metaDigest, schemas, read } = options;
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
  const parsed = (kind === 'pages' ? schemas.pageDoc : schemas.prefabDoc).safeParse(parseJsonOrUnavailable(raw));
  if (!parsed.success) throw new IdentityError('IDENTITY_UNAVAILABLE');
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
}

/** Reads the template project's single `manifest.json` and the exact immutable blobs for declared template entities. */
export async function readProjectTemplate(
  ...args: [
    snapshot: IProjectTemplateSource,
    schemas: TContentSchemas,
    providers: (project: IProjectTemplateSource['source']['project']) => readonly IStoreConnector[],
    send: typeof fetch,
  ]
): Promise<IProjectTemplateSnapshot> {
  const [snapshot, schemas, providers, send] = args;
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
  const manifest = parseSiteManifest(parseJsonOrUnavailable(rawManifest));
  if (!manifest) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const metaDigest = await ProjectCataloguePolicy.hash(rawManifest);

  const rows = [...snapshot.ownership].sort((a, b) => Number(a.kind === 'pages') - Number(b.kind === 'pages') || a.lookupKey.localeCompare(b.lookupKey));
  const entities = await Promise.all(rows.map((one) => readTemplateEntity({ one, snapshot, manifest, metaDigest, schemas, read })));
  return { entities, digest: await ProjectCataloguePolicy.hash(JSON.stringify(entities)) };
}
