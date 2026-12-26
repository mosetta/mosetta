// Materializes a read-only remote site snapshot + cached palette site-pages into an isolated local twin directory.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { formatBlueprintRef, parseBlueprintRef } from '@mosetta/core/naming';
import type { DevTwinCacheStore, ICachedPaletteRelease, ICachedSitePageRecord, ICachedSiteTwinSnapshot } from './twinCache';

const ENTITY_NAME_RE = /^[a-z][A-Za-z0-9]{0,199}$/;
const DECODER = new TextDecoder();

export interface IMaterializedTwinWorkspace {
  readonly twinDir: string;
  readonly contentBase: string;
  readonly databaseDir: string;
  readonly localMediaDir: string;
  readonly profileStateDir: string;
  readonly pagesCount: number;
  readonly prefabsCount: number;
}

interface IPalettePageBundleEntry {
  readonly kind?: unknown;
  readonly name?: unknown;
  readonly locked?: unknown;
  readonly document?: unknown;
}

function rewriteLocalPackageRefs(
  value: unknown,
  localPackage: { readonly name: string; readonly version: string } | null,
  depth = 0,
): unknown {
  if (!localPackage || depth > 128 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const parsed = parseBlueprintRef(value);
    if (!parsed || parsed.pkg !== localPackage.name || parsed.version === localPackage.version || parsed.version === 'live') {
      return value;
    }
    return formatBlueprintRef({ ...parsed, version: localPackage.version });
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteLocalPackageRefs(item, localPackage, depth + 1));
  }
  if (typeof value === 'object') {
    const next: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      next[key] = rewriteLocalPackageRefs(child, localPackage, depth + 1);
    }
    return next;
  }
  return value;
}

function extractPaletteBundlePages(
  cache: DevTwinCacheStore,
  releases: readonly ICachedPaletteRelease[],
): ICachedSitePageRecord[] {
  const out: ICachedSitePageRecord[] = [];
  for (const release of releases) {
    if (!release.hasSitePages) continue;
    const key = `public/${release.palette}@${release.version}/site-pages.json`;
    const entry = release.files[key];
    if (!entry) continue;
    const bytes = cache.readBlob(entry.sha256, true);
    if (!bytes) continue;
    try {
      const parsed = JSON.parse(DECODER.decode(bytes)) as { readonly entries?: readonly IPalettePageBundleEntry[] };
      for (const item of parsed.entries ?? []) {
        if ((item.kind !== 'pages' && item.kind !== 'prefabs') || typeof item.name !== 'string' || !ENTITY_NAME_RE.test(item.name)) {
          continue;
        }
        if (!item.document || typeof item.document !== 'object' || Array.isArray(item.document)) continue;
        out.push({
          kind: item.kind,
          name: item.name,
          scopeId: 'common',
          locked: item.locked === true,
          rev: 1,
          doc: item.document as Record<string, unknown>,
        });
      }
    } catch {
      // fallback: malformed cached site-pages.json is skipped cleanly
    }
  }
  return out;
}

function writeEntityFiles(
  contentBase: string,
  record: ICachedSitePageRecord,
  localPackage: { readonly name: string; readonly version: string } | null,
): void {
  if (!ENTITY_NAME_RE.test(record.name)) return;
  const metaFile = record.kind === 'prefabs' ? 'prefab.json' : 'page.json';
  const entityDir = path.join(contentBase, record.kind, record.name);
  const versionsDir = path.join(entityDir, 'versions');
  fs.mkdirSync(versionsDir, { recursive: true });
  const rev = Number.isInteger(record.rev) && record.rev > 0 ? record.rev : 1;
  const meta = {
    scopeId: record.scopeId || 'common',
    accessVersion: 1,
    ...(record.locked ? { locked: true } : {}),
    live: rev,
    versions: { [rev]: 'published' },
  };
  const rewrittenDoc = rewriteLocalPackageRefs(record.doc, localPackage);
  fs.writeFileSync(path.join(entityDir, metaFile), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(versionsDir, `${rev}.json`), `${JSON.stringify(rewrittenDoc, null, 2)}\n`, 'utf8');
}

/** Materializes the site twin snapshot into `<appRoot>/.mosetta/twin/<siteHash>/` with isolated SQLite & media. */
export function materializeTwinWorkspace(options: {
  readonly appRoot: string;
  readonly snapshot: ICachedSiteTwinSnapshot;
  readonly cache: DevTwinCacheStore;
  readonly releases: readonly ICachedPaletteRelease[];
  readonly localPackage: { readonly name: string; readonly version: string } | null;
}): IMaterializedTwinWorkspace {
  const { appRoot, snapshot, cache, releases, localPackage } = options;
  const siteHash = crypto.createHash('sha256').update(snapshot.siteOrigin).digest('hex').slice(0, 16);
  const twinDir = path.join(appRoot, '.mosetta', 'twin', siteHash);
  const contentBase = path.join(twinDir, 'snapshot');
  const databaseDir = path.join(twinDir, 'database');
  const localMediaDir = path.join(twinDir, 'media');
  const profileStateDir = path.join(twinDir, 'profile');

  fs.mkdirSync(databaseDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(localMediaDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(profileStateDir, { recursive: true, mode: 0o700 });

  // Refresh the read-only snapshot directory cleanly on each startup without touching local DB or local media uploads.
  fs.rmSync(contentBase, { recursive: true, force: true });
  fs.mkdirSync(path.join(contentBase, 'pages'), { recursive: true });
  fs.mkdirSync(path.join(contentBase, 'prefabs'), { recursive: true });
  fs.mkdirSync(path.join(contentBase, 'media'), { recursive: true });

  const merged = new Map<string, ICachedSitePageRecord>();
  for (const entry of extractPaletteBundlePages(cache, releases)) {
    merged.set(`${entry.kind}/${entry.name}`, entry);
  }
  for (const page of snapshot.pages) {
    merged.set(`pages/${page.name}`, page);
  }
  for (const prefab of snapshot.prefabs) {
    merged.set(`prefabs/${prefab.name}`, prefab);
  }

  let pagesCount = 0;
  let prefabsCount = 0;
  for (const entry of merged.values()) {
    writeEntityFiles(contentBase, entry, localPackage);
    if (entry.kind === 'pages') pagesCount += 1;
    else prefabsCount += 1;
  }

  const config = {
    ...(snapshot.config ?? {}),
    namespace: snapshot.namespace || snapshot.subdomain || localPackage?.name || 'site',
  };
  fs.writeFileSync(path.join(contentBase, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  return {
    twinDir,
    contentBase,
    databaseDir,
    localMediaDir,
    profileStateDir,
    pagesCount,
    prefabsCount,
  };
}
