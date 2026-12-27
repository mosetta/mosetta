import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import {
  CABINET_PROJECTS_MODULE,
  EMPTY_CODE_INDEX_JSON,
  NATIVE_PLATFORM_MIGRATIONS,
  NATIVE_STORE_ENDPOINT,
  checkClientFacetSource,
  createNativeObjectStore,
  createNativeStoreFetch,
  decodeBase64Bytes,
  encodeBase64Bytes,
  handleApiRequest,
  handleAuthRequest,
  handleIdpRequest,
  handlePlatformRequest,
  handleSiteRequest,
  sealSecretValue,
  sha256Hex,
} from '../src/platform';
import type {
  INativeDatabaseBinding,
  INativeQueryResult,
  INativeStoreBinding,
  INativeWorkerEnv,
  ISiteHostConfig,
} from '../src/platform';

const SYNTHETIC_PNG = new Uint8Array(
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==', 'base64'),
);

function createSqliteBinding(): INativeDatabaseBinding {
  const db = new DatabaseSync(':memory:');
  for (const m of [...REGISTRY_MIGRATIONS, ...NATIVE_PLATFORM_MIGRATIONS]) {
    db.exec(m.sql);
  }
  const execQuery = (sql: string, params: readonly unknown[] = []): INativeQueryResult => {
    const trimmed = sql.trimStart().toUpperCase();
    if (params.length === 0 && (trimmed.startsWith('CREATE ') || trimmed.startsWith('PRAGMA ')) && sql.includes(';')) {
      db.exec(sql);
      return { columns: [], rows: [], changes: 0 };
    }
    const stmt = db.prepare(sql);
    const bound = params.map((p) => (p === undefined ? null : (typeof p === 'boolean' ? (p ? 1 : 0) : p))) as (string | number | null | Uint8Array)[];
    const isRead = trimmed.startsWith('SELECT') || trimmed.startsWith('WITH') || trimmed.startsWith('PRAGMA') || trimmed.includes(' RETURNING ');
    if (isRead) {
      const rowsObj = stmt.all(...bound) as Record<string, unknown>[];
      const columns = rowsObj.length > 0 ? Object.keys(rowsObj[0]) : [];
      const rows = rowsObj.map((r) => columns.map((c) => r[c]));
      return { columns, rows, changes: 0 };
    }
    const info = stmt.run(...bound);
    return { columns: [], rows: [], changes: Number(info.changes), lastRowId: Number(info.lastInsertRowid) };
  };
  return {
    query: (sql, params) => Promise.resolve(execQuery(sql, params)),
    batch: (statements) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out = statements.map((s) => execQuery(s.sql, s.params));
        db.exec('COMMIT');
        return Promise.resolve(out);
      } catch (err) {
        db.exec('ROLLBACK');
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
    migrate: (migrations) => {
      for (const m of migrations) db.exec(m.sql);
      return Promise.resolve(migrations.map((m) => m.name));
    },
  };
}

function createMemoryStoreBinding(): {
  readonly files: Map<string, { bytes: Uint8Array; contentType: string; etag: string }>;
  readonly binding: INativeStoreBinding;
} {
  const files = new Map<string, { bytes: Uint8Array; contentType: string; etag: string }>();
  const keyOf = (bucket: string | undefined, key: string): string => `${bucket ?? 'code'}:${key}`;
  const binding: INativeStoreBinding = {
    get(key, bucket) {
      const hit = files.get(keyOf(bucket, key));
      if (!hit) return Promise.resolve({ found: false });
      return Promise.resolve({
        found: true,
        body: new TextDecoder().decode(hit.bytes),
        bodyBase64: encodeBase64Bytes(hit.bytes),
        contentType: hit.contentType,
        etag: hit.etag,
        size: hit.bytes.byteLength,
      });
    },
    put(key, body, opts) {
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
      const etag = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
      files.set(keyOf(opts?.bucket, key), {
        bytes,
        contentType: opts?.contentType ?? 'application/octet-stream',
        etag,
      });
      return Promise.resolve({ ok: true, size: bytes.byteLength, etag });
    },
    head(key, bucket) {
      const hit = files.get(keyOf(bucket, key));
      if (!hit) return Promise.resolve({ found: false });
      return Promise.resolve({ found: true, contentType: hit.contentType, etag: hit.etag, size: hit.bytes.byteLength });
    },
    delete(key, bucket) {
      return Promise.resolve({ deleted: files.delete(keyOf(bucket, key)) });
    },
    list(prefix = '', bucket) {
      const b = `${bucket ?? 'code'}:`;
      const items = [...files.entries()]
        .filter(([k]) => k.startsWith(b + prefix))
        .map(([k, v]) => ({
          key: k.slice(b.length),
          size: v.bytes.byteLength,
          contentType: v.contentType,
          etag: v.etag,
        }));
      return Promise.resolve({ items, isTruncated: false });
    },
  };
  return { files, binding };
}

class InProcessJar {
  private readonly cookies = new Map<string, { name: string; value: string; host: string }>();

  ingest(urlStr: string, res: Response): void {
    const host = new URL(urlStr).hostname;
    const rawList = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const raw of rawList) {
      const parts = raw.split(';').map((p) => p.trim());
      const eq = parts[0]?.indexOf('=') ?? -1;
      if (eq <= 0) continue;
      const name = parts[0].slice(0, eq);
      const value = parts[0].slice(eq + 1);
      const isClear = parts.some((p) => p.toLowerCase() === 'max-age=0');
      const k = `${host}|${name}`;
      if (isClear) this.cookies.delete(k);
      else this.cookies.set(k, { name, value, host });
    }
  }

  header(urlStr: string): string {
    const host = new URL(urlStr).hostname;
    return [...this.cookies.values()]
      .filter((c) => c.host === host)
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }
}

describe('Platform parity workers (in-process unit coverage without native binary)', () => {
  it('exercises all 18 adapter-parity contract flows across auth, platform, api, and site workers', async () => {
    const db = createSqliteBinding();
    const store = createMemoryStoreBinding();
    await store.binding.put('projects/platform/index.json', EMPTY_CODE_INDEX_JSON, {
      bucket: 'code',
      contentType: 'application/json',
    });

    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const keysJson = JSON.stringify({ keys: [{ ...privJwk, kid: 'k1', alg: 'ES256', use: 'sig' }] });
    const internalSecret = crypto.randomBytes(32).toString('hex');
    const e2eSecret = crypto.randomBytes(32).toString('hex');
    const operatorToken = crypto.randomBytes(32).toString('hex');
    const telemetrySecret = crypto.randomBytes(32).toString('hex');

    const authOrigin = 'https://auth.mosetta.localhost';
    const apiOrigin = 'https://api.mosetta.localhost';
    const platformOrigin = 'https://platform.mosetta.localhost';
    const idpOrigin = 'https://idp.mosetta.localhost';
    const codeOrigin = 'https://code.mosetta.localhost';
    const cdnOrigin = 'https://cdn.mosetta.localhost';
    const s3Origin = 'https://s3.mosetta.localhost';

    const secretsByRole: Record<string, Record<string, string>> = {
      'sys:idp': { OIDC_ISSUER: idpOrigin, OIDC_CLIENT_ID: 'mosetta-local' },
      'sys:auth': {
        IDENTITY_ISSUER: authOrigin,
        IDENTITY_AUDIENCE: 'mosetta',
        IDENTITY_SIGNING_KEYS: keysJson,
        IDENTITY_ACTIVE_KID: 'k1',
        IDENTITY_INTERNAL_SECRET: internalSecret,
        OIDC_ISSUER: idpOrigin,
        OIDC_CLIENT_ID: 'mosetta-local',
        OIDC_CLIENT_SECRET: 'mosetta-local-secret',
        CABINET_ORIGIN: platformOrigin,
        PLATFORM_ORIGIN: platformOrigin,
        E2E_SIGN_IN_SECRET: e2eSecret,
        E2E_SIGN_IN_ALLOWLIST: 'testowner@mosetta.dev,testeditor@mosetta.dev',
      },
      'sys:api': {
        IDENTITY_ISSUER: authOrigin,
        IDENTITY_INTERNAL_SECRET: internalSecret,
        API_ORIGIN: apiOrigin,
        PROJECTS_DOMAIN: 'mosetta.localhost',
        MOSETTA_OPERATOR_TOKEN: operatorToken,
        S3_PUBLIC_ORIGIN: s3Origin,
        CDN_PUBLIC_ORIGIN: cdnOrigin,
        S3_ACCESS_KEY_ID: 'mk_test',
        S3_SECRET_ACCESS_KEY: 'sk_test_secret',
      },
      'sys:platform': {
        IDENTITY_ISSUER: authOrigin,
        IDENTITY_INTERNAL_SECRET: internalSecret,
        API_ORIGIN: apiOrigin,
        CODE_ORIGIN: codeOrigin,
        PLATFORM_ORIGIN: platformOrigin,
        PLATFORM_DOMAIN: 'mosetta.localhost',
        PROJECTS_DOMAIN: 'mosetta.localhost',
        SECRETS_KEK: 'test-kek',
      },
      'prj:site': {
        IDENTITY_ISSUER: authOrigin,
        PLATFORM_ORIGIN: platformOrigin,
        CDN_PUBLIC_ORIGIN: cdnOrigin,
        IDENTITY_INTERNAL_SECRET: internalSecret,
        TELEMETRY_TOKEN_SECRET: telemetrySecret,
      },
    };

    const siteCfg: ISiteHostConfig = {
      authOrigin,
      platformOrigin,
      cdnOrigin,
      internalSecret,
      telemetrySecret,
    };

    const makeEnv = (role: string): INativeWorkerEnv => ({
      DATABASE: db,
      STORE: store.binding,
      SECRETS: {
        get: (name) => Promise.resolve(secretsByRole[role]?.[name] ?? null),
      },
      INVOKE: {
        fetch: (input, init) => {
          const req = input instanceof Request && init === undefined ? input : new Request(input, init);
          const target = req.headers.get('x-mosetta-target-worker') ?? '';
          if (target === 'sys:auth') return handleAuthRequest(req, makeEnv('sys:auth'));
          if (target === 'sys:platform') return handlePlatformRequest(req, makeEnv('sys:platform'));
          if (target === 'sys:api') return handleApiRequest(req, makeEnv('sys:api'));
          if (target === 'sys:idp') return handleIdpRequest(req, makeEnv('sys:idp'));
          return Promise.resolve(new Response('unknown target', { status: 404 }));
        },
      },
    });

    const dispatch = async (urlStr: string, opts: {
      jar?: InProcessJar;
      method?: string;
      headers?: Record<string, string>;
      body?: string | Uint8Array;
    } = {}): Promise<Response> => {
      const url = new URL(urlStr);
      const headers = new Headers(opts.headers);
      if (opts.jar) {
        const cookie = opts.jar.header(urlStr);
        if (cookie) headers.set('cookie', cookie);
        if (!headers.has('sec-fetch-site')) headers.set('sec-fetch-site', 'same-origin');
      }
      const req = new Request(urlStr, {
        method: opts.method ?? 'GET',
        headers,
        body: opts.body ? (opts.body instanceof Uint8Array ? new Uint8Array(opts.body) : opts.body) : undefined,
      });
      let res: Response;
      if (url.hostname === 'auth.mosetta.localhost') res = await handleAuthRequest(req, makeEnv('sys:auth'));
      else if (url.hostname === 'api.mosetta.localhost') res = await handleApiRequest(req, makeEnv('sys:api'));
      else if (url.hostname === 'idp.mosetta.localhost') res = await handleIdpRequest(req, makeEnv('sys:idp'));
      else if (url.hostname === 'platform.mosetta.localhost' || url.hostname === 'mosetta.localhost') {
        res = await handlePlatformRequest(req, makeEnv('sys:platform'));
      } else if (url.hostname === 's3.mosetta.localhost' && (opts.method ?? 'GET') === 'PUT') {
        const parts = url.pathname.slice(1).split('/');
        const bucket = parts[0];
        const key = parts.slice(1).join('/');
        await store.binding.put(key, opts.body ?? new Uint8Array(), {
          bucket,
          contentType: headers.get('content-type') ?? 'application/octet-stream',
        });
        res = new Response(null, { status: 200 });
      } else {
        res = await handleSiteRequest(req, makeEnv('prj:site'), siteCfg);
      }
      opts.jar?.ingest(urlStr, res);
      return res;
    };

    const sso = async (jar: InProcessJar, origin: string): Promise<void> => {
      let cur = `${origin}/__mosetta__/identity/start?return=%2F`;
      for (let i = 0; i < 10; i += 1) {
        const res = await dispatch(cur, { jar });
        if (res.status < 300 || res.status >= 400) break;
        const loc = res.headers.get('location');
        if (!loc) break;
        cur = new URL(loc, cur).toString();
        if (cur === `${origin}/`) break;
      }
    };

    // 1. Public front, robots, sitemap, 404, JWKS
    expect((await dispatch('https://mosetta.localhost/')).status).toBe(200);
    expect((await dispatch('https://mosetta.localhost/robots.txt')).status).toBe(200);
    expect((await dispatch('https://mosetta.localhost/sitemap.xml')).status).toBe(200);
    expect((await dispatch('https://mosetta.localhost/missing')).status).toBe(404);
    expect((await dispatch(`${authOrigin}/.well-known/jwks.json`)).status).toBe(200);

    // 2. Owner E2E sign-in & Cabinet SSO + ServerActions
    const ownerJar = new InProcessJar();
    const signIn = await dispatch(`${authOrigin}/e2e/sign-in`, {
      jar: ownerJar,
      method: 'POST',
      headers: { authorization: `Bearer ${e2eSecret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'testowner@mosetta.dev' }),
    });
    expect(signIn.status, await signIn.clone().text()).toBe(200);
    await sso(ownerJar, platformOrigin);
    expect((await dispatch(`${platformOrigin}/api/server-action/`, { jar: ownerJar })).status).toBe(200);

    // Unauth & invalid action checks
    expect((await dispatch(`${platformOrigin}/api/server-action/${CABINET_PROJECTS_MODULE}/myAccount`, { method: 'POST', body: '{}' })).status).toBe(401);
    const badCreate = await dispatch(`${platformOrigin}/api/server-action/${CABINET_PROJECTS_MODULE}/createSite`, {
      jar: ownerJar,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subdomain: 'BAD!!' }),
    });
    expect(badCreate.status).toBe(400);
    expect((await dispatch(`${platformOrigin}/api/server-action/${CABINET_PROJECTS_MODULE}/unknownAction`, { jar: ownerJar, method: 'POST', body: '{}' })).status).toBe(404);

    // Create site
    const createdRes = await dispatch(`${platformOrigin}/api/server-action/${CABINET_PROJECTS_MODULE}/createSite`, {
      jar: ownerJar,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subdomain: 'par-unit' }),
    });
    expect(createdRes.status).toBe(200);
    const created = await createdRes.json() as { id: string; subdomain: string };
    const siteOrigin = 'https://par-unit.mosetta.localhost';

    const acctRes = await dispatch(`${platformOrigin}/api/server-action/${CABINET_PROJECTS_MODULE}/myAccount`, {
      jar: ownerJar,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect((await acctRes.json() as { account: { owned: number } }).account.owned).toBe(1);

    // Site SSO + /__mosetta__/project
    await sso(ownerJar, siteOrigin);
    const projRes = await dispatch(`${siteOrigin}/__mosetta__/project`, { jar: ownerJar });
    expect((await projRes.json() as { editor: boolean }).editor).toBe(true);

    // Mint program token via real auth-service consent flow
    const progStart = await dispatch(`${authOrigin}/account/program/start`, {
      jar: ownerJar,
      method: 'POST',
      headers: { origin: authOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ label: 'unit-tok' }).toString(),
    });
    const authzRes = await dispatch(new URL(progStart.headers.get('location')!, authOrigin).toString(), { jar: ownerJar });
    const authzHtml = await authzRes.text();
    const nonce = /name="request"\s+value="([^"]+)"/.exec(authzHtml)![1];
    const ownerField = /name="(template\.\d+)"/.exec(authzHtml.slice(authzHtml.indexOf('par-unit')))![1];
    const approveRes = await dispatch(`${authOrigin}/authorize`, {
      jar: ownerJar,
      method: 'POST',
      headers: { origin: authOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ request: nonce, decision: 'approve', [ownerField]: 'yes' }).toString(),
    });
    const cbRes = await dispatch(new URL(approveRes.headers.get('location')!, authOrigin).toString(), { jar: ownerJar });
    const cbHtml = await cbRes.text();
    const keyJson = /<pre[^>]*data-test-id="identity-account-new-key"[^>]*>([\s\S]*?)<\/pre>/i.exec(cbHtml)![1]
      .replaceAll('&quot;', '"');
    const accessToken = (JSON.parse(keyJson) as { access_token: string }).access_token;

    const mcpCall = async (method: string, params: Record<string, unknown>) => {
      const res = await dispatch(`${apiOrigin}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return res;
    };
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await mcpCall('tools/call', { name, arguments: args });
      const data = await res.json() as { result: { isError?: boolean; content: [{ text: string }] } };
      return data.result.isError ? { isError: true, error: data.result.content[0].text } : JSON.parse(data.result.content[0].text) as Record<string, unknown>;
    };

    // MCP initialize, tools/list, unknown method, list_sites, list_scopes, blocks, prefabs, pages, CAS, previews
    expect((await mcpCall('initialize', {})).status).toBe(200);
    expect((await mcpCall('tools/list', {})).status).toBe(200);
    expect((await mcpCall('bad/method', {})).status).toBe(400);
    expect((await callTool('list_sites', {})).sites).toBeDefined();
    expect((await callTool('list_scopes', { site: 'par-unit' })).scopes).toBeDefined();
    expect((await callTool('list_blocks', { site: 'par-unit' })).blocks).toBeDefined();
    expect((await callTool('describe_block', { site: 'par-unit', reference: '@mosetta/ui-kit-react@0.0.56/heading' })).settingsSchema).toBeDefined();

    const prefab = await callTool('create_prefab', { site: 'par-unit', name: 'card', children: [] });
    await callTool('publish_page', { site: 'par-unit', kind: 'prefabs', name: 'card', draftId: prefab.draftId });
    expect((await callTool('list_pages', { site: 'par-unit', kind: 'prefabs' })).prefabs).toBeDefined();

    const page = await callTool('create_page', { site: 'par-unit', name: 'about', pattern: '/about', meta: { title: 'About' }, children: [] });
    const ed1 = await callTool('edit_draft', { site: 'par-unit', name: 'about', draftId: page.draftId, seq: 1, ops: [{ op: 'set', value: 'Hello Live' }, { op: 'meta', meta: { title: 'About v2' } }] });
    expect(ed1.seq).toBe(2);
    const conflict = await callTool('edit_draft', { site: 'par-unit', name: 'about', draftId: page.draftId, seq: 1, ops: [] });
    expect(conflict.isError).toBe(true);
    await callTool('publish_page', { site: 'par-unit', name: 'about', draftId: page.draftId });
    expect((await callTool('read_page', { site: 'par-unit', name: 'about' })).rev).toBe(1);

    const liveHtml = await (await dispatch(`${siteOrigin}/about`)).text();
    expect(liveHtml).toContain('Hello Live');
    expect((await (await dispatch(`${siteOrigin}/sitemap.xml`)).text())).toContain('/about');

    // Preview share & discard
    const d2 = await callTool('create_draft', { site: 'par-unit', name: 'about' });
    await callTool('edit_draft', { site: 'par-unit', name: 'about', draftId: d2.draftId, seq: 1, ops: [{ op: 'set', value: 'Preview Draft' }] });
    const shared = await callTool('share_preview', { site: 'par-unit', name: 'about', draftId: d2.draftId, hours: 1 });
    const anonJar = new InProcessJar();
    const prvOpen = await dispatch(String(shared.url), { jar: anonJar });
    expect(prvOpen.status).toBe(303);
    const prvPage = await dispatch(prvOpen.headers.get('location')!, { jar: anonJar });
    expect(await prvPage.text()).toContain('Preview Draft');
    await callTool('discard_draft', { site: 'par-unit', name: 'about', draftId: d2.draftId });

    // Palette sources & check
    const authH = { authorization: `Bearer ${accessToken}` };
    expect((await dispatch(`${apiOrigin}/v1/palettes/par-unit/sources`, { headers: authH })).status).toBe(200);
    expect((await dispatch(`${apiOrigin}/v1/palettes/par-unit/sources`, {
      method: 'POST',
      headers: { ...authH, 'content-type': 'application/json' },
      body: JSON.stringify({ write: { 'tiles/x/x.component.tsx': 'import { defineComponentSide } from \'@mosetta/react\';\n' } }),
    })).status).toBe(200);
    expect((await dispatch(`${apiOrigin}/v1/palettes/par-unit/check`, { method: 'POST', headers: authH })).status).toBe(200);

    // Media upload, complete, private guard, publish, list
    const pngSha = await sha256Hex(SYNTHETIC_PNG);
    const ticket = await callTool('media_upload_url', { site: 'par-unit', name: 'p.png', type: 'image/png', size: SYNTHETIC_PNG.byteLength, sha256: pngSha });
    const upload = ticket.upload as { url: string; headers: Record<string, string> };
    expect((await dispatch(upload.url, { method: 'PUT', headers: upload.headers, body: SYNTHETIC_PNG })).status).toBe(200);
    const saved = await callTool('complete_media', { site: 'par-unit', ticket: ticket.ticket }) as { resourceId: string; incarnation: string };
    const resUrl = `${siteOrigin}/__mosetta__/media/resource/${saved.resourceId}/${saved.incarnation}`;
    expect((await dispatch(resUrl)).status).toBe(401);
    const ownerMedia = await dispatch(resUrl, { jar: ownerJar });
    expect(ownerMedia.status).toBe(200);
    expect(new Uint8Array(await ownerMedia.arrayBuffer())).toEqual(SYNTHETIC_PNG);
    const pub = await callTool('publish_media', { site: 'par-unit', resourceId: saved.resourceId, incarnation: saved.incarnation });
    expect(String(pub.url)).toContain(cdnOrigin);
    expect((await dispatch(resUrl)).status).toBe(302);
    const listRes = await dispatch(`${siteOrigin}/__mosetta__/media/list`, {
      jar: ownerJar,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sha256: pngSha }),
    });
    expect(listRes.status).toBe(200);

    // Secrets seal & mask
    const secUrl = `${platformOrigin}/__mosetta__/sites/par-unit/secrets`;
    expect((await dispatch(secUrl, { jar: ownerJar, method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: '/par-unit', name: 'S', value: 'top-secret', secret: true }) })).status).toBe(200);
    expect((await dispatch(secUrl, { jar: ownerJar, method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: '/par-unit', name: 'P', value: 'plain-val', secret: false }) })).status).toBe(200);
    const secText = await (await dispatch(secUrl, { jar: ownerJar })).text();
    expect(secText).toContain('plain-val');
    expect(secText).not.toContain('top-secret');

    // RBAC members + scopes
    expect((await dispatch(`${siteOrigin}/__mosetta__/members`)).status).toBe(401);
    const edJar = new InProcessJar();
    await dispatch(`${authOrigin}/e2e/sign-in`, {
      jar: edJar,
      method: 'POST',
      headers: { authorization: `Bearer ${e2eSecret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'testeditor@mosetta.dev' }),
    });
    await sso(edJar, siteOrigin);
    expect((await dispatch(`${siteOrigin}/__mosetta__/members`, { jar: edJar })).status).toBe(403);
    const ownMem = await (await dispatch(`${siteOrigin}/__mosetta__/members`, { jar: ownerJar })).json() as { projectId: string; revision: number };
    const defRole = await dispatch(`${siteOrigin}/__mosetta__/members`, {
      jar: ownerJar,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        revision: ownMem.revision,
        change: { do: 'define', role: { projectId: ownMem.projectId, id: 'rev-1', title: 'Reviewer', allowances: [{ permission: 'content.read', scopeId: 'common' }], includes: [] } },
      }),
    });
    expect(defRole.status).toBe(200);
    expect((await dispatch(`${siteOrigin}/__mosetta__/scopes`, { jar: ownerJar })).status).toBe(200);

    // Upgrades
    expect((await callTool('plan_upgrade', { site: 'par-unit' })).plan).toBeDefined();
    const applied = await callTool('apply_upgrade', { site: 'par-unit' });
    const batchId = (applied.batch as { batchId: string }).batchId;
    expect((await callTool('list_upgrade_batches', { site: 'par-unit' })).batches).toBeDefined();
    expect((await callTool('rollback_upgrade', { site: 'par-unit', batchId, dryRun: false })).rolledBack).toBe(true);

    // Telemetry SSR trace + signed beacon + lookup_trace
    const traceId = '019b1234-5678-7abc-8def-112233445566';
    const homeRes = await dispatch(`${siteOrigin}/`, { headers: { 'x-mosetta-trace-id': traceId } });
    expect(homeRes.headers.get('x-mosetta-trace-id')).toBe(traceId);
    const homeHtml = await homeRes.text();
    const telScript = /<script\b[^>]*\bid="mosettaTelemetry"[^>]*>([\s\S]*?)<\/script>/i.exec(homeHtml)!;
    const telCfg = JSON.parse(telScript[1]) as { ingestToken: string };
    expect((await dispatch(`${siteOrigin}/__mosetta__/t`, {
      method: 'POST',
      headers: { origin: siteOrigin, 'content-type': 'text/plain', 'x-mosetta-trace-id': traceId },
      body: JSON.stringify({ token: 'bad', events: [{ name: 'e' }] }),
    })).status).toBe(403);
    const beaconOk = await dispatch(`${siteOrigin}/__mosetta__/t`, {
      method: 'POST',
      headers: { origin: siteOrigin, 'content-type': 'text/plain', 'x-mosetta-trace-id': traceId },
      body: JSON.stringify({ token: telCfg.ingestToken, events: [{ name: 'parity.probe', kind: 'event', stage: 'client' }] }),
    });
    expect(beaconOk.status).toBe(202);
    const looked = await callTool('lookup_trace', { site: 'par-unit', traceId });
    expect((looked.rows as unknown[]).length).toBe(1);

    // Operator GC
    expect((await dispatch(`${apiOrigin}/v1/operator/gc`, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await dispatch(`${apiOrigin}/v1/operator/gc`, { method: 'POST', headers: authH, body: '{}' })).status).toBe(403);
    const gcRes = await dispatch(`${apiOrigin}/v1/operator/gc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: true, project: 'par-unit' }),
    });
    expect(gcRes.status).toBe(200);

    // Cross-palette extensions
    expect((await dispatch(`${siteOrigin}/api/server-action/extension-point`, { jar: ownerJar, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ point: 'bad' }) })).status).toBe(400);
    expect((await dispatch(`${siteOrigin}/api/server-action/extension-point`, { jar: ownerJar, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ point: 'mosetta.entity-badges' }) })).status).toBe(200);
    expect((await dispatch(`${siteOrigin}/__mosetta__/distributions/extensions?palette=@mosetta/editor`, { jar: ownerJar })).status).toBe(200);
    expect((await dispatch(`${siteOrigin}/__mosetta__/distributions/extensions?palette=@mosetta/editor`, { jar: edJar })).status).toBe(403);
    expect((await dispatch(`${siteOrigin}/__mosetta__/distributions/extensions?palette=@mosetta/editor`, { jar: ownerJar, method: 'PATCH', body: '{}' })).status).toBe(400);

    // Remove site & helpers unit checks
    const rmRes = await dispatch(`${platformOrigin}/api/server-action/${CABINET_PROJECTS_MODULE}/removeSite`, {
      jar: ownerJar,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: created.id, confirm: 'par-unit' }),
    });
    expect(rmRes.status).toBe(200);
    expect((await dispatch(`${siteOrigin}/`)).status).toBe(404);

    // Direct helper coverage checks
    expect(decodeBase64Bytes(encodeBase64Bytes(SYNTHETIC_PNG))).toEqual(SYNTHETIC_PNG);
    expect(checkClientFacetSource('tiles/a.tsx', 'import fs from \'node:fs\';')).toHaveLength(1);
    expect(checkClientFacetSource('README.md', 'import fs from \'node:fs\';')).toHaveLength(0);
    expect(await sealSecretValue('abc', 'kek')).toMatch(/^v1:/);
    const objStore = createNativeObjectStore(store.binding, 'code');
    await objStore.put('k/test.txt', 'hello', { httpMetadata: { contentType: 'text/plain' } });
    expect((await objStore.head('k/test.txt'))?.size).toBe(5);
    expect((await objStore.list({ prefix: 'k/' })).objects.length).toBeGreaterThanOrEqual(1);
    const got = await objStore.get('k/test.txt');
    expect(got?.size).toBe(5);
    await objStore.delete('k/test.txt');
    expect(await objStore.head('k/test.txt')).toBeNull();
    const sFetch = createNativeStoreFetch(store.binding, NATIVE_STORE_ENDPOINT);
    expect((await sFetch(`${NATIVE_STORE_ENDPOINT}code/projects/platform/index.json`)).status).toBe(200);
  });
});
