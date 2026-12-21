import type { IDevEnv } from '../../dev-runtime/src/devServerTypes';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ObservedDisk, catalogFiles, openDevDatabase } from './devFixture';
import { serveDev } from '../../dev-runtime/src/devServer';
import { FactoryGate } from '../../server/src/FactoryGate';
import { DevContentProject, DEV_CONTENT_COOKIE, DEV_CONTENT_PROFILE } from '../../dev-runtime/src/devContent';
import { createDevStoreReadFactory } from '../../dev-runtime/src/devStoreReads';
import { createStoreCapability } from '../../server/src/storeGrant';
import type { IHostStoreGrant } from '../../server/src/storeGrant';
import type { IHostContext } from '../../server/src/storeCapability';
import { signRequest } from '../../stores/src/stores';
import type { IStoreConnector, IStoreCapability } from '../../stores/src/stores';

const ORIGIN = 'https://dev.test';
const REF = 'local@1.0.0/Page/component';
const DRAFT = 'pages/article/drafts/d-000001.json';
const PREVIEW = '/article?previewToken=article.d-000001';
const OPEN = '/__mosetta__/preview/open?previewToken=article.d-000001&path=/article';

afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const pages = new ObservedDisk(); const prefabs = new ObservedDisk(); const files = catalogFiles(REF); const app = new ObservedDisk();
  const document = (pattern: string) => ({ id: 'root', reference: REF, pattern, children: [] });
  const seed = (name: string, live: number | null, status: string, pattern: string) => {
    pages.seed(`${name}/page.json`, JSON.stringify({ scopeId: 'common', accessVersion: 1, live, versions: { 1: status } }));
    pages.seed(`${name}/versions/1.json`, JSON.stringify(document(pattern)));
  };
  seed('article', 1, 'published', '/article'); seed('draftOnly', null, 'draft', '/private-route');
  pages.seed('article/drafts/d-000001.json', JSON.stringify({ ...document('/article'), seq: 1, private: 'saved private draft' }));
  app.seed('config.json', '{}');
  const db = openDevDatabase();
  const credentials = { accessKeyId: 'fixture-read', secretAccessKey: 'fixture-read-secret' };
  const write = { accessKeyId: 'fixture-write', secretAccessKey: 'fixture-write-secret' };
  const provider: IStoreConnector = { name: 'local', store: 'content', intent: 'read', connector: { transport: 's3', endpoint: ORIGIN + '/__mosetta_s3__/', bucket: 'content', credentials } };
  const env: IDevEnv = { PAGES: pages, PREFABS: prefabs, FILES: files, APP: app, DEFAULT_PROVIDER_ORIGIN: ORIGIN + '/',
    DEV_CONTENT_PROFILE, DEV_CONTENT_ROOT: 'a'.repeat(64), DEV_CONTENT_BOOTSTRAP: 'b'.repeat(96), DEV_CONTENT_BOOTSTRAP_EXPIRES: String(Date.now() + 60_000),
    PROVIDERS: JSON.stringify([provider, { ...provider, intent: 'read-write', connector: { ...provider.connector, credentials: write } }]) };
  const actor = new DevContentProject(db, env);
  Object.assign(env, { DEV_CONTENT_PROJECT: actor });
  const context: IHostContext = { exports: {
    DevStoreRead: createDevStoreReadFactory(env),
    StoreCapability: ({ props }: { props: IHostStoreGrant }) => createStoreCapability(props, () => {
      throw new Error('Unexpected network');
    }),
  } };
  // Only the renderer is replaced: admission, persistence, saved-target read port and store
  // policy execute unchanged. Denied requests must reach no draft bytes or network.
  vi.spyOn(FactoryGate.prototype, 'fetch').mockImplementation(async (request, _env, grant) => {
    const capability = grant?.({ provider, mode: 'read' }, request, 'preview') as IStoreCapability | undefined;
    return capability?.get(DRAFT) ?? new Response(null, { status: 404 });
  });
  const call = (path: string, init?: RequestInit) => serveDev(new Request(ORIGIN + path, init), env, context);
  const login = await call('/__mosetta__/dev/session?key=' + env.DEV_CONTENT_BOOTSTRAP);
  expect(login.status).toBe(303);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  pages.reads.length = 0;
  const browser = (path: string, extra: Record<string, string> = {}) => call(path, { headers: { cookie, 'sec-fetch-site': 'same-origin', ...extra } });
  const list = async (prefix: string) => {
    const url = ORIGIN + '/__mosetta_s3__/content/?prefix=' + encodeURIComponent(prefix);
    return serveDev(new Request(url, { headers: { ...await signRequest({ method: 'GET', url, credentials }) } }), env, context);
  };
  return { actor, db, pages, seed, cookie, call, browser, list, write, document };
}

describe('dev preview navigation admission', () => {
  it('freshly resolves the server cookie through the persistent actor and revokes its saved-target read', async () => {
    const f = await fixture();
    expect((await f.browser(OPEN)).status).toBe(302);
    const preview = await f.browser(PREVIEW);
    expect(preview.status).toBe(200); expect(await preview.text()).toContain('saved private draft');
    expect(f.pages.reads).toContain('article/drafts/d-000001.json'); f.pages.reads.length = 0;
    expect((await f.call('/__mosetta__/dev/session/revoke', { method: 'POST', headers: { cookie: f.cookie, origin: ORIGIN } })).status).toBe(200);
    expect((await f.browser(OPEN)).status).toBe(403);
    expect((await f.browser(PREVIEW)).status).toBe(404);
    expect(f.pages.reads).toEqual([]);
  });

  it('refuses missing, forged, duplicated, cross-site and explicitly authenticated preview claims before private I/O', async () => {
    const f = await fixture();
    const claims: Record<string, string>[] = [{}, { cookie: `${DEV_CONTENT_COOKIE}=forged`, 'sec-fetch-site': 'same-origin' },
      { cookie: `${f.cookie}; ${f.cookie}`, 'sec-fetch-site': 'same-origin' }, { cookie: f.cookie, origin: 'https://foreign.test' },
      { cookie: f.cookie, 'sec-fetch-site': 'cross-site' }, { cookie: f.cookie, 'sec-fetch-site': 'same-origin', authorization: 'Bearer forged' }];
    for (const headers of claims) {
      expect((await f.call(OPEN, { headers })).status).toBe(403);
      expect((await f.call(PREVIEW, { headers })).status).toBe(404);
    }
    for (const path of [OPEN, PREVIEW]) {
      const url = ORIGIN + path; const headers = await signRequest({ method: 'GET', url, credentials: f.write });
      expect((await f.call(path, { headers: { ...headers } })).status).toBe(path === OPEN ? 403 : 404);
    }
    expect(f.pages.reads).toEqual([]);
  });

  it('checks the persisted expiry on every preview navigation', async () => {
    const f = await fixture();
    f.db.sql.exec('UPDATE dev_content_sessions SET expires_at=?', Date.now() - 1);
    expect((await f.browser(OPEN)).status).toBe(403);
    expect((await f.browser(PREVIEW)).status).toBe(404);
    expect(f.pages.reads).toEqual([]);
  });
});

describe('known public local route projection', () => {
  it('projects the same exact public marker list from owned published metas without reading drafts or adopting later files', async () => {
    const f = await fixture(); f.seed('unowned', 1, 'published', '/unowned');
    const legacy = await f.call('/__mosetta__/pages/published/');
    expect(legacy.status).toBe(200); expect(await legacy.json()).toEqual(['%2Farticle~article~1']);
    const s3 = await f.list('pages/published/');
    expect(await s3.json()).toMatchObject({ Contents: [{ Key: 'pages/published/%2Farticle~article~1', Size: 0 }] });
    expect((await f.call('/__mosetta__/pages/published/', { headers: { 'if-none-match': legacy.headers.get('etag')! } })).status).toBe(304);
    expect(f.pages.reads.some((key) => key.includes('drafts/') || key.startsWith('unowned/'))).toBe(false);
    expect((await (await f.list('pages/published/%2F')).json()) as unknown).toMatchObject({ Contents: [] });
  });

  it('excludes stale ownership versions and nonpublished live metas', async () => {
    const f = await fixture();
    const meta = JSON.parse(f.pages.text('article/page.json')!) as { accessVersion: number; versions: object };
    meta.accessVersion = 2; f.pages.seed('article/page.json', JSON.stringify(meta));
    expect(await (await f.call('/__mosetta__/pages/published/')).json()).toEqual([]);
    meta.accessVersion = 1; meta.versions = { 1: 'archived' }; f.pages.seed('article/page.json', JSON.stringify(meta));
    expect(await (await f.call('/__mosetta__/pages/published/')).json()).toEqual([]);
    expect(f.pages.reads.some((key) => key.includes('drafts/'))).toBe(false);
  });
});

describe('local publication validation details', () => {
  it('preserves bounded issues after definite cancellation and permits a corrected publication', async () => {
    const f = await fixture();
    const command = async (action: string, input: object) => {
      const response = await f.call('/__mosetta__/content/commands', { method: 'POST', headers: { cookie: f.cookie, origin: ORIGIN }, body: JSON.stringify({ action, input }) });
      expect(response.status).toBe(200); return response.json() as Promise<Record<string, unknown>>;
    };
    const reference = 'unknown@1.0.0/Missing/component';
    const created = await command('create', { kind: 'pages', name: 'broken', scopeId: 'common', document: { ...f.document('/broken'), reference } });
    expect(created.ok).toBe(true);
    const rejected = await command('publish', { target: created.target, draftId: created.draftId });
    expect(rejected).toMatchObject({ ok: false, code: 'PUBLISH_VALIDATION', issues: [expect.stringContaining(reference)] });
    const state = JSON.parse(f.db.sql.exec<{ json: string }>('SELECT json FROM dev_content_state').one().json) as { active: unknown; operations: { state: string }[] };
    expect(state.active).toBeNull(); expect(state.operations.at(-1)?.state).toBe('cancelled');
    expect(await command('save', { target: created.target, draftId: created.draftId, document: { ...f.document('/broken'), seq: 2 } })).toEqual({ ok: true });
    expect(await command('publish', { target: created.target, draftId: created.draftId })).toMatchObject({ ok: true, live: 1 });
  });
});
