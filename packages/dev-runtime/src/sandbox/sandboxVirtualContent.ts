// Virtual published-page projection for the offline sandbox live SSR stage (no disk writes).
import { contentBlobDigest, MANIFEST_PATH, sortManifestRoutes } from '@mosetta/content/manifest';
import type { ISiteManifest, ISiteManifestRoute } from '@mosetta/content/manifest';
import { PUBLISHED_PREFIX, publishedKey, versionPath } from '@mosetta/content/paths';
import { ROOTS_PATH, rootsEntryOf, withRootsEntry } from '@mosetta/content/roots';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import { contentObject } from '@mosetta/server/devContent';
import type { IContentEnv } from '@mosetta/server/devContent';
import { CORS } from '../devServerTypes';
import type { IDevRuntimeState } from '../devServerTypes';
import { SANDBOX_PAGE_NAME, SANDBOX_STAGE_PATH } from './sandboxStage';
import type { ISandboxStageRecord } from './sandboxStage';

function activeStageOf(state: IDevRuntimeState | undefined): ISandboxStageRecord | null {
  return state?.sandboxStages?.active ?? null;
}

/** Appends the active sandbox stage route key to a `pages/published/` listing. */
export function withSandboxPublishedKeys(
  state: IDevRuntimeState | undefined,
  keys: readonly string[],
): string[] {
  const active = activeStageOf(state);
  if (!active) return [...keys];
  const entry = publishedKey({ pattern: SANDBOX_STAGE_PATH, name: SANDBOX_PAGE_NAME, rev: active.rev });
  const withoutOld = keys.filter((k) => !k.includes(`~${SANDBOX_PAGE_NAME}~`));
  return [...withoutOld, entry].sort();
}

/** Appends the active sandbox stage entry to an S3 `pages/published/` listing. */
export function withSandboxPublishedS3Entries(
  state: IDevRuntimeState | undefined,
  entries: readonly { Key: string; Size: number; ETag: string }[],
): { Key: string; Size: number; ETag: string }[] {
  const active = activeStageOf(state);
  if (!active) return [...entries];
  const key = PUBLISHED_PREFIX + publishedKey({ pattern: SANDBOX_STAGE_PATH, name: SANDBOX_PAGE_NAME, rev: active.rev });
  const filtered = entries.filter((item) => !item.Key.includes(`~${SANDBOX_PAGE_NAME}~`));
  filtered.push({ Key: key, Size: 0, ETag: `"${key}"` });
  return filtered.sort((a, b) => a.Key.localeCompare(b.Key));
}

function jsonNoStore(body: string, etag?: string): Response {
  return new Response(body, {
    headers: {
      ...CORS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(etag ? { ETag: etag } : {}),
    },
  });
}

/** Serves the virtual sandbox stage revision, manifest, or roots object for S3 / internal content reads. */
export async function serveSandboxContentObject(
  state: IDevRuntimeState | undefined,
  contentEnv: IContentEnv,
  keyPart: string,
): Promise<Response | null> {
  const direct = state?.sandboxStages?.getByContentKey(keyPart) ?? null;
  if (direct !== null) return jsonNoStore(direct);

  const active = activeStageOf(state);
  if (!active) return null;

  if (keyPart === MANIFEST_PATH) {
    const baseRes = await contentObject(new Request(`http://content/${MANIFEST_PATH}`), MANIFEST_PATH, contentEnv);
    const manifest = (await baseRes.json()) as ISiteManifest;
    const stageRoute: ISiteManifestRoute = {
      pattern: SANDBOX_STAGE_PATH,
      name: SANDBOX_PAGE_NAME,
      rev: active.rev,
      blob: versionPath('pages', SANDBOX_PAGE_NAME, active.rev),
    };
    const routes = sortManifestRoutes([
      ...manifest.routes.filter((r) => r.name !== SANDBOX_PAGE_NAME),
      stageRoute,
    ]);
    const roots = withRootsEntry(manifest.roots, 'pages', SANDBOX_PAGE_NAME, rootsEntryOf('pages', active.doc));
    const generation = contentBlobDigest(JSON.stringify({
      config: manifest.config,
      icon: manifest.icon,
      routes,
      prefabs: manifest.prefabs,
      roots,
    }));
    const body = JSON.stringify({ ...manifest, routes, roots, generation });
    return jsonNoStore(body, `"${generation.slice(0, 16)}"`);
  }

  if (keyPart === ROOTS_PATH) {
    const baseRes = await contentObject(new Request(`http://content/${ROOTS_PATH}`), ROOTS_PATH, contentEnv);
    const baseRoots = (await baseRes.json()) as IBlueprintManifest;
    const roots = withRootsEntry(baseRoots, 'pages', SANDBOX_PAGE_NAME, rootsEntryOf('pages', active.doc));
    return jsonNoStore(JSON.stringify(roots));
  }

  return null;
}

/** Serves the public sandbox stage document path `/__mosetta__/pages/mosettaSandbox/<rev>.json`. */
export function serveSandboxPublicDoc(
  state: IDevRuntimeState | undefined,
  reqPath: string,
): Response | null {
  const doc = state?.sandboxStages?.getByPublicDocPath(reqPath) ?? null;
  return doc !== null ? jsonNoStore(doc) : null;
}
