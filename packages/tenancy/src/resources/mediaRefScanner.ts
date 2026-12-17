import { mediaReference, parseMediaReference } from '@mosetta/content/media';
import type { IMediaResourceTarget } from '@mosetta/content/media';
import type { SqlMediaLibrary } from './sqlMediaLibrary';

const MAX_VISIT_NODES = 100_000;
const MAX_VISIT_DEPTH = 128;

const EMBEDDED_RESOURCE_RE = /\/__mosetta__\/media\/resource\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/gi;
const MEDIA_UUID_PATH_RE = /\bmedia\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/[^\s"'<>)\]]+/gi;
const MEDIA_FINAL_KEY_RE = /\b(media\/[a-z0-9/_.-]+\.(?:png|jpe?g|gif|webp|avif|mp4|webm))/gi;
const PALETTE_ASSET_SHA256_RE = /(?:mosetta-palette-asset:|site-assets\/)([a-f0-9]{64})/gi;
const HTTP_URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const TRAILING_PUNCT_RE = /[),.;:!?'"]+$/;

export interface IMediaDocumentCandidates {
  readonly canonical: readonly IMediaResourceTarget[];
  readonly resourceIds: readonly string[];
  readonly publicUrls: readonly string[];
  readonly finalKeys: readonly string[];
  readonly sha256s: readonly string[];
}

function scanString(
  text: string,
  acc: {
    readonly canonical: Map<string, IMediaResourceTarget>;
    readonly resourceIds: Set<string>;
    readonly publicUrls: Set<string>;
    readonly finalKeys: Set<string>;
    readonly sha256s: Set<string>;
  },
): void {
  const exact = parseMediaReference(text);
  if (exact) {
    acc.canonical.set(mediaReference(exact), exact);
    return;
  }
  for (const match of text.matchAll(EMBEDDED_RESOURCE_RE)) {
    const target: IMediaResourceTarget = { resourceId: match[1].toLowerCase(), incarnation: match[2].toLowerCase() };
    acc.canonical.set(mediaReference(target), target);
  }
  for (const match of text.matchAll(MEDIA_UUID_PATH_RE)) {
    acc.resourceIds.add(match[1].toLowerCase());
  }
  for (const match of text.matchAll(MEDIA_FINAL_KEY_RE)) {
    acc.finalKeys.add(match[1]);
  }
  for (const match of text.matchAll(PALETTE_ASSET_SHA256_RE)) {
    acc.sha256s.add(match[1].toLowerCase());
  }
  for (const match of text.matchAll(HTTP_URL_RE)) {
    const cleaned = match[0].replace(TRAILING_PUNCT_RE, '');
    if (cleaned.length > 0) acc.publicUrls.add(cleaned);
  }
}

/**
 * Walks a content JSON document and extracts both canonical `/__mosetta__/media/resource/...`
 * references and embedded `publicUrl`, `mosetta-palette-asset:<sha256>`, `site-assets/<sha256>`,
 * Markdown, and HTML media references.
 */
export function scanDocumentMediaCandidates(document: unknown): IMediaDocumentCandidates {
  const acc = {
    canonical: new Map<string, IMediaResourceTarget>(),
    resourceIds: new Set<string>(),
    publicUrls: new Set<string>(),
    finalKeys: new Set<string>(),
    sha256s: new Set<string>(),
  };
  let visited = 0;
  function visit(value: unknown, depth: number): void {
    if (++visited > MAX_VISIT_NODES || depth > MAX_VISIT_DEPTH) return;
    if (typeof value === 'string') {
      if (value.length >= 10) scanString(value, acc);
    } else if (Array.isArray(value)) {
      for (const child of value) visit(child, depth + 1);
    } else if (value && typeof value === 'object') {
      for (const child of Object.values(value)) visit(child, depth + 1);
    }
  }
  visit(document, 0);
  return {
    canonical: [...acc.canonical.values()],
    resourceIds: [...acc.resourceIds],
    publicUrls: [...acc.publicUrls],
    finalKeys: [...acc.finalKeys],
    sha256s: [...acc.sha256s],
  };
}

/**
 * Extracts all media references from a document (structured canonical refs, publicUrl,
 * palette-asset sha256, and Markdown refs) and resolves candidates in O(1) SQL.
 */
export async function resolveDocumentMediaRefs(
  sql: SqlMediaLibrary,
  projectId: string,
  document: unknown,
): Promise<IMediaResourceTarget[]> {
  const scanned = scanDocumentMediaCandidates(document);
  const merged = new Map<string, IMediaResourceTarget>();
  for (const target of scanned.canonical) {
    merged.set(mediaReference(target), target);
  }
  if (
    scanned.resourceIds.length > 0 || scanned.publicUrls.length > 0
    || scanned.finalKeys.length > 0 || scanned.sha256s.length > 0
  ) {
    const resolved = await sql.resolveMediaUrls(projectId, {
      resourceIds: scanned.resourceIds,
      publicUrls: scanned.publicUrls,
      finalKeys: scanned.finalKeys,
      sha256s: scanned.sha256s,
    });
    for (const target of resolved) {
      merged.set(mediaReference(target), target);
    }
  }
  return [...merged.values()];
}

/**
 * Resolves media candidates for many documents using a single O(1) SQL lookup query.
 */
export async function resolveBatchDocumentMediaRefs(
  sql: SqlMediaLibrary,
  projectId: string,
  blobs: readonly { readonly blobKey: string; readonly document: unknown }[],
): Promise<readonly { readonly blobKey: string; readonly refs: readonly IMediaResourceTarget[] }[]> {
  const scannedList = blobs.map((entry) => ({
    blobKey: entry.blobKey,
    candidates: scanDocumentMediaCandidates(entry.document),
  }));
  const resourceIds = new Set<string>();
  const publicUrls = new Set<string>();
  const finalKeys = new Set<string>();
  const sha256s = new Set<string>();
  for (const { candidates } of scannedList) {
    for (const id of candidates.resourceIds) resourceIds.add(id);
    for (const url of candidates.publicUrls) publicUrls.add(url);
    for (const key of candidates.finalKeys) finalKeys.add(key);
    for (const sha of candidates.sha256s) sha256s.add(sha);
  }
  const lookup = (resourceIds.size || publicUrls.size || finalKeys.size || sha256s.size)
    ? await sql.resolveMediaLookup(projectId, {
      resourceIds: [...resourceIds],
      publicUrls: [...publicUrls],
      finalKeys: [...finalKeys],
      sha256s: [...sha256s],
    })
    : [];
  const byResource = new Map<string, IMediaResourceTarget[]>();
  const byUrl = new Map<string, IMediaResourceTarget[]>();
  const byKey = new Map<string, IMediaResourceTarget[]>();
  const bySha = new Map<string, IMediaResourceTarget[]>();
  const push = (map: Map<string, IMediaResourceTarget[]>, key: string | null, target: IMediaResourceTarget): void => {
    if (!key) return;
    const list = map.get(key) ?? [];
    list.push(target);
    map.set(key, list);
  };
  for (const row of lookup) {
    const target: IMediaResourceTarget = { resourceId: row.resourceId, incarnation: row.incarnation };
    push(byResource, row.resourceId, target);
    push(byUrl, row.publicUrl, target);
    push(byKey, row.finalKey, target);
    push(bySha, row.sha256.toLowerCase(), target);
  }
  return scannedList.map(({ blobKey, candidates }) => {
    const merged = new Map<string, IMediaResourceTarget>();
    const add = (list?: readonly IMediaResourceTarget[]) => {
      for (const target of list ?? []) merged.set(mediaReference(target), target);
    };
    add(candidates.canonical);
    for (const id of candidates.resourceIds) add(byResource.get(id));
    for (const url of candidates.publicUrls) add(byUrl.get(url));
    for (const key of candidates.finalKeys) add(byKey.get(key));
    for (const sha of candidates.sha256s) add(bySha.get(sha));
    return { blobKey, refs: [...merged.values()] };
  });
}
