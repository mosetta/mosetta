import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import esbuild from 'esbuild';
import { fileURLToPath } from 'node:url';
import { startDevBuilder } from '../../../cli/src/devBuilder.mjs';

// revision rules and key grammar come from the PACKAGE (one source per repo), not duplicated here;
// node does not import TS directly — bundle on the fly, like the rest of the tests
const policySrc = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..', 'content', 'src', 'policy.ts');
const bundled = await esbuild.build({
  entryPoints: [policySrc], bundle: true, format: 'esm', platform: 'neutral',
  target: 'es2022', write: false, logLevel: 'silent',
});
const { publishedKeysFrom, statusOf, IMMUTABLE } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);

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
 * pairing), legacy published endpoints and the S3 form of the content store (publication markers
 * via listing, documents by source keys, config.json — this is how the runner and the projected
 * router strategy read content). WRITES and revision rules are deliberately NOT implemented:
 * that surface has one real implementation — the worker's content channel (`devContent.ts`) —
 * and tests that need it start the real dev (`startDev`), not a stand-in.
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

export async function startStaticProvider({ root, port, contentRoot, fileSystem, engine, frameworkDir, onRebuild }) {
  const builder = await startDevBuilder({ root, quiet: true, fileSystem, engine, frameworkDir, onRebuild });
  const sourceRoot = contentRoot || root;

  // READS of the content zone: published pages and the runtime config. Writes and revision
  // rules do NOT move here — that is the real worker content channel's job.
  const readJson = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  };
  const pageEntities = () => {
    const dir = path.join(sourceRoot, 'pages');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => {
        const meta = readJson(path.join(dir, e.name, 'page.json'));
        const doc = meta && typeof meta.live === 'number'
          ? readJson(path.join(dir, e.name, 'versions', `${meta.live}.json`))
          : null;
        return { name: e.name, meta, doc };
      });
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

  const server = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const send = (code, headers, body) => { res.writeHead(code, { ...CORS, ...headers }); res.end(body); };
    if (req.method === 'OPTIONS') return send(204, {}, '');

    // S3 form of the content store: the runner reads config.json; the projected router strategy
    // reads publication markers via listing and documents (including preview drafts) by source
    // keys. Writes and revision rules still do NOT move here.
    if (p.startsWith('/__mosetta_s3__/content/')) {
      const rest = p.slice('/__mosetta_s3__/content/'.length);
      const query = new URL(req.url, 'http://localhost').searchParams;
      if (!rest || rest.endsWith('/') || query.has('prefix')) {
        const prefix = query.get('prefix') ?? rest;
        const contents = publishedKeysFrom(pageEntities())
          .map((bare) => `pages/published/${bare}`)
          .filter((key) => key.startsWith(prefix))
          .map((key) => ({ Key: key, Size: 0, ETag: `"${key}"` }));
        return send(200, { 'Content-Type': CTYPES['.json'] },
          JSON.stringify({ Name: 'content', Prefix: prefix, IsTruncated: false, Contents: contents }));
      }
      if (rest === 'config.json') {
        const cfg = readJson(path.join(root, 'config.json'));
        return cfg ? send(200, { 'Content-Type': CTYPES['.json'] }, JSON.stringify(cfg)) : send(404, { 'Content-Type': 'text/plain' }, 'no app config');
      }
      const version = /^pages\/([a-z][A-Za-z0-9]*)\/versions\/([1-9][0-9]*)\.json$/.exec(rest);
      if (version) {
        const doc = readJson(path.join(sourceRoot, 'pages', version[1], 'versions', `${version[2]}.json`));
        return doc ? send(200, { 'Content-Type': CTYPES['.json'] }, JSON.stringify(doc)) : send(404, { 'Content-Type': 'text/plain' }, 'NoSuchKey');
      }
      // a page's record (its live revision) and its drafts, by their source keys
      const own = /^pages\/([a-z][A-Za-z0-9]*)\/(page\.json|drafts\/[a-z0-9][a-z0-9-]{5,63}\.json)$/.exec(rest);
      if (own) {
        const doc = readJson(path.join(sourceRoot, 'pages', own[1], ...own[2].split('/')));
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
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ...CORS, ETag: etag });
      return res.end();
    }
    return send(200, headers, file);
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    server,
    watcher: builder.watcher,
    origin: `http://127.0.0.1:${port}`,
    getState: builder.getState,
    close: () => {
      server.close();
      return builder.close();
    },
  };
}
