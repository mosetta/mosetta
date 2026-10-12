import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { importServer } from './serverPackage.mjs';
import { sectionLog } from './log.mjs';

const require = createRequire(import.meta.url);

// `mosetta deploy`: the built distribution goes to the project's stores by the provider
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
// Artifact names are version-qualified and a deployed version never takes new bytes (the release
// plan below refuses it) — yet the stores still hold artifacts from the time 0.0.1 was re-deployed
// in place, and the shell pins every artifact by SRI. Public objects keep a SHORT cache life until
// those are gone; the edge revalidates by ETag after it.
const PUBLIC_CACHE_CONTROL = 'public, max-age=300';
// The catalogs name the integrity of every artifact: a stale copy makes pages pin bytes that are
// no longer there, so they are always revalidated.
const CATALOG_CACHE_CONTROL = 'no-cache';
const CATALOG_KEY = 'modules.json';
const PREFABS_PREFIX = 'prefabs/';

/**
 * THE RELEASE PLAN: what the store's catalog already holds against what this build brings. A
 * deployed version is immutable — a module (or a package built from the distribution's own
 * sources) whose id is there with other bytes is a CONFLICT: the deploy is refused before anything
 * is uploaded, and the version has to go up. A published package (react) may come out of another
 * build tool with other bytes under the same version: its first deployed copy STAYS. The same bytes
 * are nothing to do. New ids are uploaded, and the catalog grows by them — the versions already
 * deployed stay in it, so pages that name them keep rendering.
 *
 * @param existing the store's catalog entities ([] for a store never deployed to)
 * @param built this build's catalog entities
 * @returns { catalog, fresh: Set<id>, same: id[], kept: id[], conflicts: { id, release }[] }
 */
export function releasePlan(existing, built) {
  const held = new Map(existing.map((entity) => [entity.id, entity]));
  const fingerprint = (entity) => entity.integrity ?? stableJson(entity);
  const fresh = new Set();
  const same = [];
  const kept = [];
  const conflicts = [];
  for (const entity of built) {
    const there = held.get(entity.id);
    if (!there) {
      fresh.add(entity.id);
      held.set(entity.id, entity);
    } else if (fingerprint(there) === fingerprint(entity)) {
      same.push(entity.id);
    } else if (entity.reference?.type === 'package' && !entity.local) {
      kept.push(entity.id);
    } else {
      conflicts.push({ id: entity.id, release: releaseOf(entity) });
    }
  }
  return { catalog: [...held.values()], fresh, same, kept, conflicts };
}

/** a framework package's id in code — its version is the page's business (aligned at run time) */
const FRAMEWORK_DEPENDENCY_RE = /(_ns_package_t_package_n_a_mosetta_[A-Za-z0-9_.-]*?)_v_[0-9_]+/g;

/**
 * A module's code with the versions of the FRAMEWORK packages it names left out: a page runs one
 * copy of each framework package, the newest its blocks need (the server aligns them), so a block
 * rebuilt only because a new framework came out is the same block — not a new version of it.
 */
export function frameworkFreeShape(code) {
  return String(code).replace(FRAMEWORK_DEPENDENCY_RE, '$1_v_*');
}

/**
 * The conflicts that are only a rebuild for a new framework: the code the store holds and the code
 * built differ in nothing but the framework's versions. Those modules stay as deployed — moved from
 * `conflicts` to `rebuilt`; the catalog keeps naming the deployed bytes.
 * @param readStored (id) → the deployed module's code, or null
 * @param readBuilt (id) → this build's code, or null
 */
export async function settleRebuilds(plan, readStored, readBuilt) {
  const conflicts = [];
  const rebuilt = [];
  for (const conflict of plan.conflicts) {
    const [stored, built] = await Promise.all([readStored(conflict.id), readBuilt(conflict.id)]);
    if (stored !== null && built !== null && frameworkFreeShape(stored) === frameworkFreeShape(built)) rebuilt.push(conflict.id);
    else conflicts.push(conflict);
  }
  return { ...plan, conflicts, rebuilt };
}

/** what a version bump is asked of: a distribution (`mosetta-ui@0.0.1`) or a package of its own */
function releaseOf(entity) {
  const ref = entity.reference ?? {};
  return ref.type === 'package' ? `package ${ref.specifier}@${ref.version}` : `${ref.namespace}@${ref.version}`;
}

/** JSON with sorted keys — two descriptors with the same fields compare equal */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** the refusal, said once per release that has to go up — with the command that raises it */
export function conflictMessage(conflicts, storeLabel) {
  const releases = [...new Set(conflicts.map((c) => c.release))];
  const commands = releases.map((release) => {
    const [, kind, name] = /^(package )?(.+)@[^@]+$/.exec(release) ?? [];
    return kind ? `  ${release}: release a new version of the package` : `  ${release}: mosetta version patch --package ${name}`;
  });
  return `deploy refused: ${storeLabel} already holds these with other bytes, and a deployed version never changes:\n`
    + `${commands.join('\n')}\nRaise each version, build again and deploy.`;
}

/** the module folder a dist key belongs to (`modules/<id>/…`), or null for anything else */
const moduleIdOf = (key) => /^modules\/([^/]+)\//.exec(key)?.[1] ?? null;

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
      const body = item.body ?? new Uint8Array(fs.readFileSync(item.file));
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
 * @param root app root (holds dist/ after `mosetta build`, and pages/ prefabs/ config.json)
 * @param registryFile the provider registry JSON (default <root>/.mosetta/providers.json)
 * @param content also seed the content store (keys already present are kept unless forceContent)
 */
export async function deploy(root, { registryFile, content = false, forceContent = false, dryRun = false, log = sectionLog('deploy') } = {}) {
  const file = registryFile ?? path.join(root, '.mosetta', 'providers.json');
  if (!fs.existsSync(file)) throw new Error(`deploy: registry not found at ${file} (copy providers.example.json and fill in the credentials)`);
  const dist = path.join(root, 'dist');
  if (!fs.existsSync(path.join(dist, 'public'))) throw new Error(`deploy: no ${dist}/public — run \`mosetta build\` first`);

  // @mosetta/provider is TS source: bundled for node exactly like the server package
  const { module: provider, cleanup } = await importServer(require.resolve('@mosetta/provider'), { platform: 'node' });
  try {
    const providers = provider.parseProviders(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (!providers.length) throw new Error(`deploy: ${file} holds no valid provider entry`);
    const manager = new provider.ProviderManager(providers);
    const need = (store) => {
      const handle = manager.pick(store, 'put');
      if (!handle) throw new Error(`deploy: the registry has no "${store}" provider that can put`);
      return handle;
    };

    // the release plan of each code store: its catalog against this build's
    const readCatalog = async (handle) => {
      const res = await handle.get(CATALOG_KEY);
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`deploy: reading the store's ${CATALOG_KEY} failed (${res.status})`);
      const value = await res.json();
      return Array.isArray(value) ? value : [];
    };
    const builtCatalog = (side) => JSON.parse(fs.readFileSync(path.join(dist, side, CATALOG_KEY), 'utf8'));
    // a module that differs from the deployed one in nothing but the framework's versions stays as
    // deployed: a rebuild for a new framework is no new version of the block
    const codeOf = (side, handle) => ({
      stored: async (id) => {
        const res = await handle.get(`modules/${id}/${id}.js`);
        return res.ok ? res.text() : null;
      },
      built: async (id) => {
        const file = path.join(dist, side, 'modules', id, `${id}.js`);
        return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      },
    });
    const settle = async (side, store) => {
      const handle = need(store);
      const plan = releasePlan(await readCatalog(handle), builtCatalog(side));
      const code = codeOf(side, handle);
      return settleRebuilds(plan, code.stored, code.built);
    };
    const plans = {
      public: await settle('public', 'public-code'),
      private: await settle('private', 'private-code'),
    };
    const conflicts = [...plans.public.conflicts, ...plans.private.conflicts];
    // a distribution by its namespace; a package (js or css) by its specifier — once each
    const releases = (plan) => [...new Set([...plan.fresh].map((id) => plan.catalog.find((e) => e.id === id)?.reference)
      .filter(Boolean)
      .map((ref) => (ref.namespace ? `${ref.namespace}@${ref.version}` : `${ref.specifier}@${ref.version}`)))];
    log(`release: new ${releases(plans.public).join(', ') || 'nothing'}; ${plans.public.same.length} module(s) as deployed, `
      + `${plans.public.rebuilt.length} rebuilt only for a new framework (kept as deployed), ${plans.public.kept.length} published package(s) kept as first deployed`);
    if (conflicts.length) throw new Error(conflictMessage(conflicts, path.basename(file)));
    if (dryRun) return { dryRun: true, fresh: releases(plans.public), conflicts: [] };

    // a module folder goes up only when its id is new to the store; a map or a server facet of a
    // public module rides with it. The catalogs are written MERGED: what was deployed stays named.
    const freshIds = new Set([...plans.public.fresh, ...plans.private.fresh]);
    const known = new Set([...plans.public.catalog, ...plans.private.catalog].map((e) => e.id));
    // a folder no catalog names (a server-render facet) belongs to its component
    const ownerOf = (id) => (known.has(id) ? id : id.replace('_t_ssr_', '_t_component_'));
    const wanted = (f) => {
      const id = moduleIdOf(f.key);
      if (id === null) return true;
      const owner = ownerOf(id);
      return freshIds.has(owner) || !known.has(owner);
    };
    const withCatalog = (files, plan) => files.map((f) => (f.key === CATALOG_KEY
      ? { ...f, body: new TextEncoder().encode(JSON.stringify(plan.catalog, null, 2)) }
      : f));
    const summary = {};
    for (const phase of uploadPhases(
      withCatalog(walk(path.join(dist, 'public')).filter(wanted), plans.public),
      withCatalog(walk(path.join(dist, 'private')).filter(wanted), plans.private),
    )) {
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
