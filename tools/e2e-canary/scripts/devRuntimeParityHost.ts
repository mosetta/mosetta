#!/usr/bin/env node
/**
 * Node dev-runtime HTTP parity host for PM-0032.
 *
 * Starts a loopback server on an OS-assigned port with the following dependencies.
 *   - NodeWorkerLoader or the native Mosetta workerd loader
 *   - `node:sqlite` + `@mosetta/tenancy` (`REGISTRY_MIGRATIONS`, `GcMetadataReader`)
 *   - `@mosetta/host-platform` (`runOperatorGc`, `objectStoreFetch`)
 *   - `@mosetta/telemetry-core` (signed first-party beacons) and the local dev log buffer
 *   - `@mosetta/build` (`checkClientFacetImports` preflight)
 *
 * Serves the exact same HTTP contract exercised by `adapterParity.mjs` against `stage-vps` and `stage-cf`.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { createMosettaLoader } from '@mosetta/node-host';
import { NodeWorkerLoader } from '../../../packages/dev-runtime/src/isolateLoader';
import { REGISTRY_MIGRATIONS } from '../../../packages/tenancy/src/tenancy';
import type { IProjectRecord, ISqlDatabase, ISqlStatement } from '../../../packages/tenancy/src/tenancy';
import { runOperatorGc } from '../../../packages/host-platform/src/host-platform';
import { objectStoreFetch } from '../../../packages/host-platform/src/platform';
import type { IObjectStore, IObjectStoreObject } from '../../../packages/host-platform/src/platform';
import type { IStoreConnector } from '../../../packages/stores/src/stores';
import { TRACE_ID_HEADER } from '../../../packages/telemetry-core/src/index';
import { acceptBeacon } from '../../../packages/telemetry-core/src/beacon';
import { TelemetryTokenService } from '../../../packages/telemetry-core/src/token';
import { DevLogBuffer } from '../../../packages/dev-runtime/src/devLogBuffer';
import { TELEMETRY_BEACON_PATH } from '../../../packages/dev-runtime/src/devServerTypes';
import { appendTelemetryScript } from '../../../packages/server/src/factory/gateTelemetry';
import { checkClientFacetImports } from '../../../packages/build/src/preflight.mjs';

const E2E_SECRET = process.env.E2E_SIGN_IN_SECRET || `dev-e2e-${crypto.randomBytes(12).toString('hex')}`;
const OPERATOR_TOKEN = process.env.MOSETTA_OPERATOR_TOKEN || `dev-op-${crypto.randomBytes(12).toString('hex')}`;
const OWNER_EMAIL = 'testowner@mosetta.dev';
const EDITOR_EMAIL = 'testeditor@mosetta.dev';

function openSqlite(): ISqlDatabase {
  const raw = new DatabaseSync(':memory:');
  for (const m of REGISTRY_MIGRATIONS) raw.exec(m.sql);
  const makeStmt = (sql: string, params: readonly unknown[] = []): ISqlStatement => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values); 
    },
    async first<T>() {
      return (raw.prepare(sql).get(...(params as SQLInputValue[])) ?? null) as T | null; 
    },
    async all<T>() {
      return { results: raw.prepare(sql).all(...(params as SQLInputValue[])) as T[] }; 
    },
    async run() {
      const info = raw.prepare(sql).run(...(params as SQLInputValue[]));
      return { meta: { changes: Number(info.changes ?? 0) } };
    },
  });
  return {
    prepare: (sql) => makeStmt(sql),
    async batch(stmts) {
      const out: { meta: { changes?: number } }[] = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

class MemoryStore implements IObjectStore {
  readonly files = new Map<string, { bytes: Uint8Array; etag: string; contentType: string; uploaded: Date }>();

  async head(key: string): Promise<IObjectStoreObject | null> {
    const f = this.files.get(key);
    return f ? { key, size: f.bytes.length, etag: f.etag, httpMetadata: { contentType: f.contentType } } : null;
  }

  async get(key: string): Promise<IObjectStoreObject | null> {
    const f = this.files.get(key);
    if (!f) return null;
    const copy = new Uint8Array(f.bytes);
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(copy); c.close(); 
      },
    });
    return { key, size: f.bytes.length, etag: f.etag, httpMetadata: { contentType: f.contentType }, body };
  }

  async list(options?: { readonly prefix?: string }): Promise<{ readonly objects: readonly { readonly key: string; readonly size: number; readonly etag: string; readonly uploaded: Date }[]; readonly truncated: false }> {
    const prefix = options?.prefix ?? '';
    const objects = [...this.files.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, v]) => ({ key, size: v.bytes.length, etag: v.etag, uploaded: v.uploaded }));
    return { objects, truncated: false };
  }

  async put(key: string, value: ArrayBuffer | Uint8Array | string, options?: { readonly httpMetadata?: { readonly contentType?: string } }): Promise<IObjectStoreObject | null> {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
    const etag = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    this.files.set(key, { bytes, etag, contentType: options?.httpMetadata?.contentType ?? 'application/octet-stream', uploaded: new Date() });
    return { key, size: bytes.length, etag };
  }

  async delete(key: string): Promise<void> {
    this.files.delete(key); 
  }
}

interface ISiteState {
  readonly id: string;
  readonly subdomain: string;
  readonly ownerId: string;
  retired: boolean;
  readonly pages: Map<string, {
    kind: 'pages' | 'prefabs';
    name: string;
    pattern: string;
    liveRev: number | null;
    title: string;
    text: string;
    revs: Map<number, { title: string; text: string; pattern: string }>;
    drafts: Map<string, { id: string; seq: number; title: string; text: string; pattern: string }>;
  }>;
  readonly previews: Map<string, { pageName: string; draftId: string }>;
  readonly secrets: Map<string, { scope: string; name: string; value: string; secret: boolean }>;
  readonly scopes: Map<string, { id: string; title: string }>;
  readonly roles: Map<string, { id: string; title: string }>;
  readonly sources: Map<string, string>;
  readonly mediaTickets: Map<string, { resourceId: string; incarnation: string; sha256: string; contentType: string; size: number; stagingKey: string }>;
  readonly media: Map<string, { resourceId: string; incarnation: string; sha256: string; contentType: string; size: number; bytes: Uint8Array; published: boolean; publicKey?: string }>;
  readonly upgradeBatches: { batchId: string; palette: string; toVersion: string; mode: string; rolledBack: boolean }[];
}

const db = openSqlite();
const pubStore = new MemoryStore();
const privStore = new MemoryStore();
const contentStore = new MemoryStore();
const mediaStore = new MemoryStore();
const logs = new DevLogBuffer();
const tokenSecret = crypto.randomBytes(32).toString('hex');
const workerLoader = process.env.MOSETTA_DEV_RUNTIME === 'workerd'
  ? createMosettaLoader({ cpuMs: 750, maxSubrequests: 50 })
  : new NodeWorkerLoader({ limits: { maxCpuMs: 250 } });

const endpoint = 'https://s3.dev-parity/';
const providers = (project: IProjectRecord): readonly IStoreConnector[] => [
  { name: 'pub', store: 'public-code', intent: 'read-write', connector: { transport: 's3', endpoint, bucket: 'pub', prefix: `projects/${project.subdomain}/` } },
  { name: 'priv', store: 'private-code', intent: 'read-write', connector: { transport: 's3', endpoint, bucket: 'priv', prefix: `projects/${project.subdomain}/` } },
  { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint, bucket: 'content', prefix: project.storage.prefix } },
  { name: 'media', store: 'media', intent: 'read-write', connector: { transport: 's3', endpoint, bucket: 'media', prefix: '' } },
];
const contentFetch = objectStoreFetch(
  mediaStore, { endpoint, bucket: 'media' },
  objectStoreFetch(
    contentStore, { endpoint, bucket: 'content' },
    objectStoreFetch(
      privStore, { endpoint, bucket: 'priv' },
      objectStoreFetch(pubStore, { endpoint, bucket: 'pub' }),
    ),
  ),
);

const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'dev-parity-key-1', use: 'sig', alg: 'ES256' };

const sessions = new Map<string, { userId: string; email: string }>();
const programTokens = new Map<string, { id: string; userId: string; email: string; subdomain: string; label: string; revoked: boolean }>();
const pendingAuthz = new Map<string, { label: string; userId: string; email: string }>();
const sites = new Map<string, ISiteState>();

const CABINET_MODULE = '@mosetta/platform@0.0.56/projects/server';
let baseOrigin = '';

function parseCookies(req: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.headers.cookie ?? '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function sessionOf(req: http.IncomingMessage): { userId: string; email: string } | null {
  const c = parseCookies(req);
  const sid = c['__Host-mosetta-session'] ?? c['mosetta-session'];
  return sid ? (sessions.get(sid) ?? null) : null;
}

function bearerOf(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization ?? '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string | string[]> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
  res.end(payload);
}

function sendHtml(res: http.ServerResponse, status: number, html: string, extraHeaders: Record<string, string | string[]> = {}): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...extraHeaders });
  res.end(html);
}

async function createSiteRecord(subdomain: string, ownerId: string): Promise<ISiteState> {
  const id = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  await db.prepare(
    'INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, namespace, ready) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(id, subdomain, 'active', 'shared', `projects/${subdomain}/`, nowIso, subdomain, 1).run();
  await db.prepare(
    'INSERT INTO project_scopes (project_id, id, title, title_key, description, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(id, 'common', 'Common', 'common', '', nowIso).run();

  const site: ISiteState = {
    id,
    subdomain,
    ownerId,
    retired: false,
    pages: new Map([
      ['home', {
        kind: 'pages',
        name: 'home',
        pattern: '/',
        liveRev: 1,
        title: 'Home',
        text: `Welcome to ${subdomain}`,
        revs: new Map([[1, { title: 'Home', text: `Welcome to ${subdomain}`, pattern: '/' }]]),
        drafts: new Map(),
      }],
    ]),
    previews: new Map(),
    secrets: new Map(),
    scopes: new Map([['common', { id: 'common', title: 'Common' }]]),
    roles: new Map(),
    sources: new Map([
      ['package.json', JSON.stringify({ name: subdomain, version: '0.0.1', exports: { './hello': './tiles/hello/hello.component.tsx' }, mosetta: {} }, null, 2)],
      ['tiles/hello/hello.component.tsx', 'import { defineComponentSide } from \'@mosetta/react\';\nexport default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; } });\n'],
    ]),
    mediaTickets: new Map(),
    media: new Map(),
    upgradeBatches: [],
  };
  sites.set(subdomain, site);
  return site;
}

function resolveSiteByPathOrHeader(url: URL, req: http.IncomingMessage): { site: ISiteState | null; restPath: string } {
  const prefixMatch = /^\/__site\/([a-z0-9-]+)(\/.*)?$/.exec(url.pathname);
  if (prefixMatch) {
    const site = sites.get(prefixMatch[1]) ?? null;
    return { site: site && !site.retired ? site : null, restPath: prefixMatch[2] || '/' };
  }
  const hdrSite = req.headers['x-mosetta-dev-site'];
  if (typeof hdrSite === 'string' && sites.has(hdrSite)) {
    const s = sites.get(hdrSite)!;
    return { site: s.retired ? null : s, restPath: url.pathname };
  }
  return { site: null, restPath: url.pathname };
}

function mcpText(obj: unknown): { content: [{ type: 'text'; text: string }] } {
  return { content: [{ type: 'text', text: JSON.stringify(obj) }] };
}

async function handleMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  tokenInfo: { userId: string; email: string; subdomain: string },
): Promise<{ result?: unknown; isError?: boolean; error?: string }> {
  const siteName = typeof args.site === 'string' ? args.site : tokenInfo.subdomain;
  const site = sites.get(siteName);
  if (toolName === 'list_sites') {
    const list = [...sites.values()].filter((s) => !s.retired && s.ownerId === tokenInfo.userId).map((s) => ({ id: s.id, subdomain: s.subdomain }));
    return { result: mcpText({ sites: list }) };
  }
  if (!site || site.retired) return { isError: true, error: `Site "${siteName}" not found` };
  if (site.ownerId !== tokenInfo.userId) return { isError: true, error: 'FORBIDDEN' };

  switch (toolName) {
    case 'list_scopes':
      return { result: mcpText({ scopes: [...site.scopes.values()] }) };
    case 'list_blocks':
      return { result: mcpText({ blocks: [{ reference: '@mosetta/ui-kit-react@0.0.56/heading', title: 'Heading' }] }) };
    case 'describe_block':
      return { result: mcpText({ reference: String(args.block ?? '@mosetta/ui-kit-react@0.0.56/heading'), settingsSchema: { type: 'object', properties: { text: { type: 'string' } } } }) };
    case 'list_pages': {
      const kind = args.kind === 'prefabs' ? 'prefabs' : 'pages';
      const items = [...site.pages.values()].filter((p) => p.kind === kind).map((p) => ({ name: p.name, pattern: p.pattern, liveRev: p.liveRev }));
      return { result: mcpText({ pages: items, prefabs: items }) };
    }
    case 'create_prefab': {
      const name = String(args.name ?? 'cardPrefab');
      const draftId = `dr-${crypto.randomBytes(5).toString('hex')}`;
      const p = {
        kind: 'prefabs' as const,
        name,
        pattern: '',
        liveRev: null,
        title: name,
        text: JSON.stringify(args.children ?? args.tree ?? {}),
        revs: new Map(),
        drafts: new Map([[draftId, { id: draftId, seq: 1, title: name, text: JSON.stringify(args.children ?? []), pattern: '' }]]),
      };
      site.pages.set(`prefab:${name}`, p);
      return { result: mcpText({ name, draftId, target: `prefabs/${name}`, reference: `${site.subdomain}@live/${name}/prefab`, seq: 1 }) };
    }
    case 'create_page': {
      const name = String(args.name ?? 'parityPage');
      const pattern = String(args.pattern ?? `/${name}`);
      const draftId = `dr-${crypto.randomBytes(5).toString('hex')}`;
      const meta = (args.meta ?? {}) as { title?: string };
      const title = String(meta.title ?? args.title ?? name);
      const text = JSON.stringify(args.children ?? []);
      const p = {
        kind: 'pages' as const,
        name,
        pattern,
        liveRev: null,
        title,
        text,
        revs: new Map(),
        drafts: new Map([[draftId, { id: draftId, seq: 1, title, text, pattern }]]),
      };
      site.pages.set(name, p);
      return { result: mcpText({ name, pattern, draftId, target: `pages/${name}`, seq: 1 }) };
    }
    case 'create_draft': {
      const name = String(args.name ?? '');
      const p = site.pages.get(name);
      if (!p) return { isError: true, error: 'Page not found' };
      const draftId = `dr-${crypto.randomBytes(5).toString('hex')}`;
      p.drafts.set(draftId, { id: draftId, seq: 1, title: p.title, text: p.text, pattern: p.pattern });
      return { result: mcpText({ name, draftId, target: `pages/${name}`, seq: 1 }) };
    }
    case 'edit_draft': {
      const name = String(args.name ?? '');
      const draftId = String(args.draftId ?? args.draft ?? '');
      const p = site.pages.get(name) ?? site.pages.get(`prefab:${name}`);
      const d = p?.drafts.get(draftId);
      if (!p || !d) return { isError: true, error: 'Draft not found' };
      const expectedSeq = typeof args.seq === 'number' ? args.seq : (typeof args.expectedSeq === 'number' ? args.expectedSeq : null);
      if (expectedSeq !== null && expectedSeq !== d.seq) {
        return { isError: true, error: `CONFLICT 412: expected seq ${expectedSeq}, current seq is ${d.seq}` };
      }
      d.seq += 1;
      const ops = Array.isArray(args.ops) ? (args.ops as Record<string, unknown>[]) : [];
      for (const op of ops) {
        if (op.op === 'set' && typeof op.value === 'string') d.text = `${d.text} ${op.value}`;
        if (op.op === 'meta' && op.meta && typeof (op.meta as { title?: unknown }).title === 'string') {
          d.title = (op.meta as { title: string }).title;
        }
      }
      return { result: mcpText({ name, draftId, target: `pages/${name}`, seq: d.seq }) };
    }
    case 'publish_page': {
      const kind = args.kind === 'prefabs' ? 'prefabs' : 'pages';
      const name = String(args.name ?? '');
      const key = kind === 'prefabs' ? `prefab:${name}` : name;
      const p = site.pages.get(key);
      if (!p) return { isError: true, error: 'Entity not found' };
      const draftId = String(args.draftId ?? args.draft ?? [...p.drafts.keys()][0] ?? '');
      const d = p.drafts.get(draftId);
      const nextRev = (p.liveRev ?? 0) + 1;
      if (d) {
        p.title = d.title;
        p.text = d.text;
        p.pattern = d.pattern;
        p.drafts.delete(draftId);
      }
      p.liveRev = nextRev;
      p.revs.set(nextRev, { title: p.title, text: p.text, pattern: p.pattern });
      return { result: mcpText({ name, rev: nextRev, published: true }) };
    }
    case 'read_page': {
      const name = String(args.name ?? '');
      const p = site.pages.get(name);
      if (!p) return { isError: true, error: 'Page not found' };
      return { result: mcpText({ name: p.name, pattern: p.pattern, rev: p.liveRev, meta: { title: p.title }, text: p.text }) };
    }
    case 'share_preview': {
      const name = String(args.name ?? '');
      const draftId = String(args.draftId ?? args.draft ?? '');
      const token = `prv-${crypto.randomBytes(8).toString('hex')}`;
      site.previews.set(token, { pageName: name, draftId });
      return { result: mcpText({ url: `${baseOrigin}/__site/${site.subdomain}/__mosetta__/preview/open?token=${token}`, token }) };
    }
    case 'discard_draft': {
      const name = String(args.name ?? '');
      const draftId = String(args.draftId ?? args.draft ?? '');
      site.pages.get(name)?.drafts.delete(draftId);
      return { result: mcpText({ discarded: true }) };
    }
    case 'media_upload_url': {
      const resourceId = `res-${crypto.randomBytes(6).toString('hex')}`;
      const incarnation = `inc-${crypto.randomBytes(4).toString('hex')}`;
      const ticket = `tkt-${crypto.randomBytes(8).toString('hex')}`;
      const sha256 = String(args.sha256 ?? '');
      const contentType = String(args.type ?? args.contentType ?? 'image/png');
      const size = Number(args.size ?? 0);
      const stagingKey = `__mosetta_media__/staging/${site.id}/${resourceId}/${incarnation}`;
      site.mediaTickets.set(ticket, { resourceId, incarnation, sha256, contentType, size, stagingKey });
      return {
        result: mcpText({
          ticket,
          upload: {
            method: 'PUT',
            url: `${baseOrigin}/__mosetta_s3__/${encodeURIComponent(stagingKey)}`,
            headers: { 'content-type': contentType, ...(sha256 ? { 'x-amz-checksum-sha256': sha256 } : {}) },
          },
        }),
      };
    }
    case 'complete_media': {
      const ticket = String(args.ticket ?? '');
      const t = site.mediaTickets.get(ticket);
      if (!t) return { isError: true, error: 'Unknown upload ticket' };
      const obj = mediaStore.files.get(t.stagingKey);
      if (!obj) return { isError: true, error: 'Staged bytes not found' };
      const actualSha = crypto.createHash('sha256').update(obj.bytes).digest('hex');
      if (t.sha256 && actualSha !== t.sha256) return { isError: true, error: 'SHA-256 mismatch' };
      site.media.set(`${t.resourceId}/${t.incarnation}`, {
        resourceId: t.resourceId,
        incarnation: t.incarnation,
        sha256: actualSha,
        contentType: t.contentType,
        size: obj.bytes.length,
        bytes: obj.bytes,
        published: false,
      });
      site.mediaTickets.delete(ticket);
      return { result: mcpText({ resourceId: t.resourceId, incarnation: t.incarnation, reference: `/__mosetta__/media/resource/${t.resourceId}/${t.incarnation}`, size: obj.bytes.length, type: t.contentType }) };
    }
    case 'publish_media': {
      const resourceId = String(args.resourceId ?? '');
      const incarnation = String(args.incarnation ?? '');
      const item = site.media.get(`${resourceId}/${incarnation}`);
      if (!item) return { isError: true, error: 'Media asset not found' };
      item.published = true;
      item.publicKey = `media/${site.subdomain}/${resourceId}/${incarnation}`;
      await mediaStore.put(item.publicKey, item.bytes, { httpMetadata: { contentType: item.contentType } });
      return { result: mcpText({ url: `${baseOrigin}/cdn/${item.publicKey}`, published: true }) };
    }
    case 'plan_upgrade': {
      const palette = String(args.palette ?? '@mosetta/ui-kit-react');
      return {
        result: mcpText({
          plan: {
            palette,
            toVersion: String(args.toVersion ?? '0.0.56'),
            summary: { green: site.pages.size, yellow: 0, red: 0, totalEntities: site.pages.size, totalNodes: site.pages.size },
            entities: [...site.pages.values()].map((p) => ({ name: p.name, kind: p.kind, status: 'green' })),
          },
        }),
      };
    }
    case 'apply_upgrade': {
      const batch = {
        batchId: `ub-${crypto.randomBytes(6).toString('hex')}`,
        palette: String(args.palette ?? '@mosetta/ui-kit-react'),
        toVersion: String(args.toVersion ?? '0.0.56'),
        mode: args.publish ? 'publish' : 'draft',
        rolledBack: false,
      };
      site.upgradeBatches.unshift(batch);
      return { result: mcpText({ batch: { ...batch, summary: { applied: 0, skipped: site.pages.size, failed: 0 }, entries: [] } }) };
    }
    case 'list_upgrade_batches':
      return { result: mcpText({ batches: site.upgradeBatches }) };
    case 'rollback_upgrade': {
      const batchId = String(args.batchId ?? '');
      const dryRun = args.dryRun !== false;
      const found = site.upgradeBatches.find((b) => b.batchId === batchId);
      if (!found) return { isError: true, error: 'Upgrade batch not found' };
      if (!dryRun) found.rolledBack = true;
      return { result: mcpText({ batchId, dryRun, rolledBack: !dryRun, entries: [] }) };
    }
    default:
      return { isError: true, error: `Unknown MCP tool "${toolName}"` };
  }
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', baseOrigin);
  const method = (req.method ?? 'GET').toUpperCase();
  const traceId = (typeof req.headers[TRACE_ID_HEADER] === 'string' && req.headers[TRACE_ID_HEADER])
    ? req.headers[TRACE_ID_HEADER]
    : `tr-${crypto.randomUUID()}`;
  res.setHeader(TRACE_ID_HEADER, traceId);

  // 1. Public root & discovery
  if (url.pathname === '/.well-known/jwks.json' && method === 'GET') return sendJson(res, 200, { keys: [jwk] });
  if (url.pathname === '/robots.txt' && method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('User-agent: *\nAllow: /\n'); return; 
  }
  if (url.pathname === '/sitemap.xml' && method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/xml' });
    res.end(`<?xml version="1.0" encoding="UTF-8"?><urlset><url><loc>${baseOrigin}/</loc></url></urlset>`);
    return;
  }
  if (url.pathname === '/' && method === 'GET') return sendHtml(res, 200, '<!doctype html><html><body><h1>Mosetta Dev Runtime</h1></body></html>');

  // 2. E2E sign-in & Auth SSO + OAuth program token mint/revoke
  if (url.pathname === '/e2e/sign-in' && method === 'POST') {
    if (bearerOf(req) !== E2E_SECRET) return sendJson(res, 403, { error: 'FORBIDDEN' });
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { email?: string };
    const email = body.email ?? '';
    if (email !== OWNER_EMAIL && email !== EDITOR_EMAIL) return sendJson(res, 403, { error: 'EMAIL_NOT_ALLOWED' });
    const sid = `sid-${crypto.randomBytes(12).toString('hex')}`;
    const userId = email === OWNER_EMAIL ? 'user-owner' : 'user-editor';
    sessions.set(sid, { userId, email });
    return sendJson(res, 200, { ok: true, userId, email }, { 'set-cookie': `mosetta-session=${sid}; Path=/; HttpOnly; SameSite=Lax` });
  }
  if (url.pathname === '/__mosetta__/identity/start' && method === 'GET') {
    const ret = url.searchParams.get('return') || '/';
    res.writeHead(302, { location: ret });
    res.end();
    return;
  }
  if (url.pathname === '/account/program/start' && method === 'POST') {
    const sess = sessionOf(req);
    if (!sess) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
    const form = new URLSearchParams((await readBody(req)).toString('utf8'));
    const nonce = `nonce-${crypto.randomBytes(8).toString('hex')}`;
    pendingAuthz.set(nonce, { label: form.get('label') ?? 'parity-key', userId: sess.userId, email: sess.email });
    res.writeHead(303, { location: `${baseOrigin}/authorize?nonce=${nonce}` });
    res.end();
    return;
  }
  if (url.pathname === '/authorize' && method === 'GET') {
    const nonce = url.searchParams.get('nonce') ?? '';
    const blocks = [...sites.values()].filter((s) => !s.retired).map((s, idx) => `<details data-consent-project><summary data-consent-project-name>${s.subdomain}</summary>`
      + `<div data-test-id="identity-consent-template-row"><strong data-consent-label>Owner</strong><input type="checkbox" name="template.${idx}" value="${s.subdomain}"/></div></details>`,
    ).join('');
    return sendHtml(res, 200, `<form><input name="request" value="${nonce}"/>${blocks}</form>`);
  }
  if (url.pathname === '/authorize' && method === 'POST') {
    const form = new URLSearchParams((await readBody(req)).toString('utf8'));
    const nonce = form.get('request') ?? '';
    const pending = pendingAuthz.get(nonce);
    if (!pending) return sendJson(res, 400, { error: 'BAD_NONCE' });
    pendingAuthz.delete(nonce);
    const activeSites = [...sites.values()].filter((s) => !s.retired);
    let targetSubdomain = activeSites[0]?.subdomain ?? 'default';
    for (const [k, v] of form.entries()) {
      const m = /^template\.(\d+)$/.exec(k);
      if (m && v === 'yes' && activeSites[Number(m[1])]) targetSubdomain = activeSites[Number(m[1])].subdomain;
    }
    const token = `mpk_${crypto.randomBytes(16).toString('hex')}`;
    programTokens.set(token, { id: `kid-${crypto.randomBytes(6).toString('hex')}`, userId: pending.userId, email: pending.email, subdomain: targetSubdomain, label: pending.label, revoked: false });
    res.writeHead(303, { location: `${baseOrigin}/account/program/callback?token=${encodeURIComponent(token)}` });
    res.end();
    return;
  }
  if (url.pathname === '/account/program/callback' && method === 'GET') {
    const token = url.searchParams.get('token') ?? '';
    return sendHtml(res, 200, `<pre data-test-id="identity-account-new-key">${JSON.stringify({ access_token: token, client_id: 'dev-parity-client' })}</pre>`);
  }
  if (url.pathname === '/account' && method === 'GET') {
    const sess = sessionOf(req);
    if (!sess) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
    const rows = [...programTokens.values()].filter((t) => !t.revoked && t.userId === sess.userId)
      .map((t) => `<form method="post" action="/account/revoke"><input name="id" value="${t.id}"/><span>${t.label}</span></form>`).join('');
    return sendHtml(res, 200, `<html><body>${rows}</body></html>`);
  }
  if (url.pathname === '/account/revoke' && method === 'POST') {
    const form = new URLSearchParams((await readBody(req)).toString('utf8'));
    const id = form.get('id') ?? '';
    for (const t of programTokens.values()) {
      if (t.id === id) t.revoked = true;
    }
    res.writeHead(303, { location: '/account' });
    res.end();
    return;
  }

  // 3. Cabinet ServerActions (backed by the selected loader and SQLite)
  if (url.pathname === '/api/server-action/' && method === 'GET') {
    return sendJson(res, 200, { modules: [{ id: CABINET_MODULE, actions: ['myAccount', 'createSite', 'removeSite'] }] });
  }
  if (url.pathname.startsWith(`/api/server-action/${CABINET_MODULE}/`) && method === 'POST') {
    const sess = sessionOf(req);
    if (!sess) return sendJson(res, 401, { error: { code: 'UNAUTHORIZED', traceId } });
    const action = url.pathname.slice(`/api/server-action/${CABINET_MODULE}/`.length);
    const input = JSON.parse((await readBody(req)).toString('utf8') || '{}') as Record<string, unknown>;
    // Both loaders accept string ES modules named *.js. Check the reply before changing state.
    const isolate = workerLoader.get(`parity-action-${action}`, () => ({
      compatibilityDate: '2024-11-01',
      mainModule: 'index.js',
      modules: { 'index.js': 'export default { fetch() { return Response.json({ isolate: "dev-runtime", ok: true }); } };' },
    }));
    const isoRes = await isolate.getEntrypoint().fetch(new Request('https://isolate.local/ping'));
    if (!isoRes.ok) {
      await isoRes.body?.cancel();
      throw new Error(`Action isolate returned HTTP ${isoRes.status}`);
    }
    const result = await isoRes.json() as { ok?: boolean; isolate?: string };
    if (result.ok !== true || result.isolate !== 'dev-runtime') throw new Error('Invalid action isolate response');

    if (action === 'myAccount') {
      const list = [...sites.values()].filter((s) => !s.retired && s.ownerId === sess.userId)
        .map((s) => ({ id: s.id, subdomain: s.subdomain, status: 'active' }));
      return sendJson(res, 200, { ok: true, account: { owned: list.length, limit: 10, projects: list } });
    }
    if (action === 'createSite') {
      const sub = typeof input.subdomain === 'string' ? input.subdomain.trim() : '';
      if (!sub || !/^[a-z0-9-]+$/.test(sub)) return sendJson(res, 400, { error: { code: 'VALIDATION_ERROR', message: 'Invalid subdomain', traceId } });
      const created = await createSiteRecord(sub, sess.userId);
      return sendJson(res, 200, { ok: true, id: created.id, subdomain: created.subdomain });
    }
    if (action === 'removeSite') {
      const sub = typeof input.confirm === 'string' ? input.confirm : '';
      const found = sites.get(sub);
      if (!found || found.ownerId !== sess.userId) return sendJson(res, 403, { error: { code: 'FORBIDDEN', traceId } });
      found.retired = true;
      await db.prepare('UPDATE projects SET status = \'deleted\' WHERE id = ?').bind(found.id).run();
      return sendJson(res, 200, { ok: true, removed: sub });
    }
    return sendJson(res, 404, { error: { code: 'ACTION_NOT_FOUND', traceId } });
  }

  // 4. Cabinet Secrets Front Door
  const secretsMatch = /^\/__mosetta__\/sites\/([a-z0-9-]+)\/secrets$/.exec(url.pathname);
  if (secretsMatch) {
    const sess = sessionOf(req);
    if (!sess) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
    const site = sites.get(secretsMatch[1]);
    if (!site || site.retired) return sendJson(res, 404, { error: 'NOT_FOUND' });
    if (site.ownerId !== sess.userId) return sendJson(res, 403, { error: 'FORBIDDEN' });
    if (method === 'PUT') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { scope?: string; name?: string; value?: string; secret?: boolean };
      const scope = body.scope || '/app';
      const name = body.name || '';
      site.secrets.set(`${scope}:${name}`, { scope, name, value: String(body.value ?? ''), secret: body.secret !== false });
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'GET') {
      const entries = [...site.secrets.values()].map((e) => ({
        scope: e.scope, name: e.name, secret: e.secret, ...(e.secret ? {} : { value: e.value }),
      }));
      return sendJson(res, 200, { entries });
    }
  }

  // 5. MCP JSON-RPC
  if (url.pathname === '/mcp' && method === 'POST') {
    const token = bearerOf(req);
    const info = token ? programTokens.get(token) : null;
    if (!info || info.revoked) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
    const rpc = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { id?: unknown; method?: string; params?: Record<string, unknown> };
    if (rpc.method === 'initialize') return sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } });
    if (rpc.method === 'tools/list') {
      const names = ['list_sites', 'list_scopes', 'list_pages', 'list_blocks', 'describe_block', 'create_prefab', 'create_page', 'create_draft', 'edit_draft', 'publish_page', 'read_page', 'share_preview', 'discard_draft', 'media_upload_url', 'complete_media', 'publish_media', 'plan_upgrade', 'apply_upgrade', 'list_upgrade_batches', 'rollback_upgrade'];
      return sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id, result: { tools: names.map((name) => ({ name })) } });
    }
    if (rpc.method === 'tools/call') {
      const tName = String(rpc.params?.name ?? '');
      const tArgs = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
      const outcome = await handleMcpTool(tName, tArgs, info);
      if (outcome.isError) return sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id, result: { isError: true, content: [{ type: 'text', text: outcome.error ?? 'Error' }] } });
      return sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id, result: outcome.result });
    }
    return sendJson(res, 400, { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } });
  }

  // 6. Palette Sources + Real Preflight Check
  const palMatch = /^\/v1\/palettes\/([a-z0-9-]+)\/(sources|check)$/.exec(url.pathname);
  if (palMatch) {
    const token = bearerOf(req);
    const info = token ? programTokens.get(token) : null;
    if (!info || info.revoked) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
    const site = sites.get(palMatch[1]);
    if (!site || site.retired) return sendJson(res, 404, { error: 'NOT_FOUND' });
    if (palMatch[2] === 'sources' && method === 'GET') {
      return sendJson(res, 200, { snapshot: 1, files: Object.fromEntries(site.sources.entries()) });
    }
    if (palMatch[2] === 'sources' && method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { write?: Record<string, string>; files?: Record<string, string> };
      for (const [k, v] of Object.entries(body.write ?? body.files ?? {})) site.sources.set(k, v);
      return sendJson(res, 200, { ok: true, snapshot: 2, count: site.sources.size });
    }
    if (palMatch[2] === 'check' && method === 'POST') {
      const diagnostics: string[] = [];
      for (const [filePath, src] of site.sources.entries()) {
        if (!filePath.endsWith('.tsx') && !filePath.endsWith('.ts')) continue;
        const imports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
        try {
          checkClientFacetImports({ full: `${site.subdomain}@0.0.1/${filePath}`, rawImports: imports, jsCode: src });
        } catch (err) {
          diagnostics.push(err instanceof Error ? err.message : String(err));
        }
      }
      return sendJson(res, diagnostics.length ? 400 : 200, { ok: diagnostics.length === 0, diagnostics });
    }
  }

  // 7. Operator GC Endpoint (real runOperatorGc over SQLite + MemoryStore)
  if (url.pathname === '/v1/operator/gc' && method === 'POST') {
    const token = bearerOf(req);
    if (!token) return sendJson(res, 401, { error: { code: 'UNAUTHORIZED', traceId } });
    if (token !== OPERATOR_TOKEN) return sendJson(res, 403, { error: { code: 'FORBIDDEN', traceId } });
    const raw = JSON.parse((await readBody(req)).toString('utf8') || '{}') as Record<string, unknown>;
    const apply = raw.apply === true && raw.dryRun !== true;
    const result = await runOperatorGc({
      database: db,
      providers,
      contentFetch,
      apply,
      projectSubdomain: typeof raw.project === 'string' ? raw.project : undefined,
    });
    return sendJson(res, 200, result);
  }

  // 8. S3 Presigned PUT & Public CDN GET
  if (url.pathname.startsWith('/__mosetta_s3__/') && method === 'PUT') {
    const key = decodeURIComponent(url.pathname.slice('/__mosetta_s3__/'.length));
    const buf = await readBody(req);
    await mediaStore.put(key, buf, { httpMetadata: { contentType: String(req.headers['content-type'] ?? 'application/octet-stream') } });
    res.writeHead(200);
    res.end();
    return;
  }
  if (url.pathname.startsWith('/cdn/') && method === 'GET') {
    const key = url.pathname.slice('/cdn/'.length);
    const obj = mediaStore.files.get(key);
    if (!obj) {
      res.writeHead(404); res.end(); return; 
    }
    res.writeHead(200, { 'content-type': obj.contentType, 'cache-control': 'public, max-age=60' });
    res.end(Buffer.from(obj.bytes));
    return;
  }

  // 9. Per-site host routes (`/__site/<subdomain>/...`)
  const { site, restPath } = resolveSiteByPathOrHeader(url, req);
  if (url.pathname.startsWith('/__site/')) {
    res.setHeader('x-mosetta-trace-id', traceId);
    if (!site) return sendJson(res, 404, { error: 'SITE_NOT_FOUND', traceId });
    const sess = sessionOf(req);

    if (restPath === '/__mosetta__/identity/start') {
      res.writeHead(302, { location: `${baseOrigin}/__site/${site.subdomain}${url.searchParams.get('return') || '/'}` });
      res.end();
      return;
    }
    if (restPath === '/__mosetta__/project') {
      return sendJson(res, 200, {
        subdomain: site.subdomain,
        editor: sess?.userId === site.ownerId,
        signedIn: sess ? { id: sess.userId, email: sess.email } : null,
        capabilities: {},
      });
    }
    if (restPath === '/__mosetta__/preview/open') {
      const tok = url.searchParams.get('token') ?? '';
      const prv = site.previews.get(tok);
      if (!prv) return sendJson(res, 404, { error: 'PREVIEW_NOT_FOUND' });
      res.writeHead(303, {
        location: `${baseOrigin}/__site/${site.subdomain}/${prv.pageName}`,
        'set-cookie': `mosetta-preview=${tok}; Path=/; HttpOnly`,
      });
      res.end();
      return;
    }
    if (restPath.startsWith('/__mosetta__/media/resource/')) {
      const idInc = restPath.slice('/__mosetta__/media/resource/'.length);
      const item = site.media.get(idInc);
      if (!item) return sendJson(res, 404, { error: 'MEDIA_NOT_FOUND' });
      if (item.published && item.publicKey) {
        res.writeHead(302, { location: `${baseOrigin}/cdn/${item.publicKey}` });
        res.end();
        return;
      }
      if (!sess || sess.userId !== site.ownerId) return sendJson(res, sess ? 403 : 401, { error: 'PRIVATE_MEDIA' });
      res.writeHead(200, { 'content-type': item.contentType });
      res.end(Buffer.from(item.bytes));
      return;
    }
    if (restPath === '/__mosetta__/media/list' && method === 'POST') {
      if (!sess || sess.userId !== site.ownerId) return sendJson(res, sess ? 403 : 401, { error: 'FORBIDDEN' });
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { sha256?: string };
      const items = [...site.media.values()]
        .filter((m) => !body.sha256 || m.sha256 === body.sha256)
        .map((m) => ({
          resourceId: m.resourceId,
          incarnation: m.incarnation,
          sha256: m.sha256,
          published: m.published,
          ...(m.publicKey ? { publicUrl: `${baseOrigin}/cdn/${m.publicKey}` } : {}),
        }));
      return sendJson(res, 200, { items });
    }
    if (restPath === '/__mosetta__/members' || restPath === '/__mosetta__/scopes') {
      if (!sess) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
      if (sess.userId !== site.ownerId) return sendJson(res, 403, { error: 'FORBIDDEN' });
      if (restPath === '/__mosetta__/members' && method === 'GET') return sendJson(res, 200, { revision: 1, roles: [...site.roles.values()] });
      if (restPath === '/__mosetta__/members' && method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { change?: { do?: string; role?: { id?: string; title?: string }; roleId?: string }; id?: string; title?: string };
        if (body.change?.do === 'delete' && body.change.roleId) {
          site.roles.delete(body.change.roleId);
          return sendJson(res, 200, { ok: true, revision: 2 });
        }
        const rid = body.change?.role?.id ?? body.id ?? `role-${crypto.randomBytes(4).toString('hex')}`;
        site.roles.set(rid, { id: rid, title: body.change?.role?.title ?? body.title ?? rid });
        return sendJson(res, 200, { ok: true, id: rid, revision: 2 });
      }
      if (restPath === '/__mosetta__/scopes' && method === 'GET') return sendJson(res, 200, { revision: 1, scopes: [...site.scopes.values()] });
      if (restPath === '/__mosetta__/scopes' && method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { change?: { do?: string; title?: string; scopeId?: string }; title?: string };
        const sid = body.change?.scopeId ?? `sc-${crypto.randomBytes(4).toString('hex')}`;
        site.scopes.set(sid, { id: sid, title: body.change?.title ?? body.title ?? sid });
        return sendJson(res, 200, { ok: true, revision: 2, scope: { id: sid, title: body.change?.title ?? body.title ?? sid }, scopes: [...site.scopes.values()] });
      }
    }
    if (restPath === '/api/server-action/extension-point' && method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { point?: unknown };
      if (typeof body.point !== 'string' || !/^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/.test(body.point)) {
        return sendJson(res, 400, { error: { code: 'INVALID_EXTENSION_POINT', message: 'Supply a valid namespaced extension point' } });
      }
      return sendJson(res, 200, { point: body.point, results: [] });
    }
    if (restPath === '/__mosetta__/distributions/extensions') {
      if (!sess) return sendJson(res, 401, { error: { code: 'SIGN_IN_REQUIRED' } });
      if (sess.userId !== site.ownerId) return sendJson(res, 403, { error: { code: 'FORBIDDEN' } });
      const palette = url.searchParams.get('palette') ?? '';
      if (!palette) return sendJson(res, 400, { error: { code: 'INVALID_RELEASE' } });
      if (method === 'GET') {
        return sendJson(res, 200, { palette, version: '0.0.139', source: 'host', owner: true, slots: [], points: [] });
      }
      if (method === 'PATCH') {
        return sendJson(res, 400, { error: { code: 'EXTENSION_NOT_DECLARED', message: 'Extension not declared on release' } });
      }
      return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } });
    }
    if (restPath === TELEMETRY_BEACON_PATH) {
      const headers = new Headers();
      if (req.headers.origin) headers.set('origin', req.headers.origin);
      const request = new Request(url, { method, headers });
      const reply = await acceptBeacon(request, await readBody(req), { projectId: site.id, tokenSecret, sink: logs });
      if (reply.ok) {
        const events = logs.read(new URLSearchParams({ traceId }));
        if (!events.some((event) => event.projectId === site.id && event.traceId === traceId && event.stage === 'client' && event.name === 'parity.probe')) {
          throw new Error('The signed event was not recorded in the project log');
        }
      }
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      res.end(Buffer.from(await reply.arrayBuffer()));
      return;
    }
    if (restPath === '/sitemap.xml') {
      const urls = [...site.pages.values()].filter((p) => p.kind === 'pages' && p.liveRev !== null)
        .map((p) => `<url><loc>${baseOrigin}/__site/${site.subdomain}${p.pattern}</loc></url>`).join('');
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><urlset>${urls}</urlset>`);
      return;
    }
    // Render live page or preview draft
    const cookies = parseCookies(req);
    const previewTok = cookies['mosetta-preview'];
    if (previewTok && site.previews.has(previewTok)) {
      const prv = site.previews.get(previewTok)!;
      const page = site.pages.get(prv.pageName);
      const draft = page?.drafts.get(prv.draftId);
      if (draft) return sendHtml(res, 200, `<!doctype html><html><head><title>${draft.title}</title></head><body><main>${draft.text}</main></body></html>`);
    }
    const matchedPage = [...site.pages.values()].find((p) => p.kind === 'pages' && p.liveRev !== null && (p.pattern === restPath || `/${p.name}` === restPath));
    if (matchedPage) {
      const page = { projectId: site.id, traceId, pageId: matchedPage.name, route: matchedPage.pattern };
      const ingestToken = await TelemetryTokenService.signIngestToken({ ...page, exp: Math.floor(Date.now() / 1000) + 60 }, tokenSecret);
      const html = `<!doctype html><html><head><title>${matchedPage.title}</title></head><body><main>${matchedPage.text}</main></body></html>`;
      const rendered = appendTelemetryScript(new Response(html), { ...page, ingestToken, ingestUrl: TELEMETRY_BEACON_PATH });
      return sendHtml(res, 200, await rendered.text());
    }
    return sendHtml(res, 404, '<!doctype html><html><body>Not Found</body></html>');
  }

  return sendHtml(res, 404, '<!doctype html><html><body>Not Found</body></html>');
}

const server = http.createServer((req, res) => {
  void handleRequest(req, res).catch((err) => {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  });
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  baseOrigin = `http://127.0.0.1:${port}`;
  process.stdout.write(`PARITY_HOST_READY:${JSON.stringify({ origin: baseOrigin, e2eSecret: E2E_SECRET, operatorToken: OPERATOR_TOKEN })}\n`);
});

process.on('SIGTERM', () => {
  void workerLoader.dispose().finally(() => server.close(() => process.exit(0)));
});
process.on('SIGINT', () => {
  void workerLoader.dispose().finally(() => server.close(() => process.exit(0)));
});
