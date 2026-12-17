import { mediaReference, parseMediaReference } from '@mosetta/content/media';
import type { IMediaResourceTarget } from '@mosetta/content/media';
import type { SqlMediaLibrary } from './sqlMediaLibrary';

const MAX_VISIT_NODES = 100_000;
const MAX_VISIT_DEPTH = 128;

const EMBEDDED_RESOURCE_RE = /\/__mosetta__\/media\/resource\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/gi;
const MEDIA_UUID_PATH_RE = /\bmedia\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/[^\s"'<>)\]]+/gi;
const MEDIA_FINAL_KEY_RE = /\b(media\/[a-z0-9/_.-]+\.(?:png|jpe?g|gif|webp|avif|mp4|webm))/gi;
const HTTP_URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const TRAILING_PUNCT_RE = /[),.;:!?'"]+$/;

export interface IMediaDocumentCandidates {
  readonly canonical: readonly IMediaResourceTarget[];
  readonly resourceIds: readonly string[];
  readonly publicUrls: readonly string[];
  readonly finalKeys: readonly string[];
}

function scanString(
  text: string,
  acc: {
    readonly canonical: Map<string, IMediaResourceTarget>;
    readonly resourceIds: Set<string>;
    readonly publicUrls: Set<string>;
    readonly finalKeys: Set<string>;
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
  for (const match of text.matchAll(HTTP_URL_RE)) {
    const cleaned = match[0].replace(TRAILING_PUNCT_RE, '');
    if (cleaned.length > 0) acc.publicUrls.add(cleaned);
  }
}

/**
 * Walks a content JSON document and extracts both canonical `/__mosetta__/media/resource/...`
 * references and embedded `publicUrl` / Markdown / HTML media URLs.
 */
export function scanDocumentMediaCandidates(document: unknown): IMediaDocumentCandidates {
  const acc = {
    canonical: new Map<string, IMediaResourceTarget>(),
    resourceIds: new Set<string>(),
    publicUrls: new Set<string>(),
    finalKeys: new Set<string>(),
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
  };
}

/**
 * Extracts all media references from a document (structured canonical refs + publicUrl / Markdown refs)
 * and resolves URL candidates against the project's live media ledger in O(1) SQL.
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
  if (scanned.resourceIds.length > 0 || scanned.publicUrls.length > 0 || scanned.finalKeys.length > 0) {
    const resolved = await sql.resolveMediaUrls(projectId, {
      resourceIds: scanned.resourceIds,
      publicUrls: scanned.publicUrls,
      finalKeys: scanned.finalKeys,
    });
    for (const target of resolved) {
      merged.set(mediaReference(target), target);
    }
  }
  return [...merged.values()];
}
