import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import esbuild from 'esbuild';
import { fileURLToPath } from 'node:url';
import { startDevBuilder } from '../../../cli/src/devBuilder.mjs';

// revision rules, key grammar and manifest helpers come from `@mosetta/content` (one source per repo),
// not duplicated here; node does not import TS directly — bundle on the fly, like the rest of the tests
const contentSrcDir = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..', 'content', 'src');
const bundled = await esbuild.build({
  stdin: {
    contents: [
      `export { publishedKeysFrom, statusOf, IMMUTABLE } from './policy';`,
      `export { parseGoneKey, versionPath } from './paths';`,
      `export { contentBlobDigest, MANIFEST_PATH, projectVariantRoutes, sortManifestRoutes } from './manifest';`,
      `export { EMPTY_ROOTS, parseRoots, rootsEntryOf, withRootsEntry } from './roots';`,
      `export { parseLanguages } from './i18n';`,
      `export { ignoredQueryOf } from './queryPolicy';`,
      `export { projectNamespaceOf } from './units';`,
      `export { endpointSpecOf } from './endpoints';`,
      `export { siteIconPointerOf } from './siteIcon';`,
    ].join('\n'),
    resolveDir: contentSrcDir,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  target: 'es2022',
  write: false,
  logLevel: 'silent',
});
const {
  publishedKeysFrom,
  statusOf,
  IMMUTABLE,
  parseGoneKey,
  versionPath,
  contentBlobDigest,
  MANIFEST_PATH,
  projectVariantRoutes,
  sortManifestRoutes,
  EMPTY_ROOTS,
  parseRoots,
  rootsEntryOf,
  withRootsEntry,
  parseLanguages,
  ignoredQueryOf,
  projectNamespaceOf,
  endpointSpecOf,
  siteIconPointerOf,
} = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);

/**
 * Provider FOR TESTS: build a fixture and serve its artifacts over URLs.
 *
 * Why it exists: everything under test addresses things by URL — the runner in workerd fetches
 * artifacts, jsdom loads modules via SystemJS, the shell references modules by absolute paths.
 * So something has to answer over HTTP.
 *
 * Why it lives HERE and not in the CLI: the CLI has no dev provider at all — workerd itself
 * serves (a `disk` service over the generations catalog). Everything left of the old
 * `staticServer.mjs` is a need of the TESTS, not the product, so it lives in the tests package.
 *
 * It can do exactly what a CDN + read-only content store can: zone bytes by URL (ETag, sourcemap
 * pairing), legacy published endpoints and the S3 form of the content store (synthesized
 * `manifest.json`, documents by source keys, config.json — this is how the runner and site line
 * read content). WRITES and revision rules are deliberately NOT implemented: that surface has one
 * real implementation — the worker's content channel (`devContent.ts`) — and tests that need it
 * start the real dev (`startDev`), not a stand-in.
 */

const CTYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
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
  '.wasm': 'application/wasm',
};
const ctype = (p) => CTYPES[path.extname(p).toLowerCase()] || 'application/octet-stream';
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };

// URL → artifact key. Order matters: the content-private base is nested inside the
// content-public one, and the router monolith lives there.
function keyFor(p) {
  if (p.startsWith('/private/')) return `private/${p.slice('/private/'.length)}`;
  if (p.startsWith('/__mosetta__/content/')) return `content-private/${p.slice('/__mosetta__/content/'.length)}`;
  if (p.startsWith('/__mosetta__/')) return `content-public/${p.slice('/__mosetta__/'.length)}`;
  return `public/${p.slice(1)}`;
}

export async function createStaticProviderHandler({
  root,
  contentRoot,
  fileSystem,
  engine,
  frameworkDir,
  onRebuild,
  origin = 'http://provider.mosetta.local',
}) {
  const builder = await startDevBuilder({ root, quiet: true, fileSystem, engine, frameworkDir, onRebuild });
  const sourceRoot = contentRoot || root;
  const normalizedOrigin = new URL(origin).origin;

  // READS of the content zone: published pages, prefabs, synthesized manifest.json and runtime
  // config. Writes and revision rules do NOT move here — that is the real worker content channel's job.
  const readJson = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  };
  const collectionEntities = (collection, metaFile) => {
    const dir = path.join(sourceRoot, collection);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => {
        const meta = readJson(path.join(dir, e.name, metaFile));
        const doc = meta && typeof meta.live === 'number'
          ? readJson(path.join(dir, e.name, 'versions', `${meta.live}.json`))
          : null;
        return { name: e.name, meta, doc };
      });
  };
  const pageEntities = () => collectionEntities('pages', 'page.json');
  const prefabEntities = () => collectionEntities('prefabs', 'prefab.json');

  const synthesizeManifest = async () => {
    const rawConfig = readJson(path.join(root, 'config.json')) ?? readJson(path.join(sourceRoot, 'config.json'));
    const langs = rawConfig && rawConfig.languages !== undefined ? parseLanguages(rawConfig).languages : undefined;
    const namespace = projectNamespaceOf(rawConfig);
    const rawCache = rawConfig && typeof rawConfig === 'object' ? rawConfig.cache : null;
    const ignoredQueryParams = Array.isArray(rawCache?.ignoreQuery) ? ignoredQueryOf(rawConfig) : undefined;
    const config = {
      ...(langs !== undefined ? { languages: langs } : {}),
      ...(namespace !== null ? { namespace } : {}),
      ...(ignoredQueryParams !== undefined ? { ignoredQueryParams } : {}),
    };

    const rawIcon = readJson(path.join(sourceRoot, 'icon.json'));
    const icon = rawIcon ? siteIconPointerOf(rawIcon) : null;

    let derivedRoots = EMPTY_ROOTS;
    const routes = [];
    const docs = { pages: {}, prefabs: {}, namespace };
    for (const { name, meta, doc } of pageEntities()) {
      if (!meta || typeof meta.live !== 'number' || !doc) continue;
      if (meta.versions && statusOf(meta, meta.live) !== 'published') continue;
      derivedRoots = withRootsEntry(derivedRoots, 'pages', name, rootsEntryOf('pages', doc));
      if (typeof doc.pattern === 'string' && doc.pattern.startsWith('/')) {
        const spec = endpointSpecOf(doc);
        if (!spec) docs.pages[name] = doc;
        routes.push({
          pattern: doc.pattern,
          name,
          rev: meta.live,
          blob: versionPath('pages', name, meta.live),
          ...(spec ? { endpoint: spec.kind } : {}),
        });
      }
    }

    const prefabs = {};
    for (const { name, meta, doc } of prefabEntities()) {
      if (!meta || typeof meta.live !== 'number' || !doc) continue;
      if (meta.versions && statusOf(meta, meta.live) !== 'published') continue;
      derivedRoots = withRootsEntry(derivedRoots, 'prefabs', name, rootsEntryOf('prefabs', doc));
      if (doc.root) docs.prefabs[name] = doc.root;
      prefabs[name] = { rev: meta.live, blob: versionPath('prefabs', name, meta.live) };
    }

    const gone = [];
    const goneDir = path.join(sourceRoot, 'pages', 'gone');
    if (fs.existsSync(goneDir)) {
      for (const entry of fs.readdirSync(goneDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const pattern = parseGoneKey(entry.name);
        if (pattern) gone.push(pattern);
      }
    }

    const storedRootsRaw = readJson(path.join(sourceRoot, 'roots.json'));
    const storedRoots = storedRootsRaw ? parseRoots(storedRootsRaw) : null;
    const roots = storedRoots && Object.keys(storedRoots.pages).length ? storedRoots : derivedRoots;

    const sortedRoutes = sortManifestRoutes(await projectVariantRoutes({
      async release(key) {
        const bytes = builder.getState().fs.get(`public/${key}`);
        return bytes ? JSON.parse(Buffer.from(bytes).toString('utf8')) : null;
      },
    }, docs, routes));
    const sortedGone = [...new Set(gone)].sort();
    const generation = contentBlobDigest(JSON.stringify({ config, icon, routes: sortedRoutes, gone: sortedGone, prefabs, roots }));
    const manifest = {
      version: 1,
      revision: 1,
      generation,
      config,
      icon,
      routes: sortedRoutes,
      gone: sortedGone,
      prefabs,
      roots,
    };
    const body = JSON.stringify(manifest);
    const etag = `"${generation.slice(0, 16)}"`;
    return { body, etag };
  };

  const etags = new WeakMap();
  const etagOf = (key, bytes) => {
    const state = builder.getState();
    let byKey = etags.get(state);
    if (!byKey) etags.set(state, (byKey = new Map()));
    let etag = byKey.get(key);
    if (!etag) {
      etag = `"${crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 16)}"`;
      byKey.set(key, etag);
    }
    return etag;
  };

  const send = (code, headers, body) => new Response(
    code === 204 || code === 304 ? null : body,
    { status: code, headers: { ...CORS, ...headers } },
  );

  const fetchHandler = async (input, init) => {
    const req = input instanceof Request
      ? (init ? new Request(input, init) : input)
      : new Request(new URL(String(input), normalizedOrigin), init);
    const url = new URL(req.url);
    const p = decodeURIComponent(url.pathname);
    if (req.method === 'OPTIONS') return send(204, {}, null);

    // S3 form of the content store: synthesized manifest.json, documents (including preview drafts)
    // by source keys, prefabs, icons, and config.json. Writes and revision rules still do NOT move here.
    if (p.startsWith('/__mosetta_s3__/content/')) {
      const rest = p.slice('/__mosetta_s3__/content/'.length);
      const query = url.searchParams;
      if (!rest || rest.endsWith('/') || query.has('prefix')) {
        const prefix = query.get('prefix') ?? rest;
        const contents = publishedKeysFrom(pageEntities())
          .map((bare) => `pages/published/${bare}`)
          .filter((key) => key.startsWith(prefix))
          .map((key) => ({ Key: key, Size: 0, ETag: `"${key}"` }));
        if (MANIFEST_PATH.startsWith(prefix)) {
          const { body, etag } = await synthesizeManifest();
          contents.unshift({ Key: MANIFEST_PATH, Size: Buffer.byteLength(body), ETag: etag });
        }
        return send(200, { 'Content-Type': CTYPES['.json'] },
          JSON.stringify({ Name: 'content', Prefix: prefix, IsTruncated: false, Contents: contents }));
      }
      if (rest === MANIFEST_PATH) {
        const { body, etag } = await synthesizeManifest();
        if (req.headers.get('if-none-match') === etag) {
          return send(304, { ETag: etag, 'Cache-Control': 'no-cache' }, null);
        }
        return send(200, { 'Content-Type': CTYPES['.json'], ETag: etag, 'Cache-Control': 'no-cache' }, body);
      }
      if (rest === 'config.json') {
        const cfg = readJson(path.join(root, 'config.json'));
        return cfg ? send(200, { 'Content-Type': CTYPES['.json'] }, JSON.stringify(cfg)) : send(404, { 'Content-Type': 'text/plain' }, 'no app config');
      }
      const iconData = /^icons\/([A-Za-z0-9_-]{1,128})\.json$/.exec(rest);
      if (iconData) {
        const pic = readJson(path.join(sourceRoot, 'icons', `${iconData[1]}.json`));
        return pic ? send(200, { 'Content-Type': CTYPES['.json'] }, JSON.stringify(pic)) : send(404, { 'Content-Type': 'text/plain' }, 'NoSuchKey');
      }
      const version = /^(pages|prefabs)\/([a-z][A-Za-z0-9]*)\/versions\/([1-9][0-9]*)\.json$/.exec(rest);
      if (version) {
        const doc = readJson(path.join(sourceRoot, version[1], version[2], 'versions', `${version[3]}.json`));
        return doc ? send(200, { 'Content-Type': CTYPES['.json'] }, JSON.stringify(doc)) : send(404, { 'Content-Type': 'text/plain' }, 'NoSuchKey');
      }
      // an entity's record (its live revision) and its drafts, by their source keys
      const own = /^(pages|prefabs)\/([a-z][A-Za-z0-9]*)\/(page\.json|prefab\.json|drafts\/[a-z0-9][a-z0-9-]{5,63}\.json)$/.exec(rest);
      if (own) {
        const doc = readJson(path.join(sourceRoot, own[1], own[2], ...own[3].split('/')));
        return doc ? send(200, { 'Content-Type': CTYPES['.json'] }, JSON.stringify(doc)) : send(404, { 'Content-Type': 'text/plain' }, 'NoSuchKey');
      }
      return send(404, { 'Content-Type': 'text/plain' }, 'NoSuchKey');
    }

    // published pages: the route table and revision documents
    if (p === '/__mosetta__/pages/published/') {
      return send(200, { 'Content-Type': CTYPES['.json'] }, JSON.stringify(publishedKeysFrom(pageEntities())));
    }
    const publishedDoc = /^\/__mosetta__\/pages\/([a-z][A-Za-z0-9]*)\/([1-9][0-9]*)\.json$/.exec(p);
    if (publishedDoc) {
      const [, name, rev] = publishedDoc;
      const meta = readJson(path.join(sourceRoot, 'pages', name, 'page.json'));
      if (!IMMUTABLE.has(statusOf(meta, Number(rev)) ?? '')) return send(404, { 'Content-Type': 'text/plain' }, 'not published');
      const doc = readJson(path.join(sourceRoot, 'pages', name, 'versions', `${rev}.json`));
      return doc ? send(200, { 'Content-Type': CTYPES['.json'] }, JSON.stringify(doc)) : send(404, { 'Content-Type': 'text/plain' }, 'not found');
    }
    if (p === '/__mosetta__/content/config.json') {
      const cfg = readJson(path.join(root, 'config.json'));
      return cfg ? send(200, { 'Content-Type': CTYPES['.json'] }, JSON.stringify(cfg)) : send(404, { 'Content-Type': 'text/plain' }, 'no app config');
    }

    const key = keyFor(p);
    const file = builder.getState().fs.get(key);
    if (file === undefined) return send(404, { 'Content-Type': 'text/plain' }, 'not found');

    const headers = { 'Content-Type': ctype(p) };
    // sourcemap pairing: the public js keeps its map in the private twin
    if (key.startsWith('public/') && key.endsWith('.js')) {
      const rel = key.slice('public/'.length);
      if (builder.getState().fs.get(`private/${rel}.map`) !== undefined) headers.SourceMap = `/private/${rel}.map`;
    }
    if (key.startsWith('content-public/') && key.endsWith('.js')) {
      const rel = key.slice('content-public/'.length);
      if (builder.getState().fs.get(`content-private/${rel}.map`) !== undefined) {
        headers.SourceMap = `/__mosetta__/content/${rel}.map`;
      }
    }
    const etag = etagOf(key, file);
    headers.ETag = etag;
    if (req.headers.get('if-none-match') === etag) {
      return send(304, { ETag: etag }, null);
    }
    return send(200, headers, file);
  };

  return {
    fetch: fetchHandler,
    origin: normalizedOrigin,
    watcher: builder.watcher,
    getState: builder.getState,
    close: () => builder.close(),
  };
}

export async function startStaticProvider({ root, port, contentRoot, fileSystem, engine, frameworkDir, onRebuild }) {
  const handler = await createStaticProviderHandler({ root, contentRoot, fileSystem, engine, frameworkDir, onRebuild });
  let boundPort = port;

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const one of value) headers.append(name, one);
          } else {
            headers.set(name, value);
          }
        }
        const webReq = new Request(`http://127.0.0.1:${boundPort}${req.url ?? '/'}`, {
          method: req.method ?? 'GET',
          headers,
        });
        const response = await handler.fetch(webReq);
        const outHeaders = {};
        for (const [name, value] of response.headers.entries()) {
          outHeaders[name] = value;
        }
        res.writeHead(response.status, outHeaders);
        if (response.status === 204 || response.status === 304 || response.body === null) {
          res.end();
          return;
        }
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { ...CORS, 'Content-Type': 'text/plain' });
        }
        res.end(error instanceof Error ? error.message : String(error));
      }
    })();
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  if (address && typeof address === 'object') {
    boundPort = address.port;
  }
  return {
    server,
    watcher: handler.watcher,
    origin: `http://127.0.0.1:${boundPort}`,
    getState: handler.getState,
    fetch: handler.fetch,
    close: () => {
      server.close();
      return handler.close();
    },
  };
}
