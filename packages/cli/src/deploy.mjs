import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { importServer } from './serverPackage.mjs';
import { sectionLog } from './log.mjs';

const require = createRequire(import.meta.url);

// `distrojs deploy`: the built distribution goes to the project's stores by the provider
// registry — public code to the CDN store, private code to the private store, and (on request)
// the content seed to the content store. The registry is the same file the Worker gets as its
// PROVIDERS secret: one description of the project's stores for both sides. No platform API is
// involved — every store is reached through its provider handle, so a self-hosted S3 deploys the
// same way as R2.

const CONTENT_TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};
const CONCURRENCY = 8;
// Artifact names are version-qualified, but a version is re-deployed with new bytes all the
// time before a release (every package sits at 0.0.1) — and the shell pins every artifact by
// SRI. A CDN that kept an old copy for hours would fail the integrity check for hours, so
// public objects carry a SHORT cache life; the edge revalidates by ETag after it. A released
// version (ADR-0023) may raise this to immutable.
const PUBLIC_CACHE_CONTROL = 'public, max-age=300';
// The catalogs name the integrity of every artifact: a stale copy makes pages pin bytes that are
// no longer there, so they are always revalidated.
const CATALOG_CACHE_CONTROL = 'no-cache';
const CATALOG_KEY = 'modules.json';
const PREFABS_PREFIX = 'prefabs/';

function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, base, out);
    else if (entry.isFile()) out.push({ file: p, key: path.relative(base, p).split(path.sep).join('/') });
  }
  return out;
}

/**
 * The code upload, in phases: every artifact first, the catalogs last. A catalog names the
 * integrities of the artifacts — published before them, a page rendered in between pins bytes
 * that are not there yet (and a CDN caches the old bytes under the new content address). The
 * distribution's PREFABS travel with the public catalog, uncached: a page embeds a prefab live, so
 * a stale copy — or one naming modules not uploaded yet — would show in every such page. The
 * private aggregate goes very last: its new ETag tells the runner the new generation is complete.
 */
export function uploadPhases(publicFiles, privateFiles) {
  const isCatalog = (f) => f.key === CATALOG_KEY;
  const isPublicCatalog = (f) => isCatalog(f) || f.key.startsWith(PREFABS_PREFIX);
  return [
    { label: 'public-code', store: 'public-code', files: publicFiles.filter((f) => !isPublicCatalog(f)), cacheControl: PUBLIC_CACHE_CONTROL },
    { label: 'private-code', store: 'private-code', files: privateFiles.filter((f) => !isCatalog(f)) },
    { label: 'public-code catalog', store: 'public-code', files: publicFiles.filter(isPublicCatalog), cacheControl: CATALOG_CACHE_CONTROL },
    { label: 'private-code catalog', store: 'private-code', files: privateFiles.filter(isCatalog) },
  ];
}

async function uploadAll(handle, files, { log, existing = null, label, cacheControl = undefined }) {
  let done = 0;
  let skipped = 0;
  const queue = [...files];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      if (existing?.has(item.key)) {
        skipped++;
        continue;
      }
      const body = new Uint8Array(fs.readFileSync(item.file));
      const type = CONTENT_TYPES[path.extname(item.key).toLowerCase()] ?? 'application/octet-stream';
      const res = await handle.put(item.key, body, { contentType: type, cacheControl });
      if (!res.ok) throw new Error(`${label}: put ${item.key} failed (${res.status} ${(await res.text()).slice(0, 200)})`);
      await res.arrayBuffer();
      done++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, worker));
  log(`${label}: ${done} object(s) uploaded${skipped ? `, ${skipped} kept (already present)` : ''}`);
  return { done, skipped };
}

/**
 * @param root app root (holds dist/ after `distrojs build`, and pages/ prefabs/ config.json)
 * @param registryFile the provider registry JSON (default <root>/.distrojs/providers.json)
 * @param content also seed the content store (keys already present are kept unless forceContent)
 */
export async function deploy(root, { registryFile, content = false, forceContent = false, log = sectionLog('deploy') } = {}) {
  const file = registryFile ?? path.join(root, '.distrojs', 'providers.json');
  if (!fs.existsSync(file)) throw new Error(`deploy: registry not found at ${file} (copy providers.example.json and fill in the credentials)`);
  const dist = path.join(root, 'dist');
  if (!fs.existsSync(path.join(dist, 'public'))) throw new Error(`deploy: no ${dist}/public — run \`distrojs build\` first`);

  // @distrojs/provider is TS source: bundled for node exactly like the server package
  const { module: provider, cleanup } = await importServer(require.resolve('@distrojs/provider'), { platform: 'node' });
  try {
    const providers = provider.parseProviders(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (!providers.length) throw new Error(`deploy: ${file} holds no valid provider entry`);
    const manager = new provider.ProviderManager(providers);
    const need = (store) => {
      const handle = manager.pick(store, 'put');
      if (!handle) throw new Error(`deploy: the registry has no "${store}" provider that can put`);
      return handle;
    };

    const summary = {};
    for (const phase of uploadPhases(walk(path.join(dist, 'public')), walk(path.join(dist, 'private')))) {
      summary[phase.label] = await uploadAll(need(phase.store), phase.files, { log, label: phase.label, cacheControl: phase.cacheControl });
    }

    if (content) {
      const handle = need('content');
      const files = [
        ...walk(path.join(root, 'pages'), root),
        ...walk(path.join(root, 'prefabs'), root),
        ...(fs.existsSync(path.join(root, 'config.json')) ? [{ file: path.join(root, 'config.json'), key: 'config.json' }] : []),
      ];
      // the seed never overwrites what editors have written: present keys are kept
      const existing = forceContent ? null : new Set((await handle.list('')).map((o) => o.key));
      summary.content = await uploadAll(handle, files, { log, existing, label: 'content' });
      // the route table is a LISTING of publish markers (pages/published/<pattern>~<name>~<rev>):
      // the dev store derives it from the metas, a real store needs the markers put — one per
      // live page of the seed
      // …but only for pages this run actually seeded: a page the store already holds has moved
      // on (published from the workbench) — re-putting its seed marker would resurrect an old route
      const markers = [];
      for (const dir of fs.existsSync(path.join(root, 'pages')) ? fs.readdirSync(path.join(root, 'pages')) : []) {
        const metaFile = path.join(root, 'pages', dir, 'page.json');
        if (!fs.existsSync(metaFile)) continue;
        if (existing?.has(`pages/${dir}/page.json`)) continue;
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        if (!Number.isInteger(meta.live)) continue;
        const docFile = path.join(root, 'pages', dir, 'versions', `${meta.live}.json`);
        if (!fs.existsSync(docFile)) continue;
        const { pattern } = JSON.parse(fs.readFileSync(docFile, 'utf8'));
        if (typeof pattern !== 'string') continue;
        markers.push(`pages/published/${encodeURIComponent(pattern)}~${dir}~${meta.live}`);
      }
      let put = 0;
      for (const key of markers) {
        if (existing?.has(key)) continue;
        const res = await handle.put(key, '{}', { contentType: CONTENT_TYPES['.json'] });
        if (!res.ok) throw new Error(`content: marker ${key} failed (${res.status})`);
        await res.arrayBuffer();
        put++;
      }
      log(`content: ${put} publish marker(s) put${markers.length - put ? `, ${markers.length - put} kept` : ''}`);
      summary.content.markers = put;
    }
    return summary;
  } finally {
    cleanup();
  }
}
