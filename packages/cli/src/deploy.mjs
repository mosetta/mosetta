/**
 * @doc mosetta deploy
 *
 * `mosetta deploy [--root <dir>] [--registry <file> | --target <name>] [--content | --force-content
 * | --content-only] [--dry-run]` — the built distribution goes straight to the project's stores
 * by a provider registry, with no platform in between: public code to the CDN store, private code
 * to the private store, and, on request, the content seed (pages, prefabs, `config.json`) to the
 * content store. The registry is the same description of the stores the site's Worker gets, so a
 * self-hosted S3 deploys the same way as R2. The release rules hold here as on a platform: a
 * deployed version never changes, the catalogs only grow, two deploys at once cannot drop each
 * other's entries. `--target <name>` picks `.mosetta/providers.<name>.json` (a stage beside
 * production); `--content` seeds pages without overwriting edits, `--force-content` overwrites
 * them, `--content-only` sends no code.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { contentTypeOf, release, ReleaseRefused } from '@mosetta/build/release';
import { importServer } from './serverPackage.mjs';
import { sectionLog } from './log.mjs';

const require = createRequire(import.meta.url);

// `mosetta deploy`: the built distribution goes to the project's stores by the provider
// registry — public code to the CDN store, private code to the private store, and (on request)
// the content seed to the content store. The registry is the same file the Worker gets as its
// PROVIDERS secret: one description of the project's stores for both sides. No platform API is
// involved — every store is reached through its provider handle, so a self-hosted S3 deploys the
// same way as R2. The code goes up by the release rules every publisher runs (@mosetta/build/release):
// a deployed version never changes, the catalogs only grow, and two deploys at once cannot drop
// each other's entries.

function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, base, out);
    else if (entry.isFile()) out.push({ file: p, key: path.relative(base, p).split(path.sep).join('/') });
  }
  return out;
}

/** the built distribution as a release reads it: both catalogs, every key, the bytes by key */
export function builtDistribution(dist) {
  const side = (name) => {
    const files = walk(path.join(dist, name));
    return { catalog: JSON.parse(fs.readFileSync(path.join(dist, name, 'modules.json'), 'utf8')), keys: files.map((f) => f.key) };
  };
  const pub = side('public');
  const priv = side('private');
  return {
    catalogs: { public: pub.catalog, private: priv.catalog },
    files: { public: pub.keys, private: priv.keys },
    async read(name, key) {
      const file = path.join(dist, name, ...key.split('/'));
      return fs.existsSync(file) ? new Uint8Array(fs.readFileSync(file)) : null;
    },
  };
}

const CONCURRENCY = 8;

async function uploadAll(handle, files, { log, existing = null, label }) {
  let done = 0;
  let skipped = 0;
  const queue = [...files];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      if (existing?.has(item.key)) {
        skipped++;
        continue;
      }
      const res = await handle.put(item.key, new Uint8Array(fs.readFileSync(item.file)), { contentType: contentTypeOf(item.key) });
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
 * @param root app root (holds dist/ after `mosetta build`, and pages/ prefabs/ config.json)
 * @param registryFile the provider registry JSON (default <root>/.mosetta/providers.json)
 * @param content also seed the content store (keys already present are kept unless forceContent)
 */
export async function deploy(root, { registryFile, content = false, forceContent = false, contentOnly = false, dryRun = false, log = sectionLog('deploy') } = {}) {
  const file = registryFile ?? path.join(root, '.mosetta', 'providers.json');
  if (!fs.existsSync(file)) throw new Error(`deploy: registry not found at ${file} (copy providers.example.json and fill in the credentials)`);
  const dist = path.join(root, 'dist');
  // the content seed alone: the code is released elsewhere (`mosetta push`), the registry may name
  // no code store this machine can write
  if (!contentOnly && !fs.existsSync(path.join(dist, 'public'))) throw new Error(`deploy: no ${dist}/public — run \`mosetta build\` first`);

  // @mosetta/stores is TS source: bundled for node exactly like the server package
  const { module: provider, cleanup } = await importServer(require.resolve('@mosetta/stores'), { platform: 'node' });
  try {
    const providers = provider.parseStoreConnectors(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (!providers.length) throw new Error(`deploy: ${file} holds no valid store connector`);
    const manager = new provider.StoreConnectors(providers);
    const need = (store) => {
      const handle = manager.pick(store, 'put');
      if (!handle) throw new Error(`deploy: the registry has no "${store}" store connector that can put`);
      return handle;
    };

    let summary = {};
    if (!contentOnly) {
      try {
        summary = await release(
          { public: need('public-code'), private: need('private-code') },
          builtDistribution(dist),
          { label: path.basename(file), dryRun, log },
        );
      } catch (e) {
        // a refusal is an answer: said as it is, without the stack
        if (e instanceof ReleaseRefused) throw new Error(e.message);
        throw e;
      }
    }
    if (dryRun) return summary;

    if (content || contentOnly) {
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
        const res = await handle.put(key, '{}', { contentType: contentTypeOf('marker.json') });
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
