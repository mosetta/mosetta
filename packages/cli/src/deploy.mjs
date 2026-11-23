/**
 * @doc mosetta deploy
 *
 * `mosetta deploy [--root <dir>] [--registry <file> | --target <name>] [--content | --force-content
 * | --content-only] [--dry-run]` — the built distribution goes straight to the project's stores
 * by a provider registry, with no platform in between: public code to the CDN store, private code
 * to the private store, and, on request, the content seed (published pages, prefabs, `config.json`,
 * icon) as immutable `blobs/<sha256>.json` + atomic `manifest.json` to the content store. The
 * registry is the same description of the stores the site's Worker gets, so a self-hosted S3
 * deploys the same way as R2. The release rules hold here as on a platform: a deployed version
 * never changes, the catalogs only grow, two deploys at once cannot drop each other's entries.
 * `--target <name>` picks `.mosetta/providers.<name>.json` (a stage beside production);
 * `--content` seeds content without overwriting an existing `manifest.json`, `--force-content`
 * overwrites it, `--content-only` sends no code.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { release, ReleaseRefused } from '@mosetta/build/release';
import { importServer } from './serverPackage.mjs';
import { sectionLog } from './log.mjs';

const require = createRequire(import.meta.url);
const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function resolveContentEntry() {
  try {
    return require.resolve('@mosetta/content');
  } catch {
    return path.resolve(CLI_ROOT, '..', 'content', 'src', 'content.ts');
  }
}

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
const QUERY_ENTRY_RE = /^[A-Za-z0-9_.~-]+\*?$/;
const ICON_TAG_RE = /^[A-Za-z0-9_-]{1,128}$/;

function readJsonFile(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function uploadImmutableBlobs(handle, entries, { log, label }) {
  let done = 0;
  let skipped = 0;
  const queue = [...entries];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const [key, bytes] = item;
      const res = await handle.put(key, bytes, { contentType: 'application/json; charset=utf-8', ifNoneMatch: '*' });
      if (res.status === 412) {
        await res.arrayBuffer();
        skipped++;
        continue;
      }
      if (!res.ok) throw new Error(`${label}: put ${key} failed (${res.status} ${(await res.text()).slice(0, 200)})`);
      await res.arrayBuffer();
      done++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, entries.length) }, worker));
  log(`${label}: ${done} blob(s) uploaded${skipped ? `, ${skipped} already present` : ''}`);
  return { done, skipped };
}

/**
 * @param root app root (holds dist/ after `mosetta build`, and pages/ prefabs/ config.json)
 * @param registryFile the provider registry JSON (default <root>/.mosetta/providers.json)
 * @param content also seed the content store (an existing manifest.json is kept unless forceContent)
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
  const cleanups = [cleanup];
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
      const { module: contentMod, cleanup: cleanupContent } = await importServer(resolveContentEntry(), { platform: 'node' });
      cleanups.push(cleanupContent);
      const handle = need('content');
      const existing = forceContent ? null : new Set((await handle.list('')).map((o) => o.key));
      if (!forceContent && existing?.has(contentMod.MANIFEST_PATH)) {
        log(`content: ${contentMod.MANIFEST_PATH} kept (already present; pass --force-content to overwrite)`);
        summary.content = { blobs: 0, skipped: 0, manifest: 'kept' };
        return summary;
      }

      const blobs = new Map();
      const rawConfig = readJsonFile(path.join(root, 'config.json'));
      const langs = rawConfig && rawConfig.languages !== undefined ? contentMod.parseLanguages(rawConfig).languages : undefined;
      const namespace = contentMod.projectNamespaceOf(rawConfig);
      const rawIgnored = rawConfig?.cache?.ignoreQuery;
      const ignoredQueryParams = Array.isArray(rawIgnored)
        ? rawIgnored.filter((entry) => typeof entry === 'string' && QUERY_ENTRY_RE.test(entry))
        : undefined;
      const manifestConfig = {
        ...(langs !== undefined ? { languages: langs } : {}),
        ...(namespace !== null ? { namespace } : {}),
        ...(ignoredQueryParams !== undefined ? { ignoredQueryParams } : {}),
      };

      let icon = null;
      const rawIcon = readJsonFile(path.join(root, 'icon.json'));
      if (rawIcon && typeof rawIcon === 'object' && typeof rawIcon.tag === 'string' && ICON_TAG_RE.test(rawIcon.tag)
        && typeof rawIcon.type === 'string' && rawIcon.type) {
        const iconKey = contentMod.iconDataPath(rawIcon.tag);
        const iconFile = path.join(root, ...iconKey.split('/'));
        if (fs.existsSync(iconFile)) {
          blobs.set(iconKey, new Uint8Array(fs.readFileSync(iconFile)));
          icon = { tag: rawIcon.tag, type: rawIcon.type };
        }
      }

      let roots = contentMod.EMPTY_ROOTS;
      const routes = [];
      const pagesDir = path.join(root, 'pages');
      if (fs.existsSync(pagesDir)) {
        for (const entry of fs.readdirSync(pagesDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const name = entry.name;
          const meta = readJsonFile(path.join(pagesDir, name, 'page.json'));
          if (!meta || !Number.isInteger(meta.live)) continue;
          const doc = readJsonFile(path.join(pagesDir, name, 'versions', `${meta.live}.json`));
          if (!doc) continue;
          const blob = contentMod.contentBlobOf(doc);
          blobs.set(blob.key, blob.bytes);
          roots = contentMod.withRootsEntry(roots, 'pages', name, contentMod.rootsEntryOf('pages', doc));
          if (typeof doc.pattern === 'string' && doc.pattern.startsWith('/')) {
            const spec = contentMod.endpointSpecOf(doc);
            routes.push({
              pattern: doc.pattern,
              name,
              rev: meta.live,
              blob: blob.key,
              ...(spec ? { endpoint: spec.kind } : {}),
            });
          }
        }
      }

      const prefabs = {};
      const prefabsDir = path.join(root, 'prefabs');
      if (fs.existsSync(prefabsDir)) {
        for (const entry of fs.readdirSync(prefabsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const name = entry.name;
          const meta = readJsonFile(path.join(prefabsDir, name, 'prefab.json'));
          if (!meta || !Number.isInteger(meta.live)) continue;
          const doc = readJsonFile(path.join(prefabsDir, name, 'versions', `${meta.live}.json`));
          if (!doc) continue;
          const blob = contentMod.contentBlobOf(doc);
          blobs.set(blob.key, blob.bytes);
          roots = contentMod.withRootsEntry(roots, 'prefabs', name, contentMod.rootsEntryOf('prefabs', doc));
          prefabs[name] = { rev: meta.live, blob: blob.key };
        }
      }

      const uploaded = await uploadImmutableBlobs(handle, [...blobs.entries()], { log, label: 'content' });
      const sortedRoutes = contentMod.sortManifestRoutes(routes);
      const generation = contentMod.contentBlobDigest(JSON.stringify({
        config: manifestConfig,
        icon,
        routes: sortedRoutes,
        prefabs,
        roots,
      }));
      const manifest = {
        version: 1,
        revision: 1,
        generation,
        config: manifestConfig,
        icon,
        routes: sortedRoutes,
        gone: [],
        prefabs,
        roots,
      };
      const putRes = await handle.put(contentMod.MANIFEST_PATH, JSON.stringify(manifest), { contentType: 'application/json; charset=utf-8' });
      if (!putRes.ok) throw new Error(`content: put ${contentMod.MANIFEST_PATH} failed (${putRes.status} ${(await putRes.text()).slice(0, 200)})`);
      await putRes.arrayBuffer();
      log(`content: ${contentMod.MANIFEST_PATH} written (${sortedRoutes.length} route(s), ${Object.keys(prefabs).length} prefab(s))`);
      summary.content = {
        blobs: uploaded.done,
        skipped: uploaded.skipped,
        routes: sortedRoutes.length,
        prefabs: Object.keys(prefabs).length,
        manifest: 'written',
      };
    }
    return summary;
  } finally {
    for (const fn of cleanups) fn();
  }
}
