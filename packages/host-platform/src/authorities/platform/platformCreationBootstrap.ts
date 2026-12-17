import { IdentityError } from '@mosetta/identity';
import {
  MAX_PUBLISHED_BYTES,
  contentBlobOf,
  endpointIssues,
  endpointSpecOf,
  isEndpointDoc,
  pageReferences,
  prefabAsPage,
  publishedFormOf,
  referenceIssues,
  unitOf,
} from '@mosetta/content';
import type { IModuleDescriptor, IPageDoc, IPrefabDoc } from '@mosetta/content';
import { MANIFEST_PATH } from '@mosetta/content/manifest';
import { rootsEntryOf, variantTilesOf } from '@mosetta/content/roots';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import type { IStoreCapability, IStoreConnector } from '@mosetta/stores';
import { SqlContentManifest, SqlMediaLibrary } from '@mosetta/tenancy';
import type { IContentSeedEntity, IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { enrichDescriptorsWithSettings, loadMergedPublicDescriptors } from '../../palettes/storeCatalogReader';
import { remapTemplateDocument } from './platformTemplate';
import type { IProjectTemplateEntity, IProjectTemplateSnapshot } from './platformTemplate';
import { workbenchOrigin } from './platformWorkbenchSeed';
import { bufferedResponse, canonicalJson, createGuardedDatabase, normalizeCreateRequest } from './platformCreationSchema';
import type {
  IPortableProjectCreationRuntime,
  IRootProjectCreateInitializedRequest,
  IRootProjectCreateRequest,
  IRootProjectCreationContext,
  IRootProjectInitializationPlan,
  TProjectInitializationBuilder,
  TRootProjectCreationResult,
} from './platformCreationSchema';

export { bufferedResponse, canonicalJson, createGuardedDatabase, normalizeCreateRequest };
export type {
  IPortableProjectCreationRuntime,
  IRootProjectCreateInitializedRequest,
  IRootProjectCreateRequest,
  IRootProjectCreationContext,
  IRootProjectInitializationPlan,
  TProjectInitializationBuilder,
  TRootProjectCreationResult,
};

const BOOTSTRAP_PUT_CONCURRENCY = 8;
const FORBIDDEN_DOC_KEYS = ['scopeId', 'accessVersion', 'locked', 'live', 'versions'];

export async function putBlobWave(
  store: IStoreCapability,
  items: readonly { readonly key: string; readonly bytes: Uint8Array }[],
  concurrency = BOOTSTRAP_PUT_CONCURRENCY,
): Promise<void> {
  if (!items.length) return;
  let cursor = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && cursor < items.length) {
      const item = items[cursor++];
      try {
        const response = await store.put(item.key, item.bytes, {
          contentType: 'application/json; charset=utf-8',
          cacheControl: 'public, max-age=31536000, immutable',
          ifNoneMatch: '*',
        });
        await response.arrayBuffer();
        if (!response.ok && response.status !== 412) throw new IdentityError('IDENTITY_UNAVAILABLE');
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const outcomes = await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
}

export async function loadCatalogueDescriptors(
  providers: readonly IStoreConnector[],
  readFetch: typeof fetch,
  refs?: readonly string[],
): Promise<IModuleDescriptor[]> {
  const descriptors = await loadMergedPublicDescriptors<IModuleDescriptor>(providers, {
    refs,
    fetchImpl: readFetch,
    allowMissingSecondary: true,
  });
  if (!descriptors) throw new IdentityError('IDENTITY_UNAVAILABLE');
  return enrichDescriptorsWithSettings(providers, descriptors, { refs, fetchImpl: readFetch });
}

interface IValidateEntityOptions {
  readonly entity: Pick<IProjectTemplateEntity, 'kind' | 'name' | 'locked' | 'document' | 'type'>;
  readonly templateNamespace: string;
  readonly project: IProjectRecord;
  readonly database: ISqlDatabase;
  readonly runtime: Pick<IPortableProjectCreationRuntime, 'schemas' | 'assertPublishedMedia'>;
  readonly variantTiles: ReadonlyMap<string, string>;
  readonly knownDescriptors: ReadonlySet<string>;
  readonly compiledSchemas: ReturnType<typeof blockSchemas>;
  readonly templatePrefabs: ReadonlySet<string>;
  readonly seenPatterns: Set<string>;
}

function collectTemplateEntityIssues(options: IValidateEntityOptions, published: unknown): { readonly issues: string[]; readonly pattern: string | null } {
  const { entity, project, knownDescriptors, compiledSchemas, templatePrefabs, seenPatterns } = options;
  const edited: IPageDoc = entity.kind === 'prefabs' ? prefabAsPage(published as IPrefabDoc) : published as IPageDoc;
  const issues: string[] = [];
  if (entity.kind === 'pages' && isEndpointDoc(published)) {
    issues.push(...endpointIssues(edited));
  } else {
    const refs = pageReferences(edited);
    issues.push(...referenceIssues(refs, knownDescriptors, entity.kind, entity.name));
    issues.push(...treeSettingsIssues(edited, compiledSchemas).map(settingsIssueLine));
    if (entity.kind === 'pages') {
      issues.push(...refs.map(unitOf).filter((unit) => unit !== null && unit.namespace === project.namespace && !templatePrefabs.has(unit.name))
        .map((unit) => `the prefab ${unit!.name} is not published`));
    }
  }
  if ((published as IPageDoc).previewOverride) issues.push('previewOverride is not allowed in published content');
  const rawPattern = entity.kind === 'pages' ? (published as { pattern?: unknown }).pattern : undefined;
  const pattern = entity.kind === 'pages' && typeof rawPattern === 'string' ? rawPattern : null;
  if (pattern !== null) {
    if (seenPatterns.has(pattern)) issues.push(`pattern ${pattern} is already live`);
    seenPatterns.add(pattern);
  }
  return { issues, pattern };
}

async function assertTemplateMedia(
  runtime: Pick<IPortableProjectCreationRuntime, 'assertPublishedMedia'>,
  database: ISqlDatabase,
  options: { readonly projectId: string; readonly published: unknown },
): Promise<void> {
  try {
    await runtime.assertPublishedMedia(database, options.projectId, options.published);
  } catch (error) {
    if (error instanceof IdentityError && ['FORBIDDEN', 'INVALID_REQUEST'].includes(error.code)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    throw error;
  }
}

async function validateTemplateEntity(options: IValidateEntityOptions): Promise<{ readonly seed: IContentSeedEntity; readonly blob: { readonly key: string; readonly bytes: Uint8Array } }> {
  const { entity, templateNamespace, project, database, runtime } = options;
  const phase = `validate:${entity.kind}/${entity.name}`;
  const remapped = remapTemplateDocument(entity.kind, entity.document, templateNamespace, project.namespace);
  if (!remapped || typeof remapped !== 'object' || FORBIDDEN_DOC_KEYS.some((key) => Object.hasOwn(remapped, key))) {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  const valid = (entity.kind === 'pages' ? runtime.schemas.pageDoc : runtime.schemas.prefabDoc).safeParse(remapped);
  if (!valid.success) {
    console.error('RootProjectCreation entity schema invalid', phase);
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  const published = publishedFormOf(JSON.parse(JSON.stringify(valid.data)) as object);
  const blob = contentBlobOf(published);
  if (blob.bytes.byteLength > MAX_PUBLISHED_BYTES) {
    console.error('RootProjectCreation entity exceeds MAX_PUBLISHED_BYTES', phase);
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  await assertTemplateMedia(runtime, database, { projectId: project.id, published });

  const { issues, pattern } = collectTemplateEntityIssues(options, published);
  if (issues.length) {
    console.error('RootProjectCreation entity validation failed', phase, JSON.stringify(issues));
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  return {
    blob: { key: blob.key, bytes: blob.bytes },
    seed: {
      resourceId: crypto.randomUUID(), incarnation: crypto.randomUUID(), scopeId: 'common',
      kind: entity.kind, name: entity.name, liveRev: 1, nextRev: 2, locked: Boolean(entity.locked),
      paletteOrigin: workbenchOrigin(entity, published),
      type: entity.type ?? (entity.kind === 'prefabs' ? 'unit' : null),
      endpoint: entity.kind === 'pages' ? endpointSpecOf(published)?.kind ?? null : null,
      versions: [{
        rev: 1, status: 'published', blobKey: blob.key, blobSha256: blob.sha256,
        pattern,
        rootsEntry: rootsEntryOf(entity.kind, published, { variantTiles: options.variantTiles }),
      }],
    },
  };
}

export async function buildTemplateSeedBundle(options: {
  readonly snapshot: IProjectTemplateSnapshot;
  readonly descriptors: readonly IModuleDescriptor[];
  readonly templateNamespace: string;
  readonly project: IProjectRecord;
  readonly database: ISqlDatabase;
  readonly runtime: Pick<IPortableProjectCreationRuntime, 'schemas' | 'assertPublishedMedia'>;
  readonly onPhase: (phase: string) => void;
}): Promise<{ readonly seedEntities: IContentSeedEntity[]; readonly blobs: Map<string, Uint8Array> }> {
  const variantTiles = variantTilesOf(options.descriptors);
  const knownDescriptors = new Set(options.descriptors.map((descriptor) => descriptor.id));
  const compiledSchemas = blockSchemas(options.descriptors);
  const templatePrefabs = new Set(options.snapshot.entities.filter((entity) => entity.kind === 'prefabs').map((entity) => entity.name));
  const seenPatterns = new Set<string>();
  const seedEntities: IContentSeedEntity[] = [];
  const blobs = new Map<string, Uint8Array>();
  const entries = options.snapshot.entities;
  for (const entity of entries) {
    options.onPhase(`validate:${entity.kind}/${entity.name}`);
    const built = await validateTemplateEntity({
      entity, templateNamespace: options.templateNamespace, project: options.project, database: options.database,
      runtime: options.runtime, variantTiles, knownDescriptors, compiledSchemas, templatePrefabs, seenPatterns,
    });
    blobs.set(built.blob.key, built.blob.bytes);
    seedEntities.push(built.seed);
  }
  // readProjectTemplate rejects any project-local media in a shared template.
  await new SqlMediaLibrary(options.database).index(options.project.id, [...blobs.keys()].map((blobKey) => ({ blobKey, refs: [] })));
  return { seedEntities, blobs };
}

export async function bootstrapProjectManifest(
  database: ISqlDatabase,
  store: IStoreCapability,
  options: { readonly project: IProjectRecord; readonly seedEntities: readonly IContentSeedEntity[] },
): Promise<void> {
  const manifests = new SqlContentManifest(database);
  const manifest = await manifests.seedInitial({
    projectId: options.project.id,
    generation: crypto.randomUUID(),
    revision: 1,
    config: { namespace: options.project.namespace },
    entities: options.seedEntities,
  });
  const putRes = await store.put(MANIFEST_PATH, JSON.stringify(manifest), {
    contentType: 'application/json; charset=utf-8',
    cacheControl: 'no-cache',
    ifNoneMatch: '*',
  });
  const ok = putRes.ok;
  const etag = putRes.headers.get('etag');
  await putRes.arrayBuffer();
  if (!ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
  await manifests.markManifestSynced(options.project.id, manifest.revision, etag);
}
