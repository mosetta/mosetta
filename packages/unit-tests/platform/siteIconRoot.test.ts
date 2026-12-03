import { describe, expect, it, vi, afterEach } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { authorityFixture } from './contentExecutorFixture';
import { rootSiteIconController, rootPlatformSiteIcon } from '../../host-platform/src/authorities';
import { RootSourcePolicies } from '../../host-platform/src/authorities';
import { SqlRootSourcePolicies, rootSourcePinId } from '../../tenancy/src/identity/sqlSourcePolicies';
import { SqlProjectRoleStore } from '../../tenancy/src/sqlRoles';
import { PermissionCatalogue } from '../../content/src/access';
import { IdentitySessionManager, AccessPassIssuer, ProjectCataloguePolicy } from '../../identity/src/identity';
import { SiteIconClient, SITE_ICON_COMMAND_PATH } from '../../content/src/siteIconMutations';
import type { IRootSiteIconBrief } from '../../host-platform/src/authorities';
import type { IStoreConnector } from '../../stores/src/stores';
import { SiteIconService } from '../../../apps/cabinet/tiles/site/siteIconLogic';
import { SiteIconPort } from '../../../apps/cabinet/tiles/site/siteIconStore';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="red"/></svg>';
afterEach(()=>vi.restoreAllMocks());
class Objects {
  readonly data = new Map<string, { body: string; etag: string }>();

  readonly calls: { method: string; key: string }[] = [];

  #version = 0;

  hook?: (method: string, key: string) => Promise<void>;

  loseKey?: string;

  external?: (request: Request) => Promise<Response>;

  readonly fetch: typeof fetch = async (input, init)=>{
    const request = new Request(input, init); const url = new URL(request.url);
    if (url.hostname !== 's3.fixture.invalid') return this.external ? this.external(request) : Response.json({ version: 1, palettes: {} });
    const key = decodeURIComponent(url.pathname.replace(/^\/content\//, '')); const method = request.method;
    this.calls.push({ method, key }); await this.hook?.(method, key); const old = this.data.get(key);
    if (method === 'GET') return old ? new Response(old.body, { headers: { etag: old.etag } }) : new Response(null, { status: 404 });
    if (method === 'PUT') {
      if (request.headers.get('if-none-match') === '*' && old || request.headers.has('if-match') && request.headers.get('if-match') !== old?.etag) return new Response(null, { status: 412 });
      this.data.set(key, { body: await request.text(), etag: '"' + ++this.#version + '"' }); if (this.loseKey === key) throw new Error('Unknown applied write reply'); return new Response(null, { status: 204 });
    }
    throw new Error('Unexpected physical request');
  };

  seed(key: string, body: string) {
    this.data.set(key, { body, etag: '"seed-' + ++this.#version + '"' });
  }

  get puts() {
    return this.calls.filter(one=>one.method === 'PUT');
  }
}
async function fixture(kind: 'session' | 'program' | 'delegated' = 'session', permission = 'content.edit') {
  const f = await authorityFixture(); const objects = new Objects(); const s3: IStoreConnector = { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://s3.fixture.invalid/', bucket: 'content', credentials: { accessKeyId: 'SYNTHETIC', secretAccessKey: 'synthetic-fixture' } } };
  const providers = [...f.providers, s3]; const config = { database: f.sql, ttlMs: 10000, verifier: f.verifier, providers: ()=>providers, permissions: f.permissions, fetch: objects.fetch };
  const manager = new IdentitySessionManager(f.policy, f.keys, f.sessions); let token = f.tokens.accessToken;
  if (kind === 'program')token = (await manager.open({ personId: f.person.id, kind: 'program', label: 'Finite icon', grant: { id: crypto.randomUUID(), ceiling: [{ projectId: f.projectId, permission, scopeId: 'common' }] } })).accessToken;
  if (kind === 'delegated') {
    const { IdentityDelegation, CurrentIdentity } = await import('../../identity/src/identity');
    token = (await new IdentityDelegation(f.policy, f.keys, f.verifier, new CurrentIdentity(f.sessions, f.sessions), f.current, f.source, f.sessions).issue(token, { via: 'fixture:icon', projects: [{ projectId: f.projectId, permissions: [permission], scopeIds: ['common'] }] })).accessToken;
  }
  const send = (ask: unknown, pass = token)=>rootSiteIconController(f.projectId, config).handle(new Request('https://site.fixture.invalid' + SITE_ICON_COMMAND_PATH, { method: 'POST', headers: { authorization: 'Bearer ' + pass, 'content-type': 'application/json' }, body: JSON.stringify(ask) }));
  return { ...f, objects, config, token, send };
}
async function source(f: Awaited<ReturnType<typeof fixture>>, slot: 'content' | 'platform' = 'content') {
  const pin = { moduleId: 'fixture@1.0.0/' + slot + '/server', provider: 'host', path: 'server/' + slot + '/1.0.0/worker.js', integrity: 'sha256-' + 'A'.repeat(43) + '=', sourceUrl: 'https://code.invalid/server/' + slot + '/1.0.0/worker.js' };
  const pinId = await rootSourcePinId(pin); f.db.prepare('INSERT INTO root_source_deployments (deployment_id,revision,enabled) VALUES (?,?,1)').run('icon-deployment', 1);
  f.db.prepare('INSERT INTO root_source_pins (deployment_id,slot,pin_id,module_id,path,provider,integrity,source_url,enabled) VALUES (?,?,?,?,?,?,?,?,1)').run('icon-deployment', slot, pinId, pin.moduleId, pin.path, pin.provider, pin.integrity, pin.sourceUrl);
  const policies = new RootSourcePolicies(()=>new SqlRootSourcePolicies(f.sql), { deploymentId: 'icon-deployment', pins: { [slot]: [pin] } });
  const bound = (await policies.bind({ moduleId: pin.moduleId, source: { store: 'provider-private', provider: pin.provider, path: pin.path, integrity: pin.integrity }, sourceUrl: pin.sourceUrl, endpoint: null }, slot))!;
  return { policies, bound };
}

describe('Root site icon fixed metadata', ()=>{
  it.each(['session', 'program', 'delegated'] as const)('sets and removes with %s content.edit/Common, preserves immutable images, returns only public pointer', async (kind)=>{
    const f = await fixture(kind); const first = await f.send({ svg: SVG }); expect(first.status).toBe(200); const result = await first.json() as { icon: string }; expect(Object.keys(result)).toEqual(['icon']);
    const tag = result.icon.slice(-12); const archive = f.objects.data.get('icons/' + tag + '.json')!.body;
    expect(JSON.parse(f.objects.data.get('manifest.json')!.body)).toMatchObject({ version: 1, revision: 1, icon: { tag, type: 'image/svg+xml' } });
    expect((await f.send({ remove: true })).status).toBe(200);
    expect(JSON.parse(f.objects.data.get('manifest.json')!.body)).toMatchObject({ version: 1, revision: 2, icon: null });
    expect(f.objects.data.get('icons/' + tag + '.json')!.body).toBe(archive);
    expect(f.objects.calls.every(call=>call.key === 'manifest.json' || call.key.startsWith('icons/'))).toBe(true);
  });
  it('rejects read-only programme, body target/source proof and missing original signed credential', async ()=>{
    const f = await fixture('program', 'content.read'); expect((await f.send({ svg: SVG })).status).toBe(403); expect(f.objects.calls).toEqual([]);
    expect((await f.send({ svg: SVG, projectId: 'foreign' })).status).toBe(400); expect((await f.send({ svg: SVG, source: { slot: 'content' } })).status).toBe(400);
    expect((await f.send({ svg: SVG }, 'not-a-pass')).status).toBe(401);
  });
  it('treats identical content-addressed icons as idempotent (412) and preserves existing immutable icon archives', async ()=>{
    const f = await fixture();
    const first = await f.send({ svg: SVG }); expect(first.status).toBe(200);
    const { icon } = await first.json() as { icon: string };
    const tag = icon.slice(-12); const archive = f.objects.data.get('icons/' + tag + '.json')!.body;
    const second = await f.send({ svg: SVG }); expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ icon });
    expect(f.objects.data.get('icons/' + tag + '.json')!.body).toBe(archive);
    expect(JSON.parse(f.objects.data.get('manifest.json')!.body)).toMatchObject({ revision: 2, icon: { tag, type: 'image/svg+xml' } });
  });
  it('commits concurrent icon changes lock-free and keeps manifest.json monotonic', async ()=>{
    const f = await fixture(); expect((await f.send({ svg: SVG })).status).toBe(200);
    const [first, second] = await Promise.all([f.send({ remove: true }), f.send({ svg: SVG })]);
    expect(first.status).toBe(200); expect(second.status).toBe(200);
    const manifest = JSON.parse(f.objects.data.get('manifest.json')!.body) as { revision: number };
    expect(manifest.revision).toBe(3);
  });
  it('leaves no stuck lock after a lost manifest.json reply and heals on the next icon change', async ()=>{
    const f = await fixture(); f.objects.loseKey = 'manifest.json'; expect((await f.send({ svg: SVG })).status).toBe(503);
    expect(f.objects.data.has('manifest.json')).toBe(true);
    expect(f.db.prepare('SELECT revision, synced_revision FROM project_content_heads WHERE project_id=?').get(f.projectId)).toEqual({ revision: 1, synced_revision: 0 });
    f.objects.loseKey = undefined;
    expect((await f.send({ remove: true })).status).toBe(200);
    expect(JSON.parse(f.objects.data.get('manifest.json')!.body)).toMatchObject({ revision: 2, icon: null });
    expect(f.db.prepare('SELECT revision, synced_revision FROM project_content_heads WHERE project_id=?').get(f.projectId)).toEqual({ revision: 2, synced_revision: 2 });
  });
  it('retries manifest.json conditional PUT on 412 and never overwrites a newer revision', async ()=>{
    const f = await fixture(); expect((await f.send({ svg: SVG })).status).toBe(200); let bumped = false;
    f.objects.hook = (method, key)=>{
      if (method === 'PUT' && key === 'manifest.json' && !bumped) {
        bumped = true;
        f.objects.seed('manifest.json', JSON.stringify({ version: 1, revision: 1, generation: 'other', config: {}, icon: null, routes: [], gone: [], prefabs: {}, roots: { v: 1, pages: {}, prefabs: {} } }));
      }
      return Promise.resolve();
    };
    expect((await f.send({ remove: true })).status).toBe(200);
    expect(JSON.parse(f.objects.data.get('manifest.json')!.body)).toMatchObject({ revision: 2, icon: null });
  });
  it.each(['revoke', 'generation', 'source'] as const)('rechecks %s after AI preparation before the physical model request', async (change)=>{
    const f = await fixture('program'); const sealed = await source(f); let sent = 0; f.objects.external = ()=>{
      sent++; return Promise.resolve(Response.json({ svg: SVG }));
    };
    const controller = rootSiteIconController(f.projectId, { ...f.config, sourcePolicy: sealed.policies, draw: async (_brief, send)=>{
      if (change === 'revoke')f.db.prepare('UPDATE identity_sessions SET revoked_at=1 WHERE id=?').run((await f.verifier.verify(f.token)).sessionId);
      if (change === 'generation')f.db.prepare('UPDATE project_resource_catalogues SET source_generation=source_generation+1 WHERE project_id=?').run(f.projectId);
      if (change === 'source')f.db.prepare('UPDATE root_source_pins SET enabled=0').run();
      await send('https://model.fixture.invalid/generate', { method: 'POST', body: 'prepared public prompt' }); return SVG;
    } }, sealed.bound);
    const response = await controller.handle(new Request('https://site.fixture.invalid' + SITE_ICON_COMMAND_PATH, { method: 'POST', headers: { authorization: 'Bearer ' + f.token, 'content-type': 'application/json' }, body: JSON.stringify({ draw: true }) }));
    expect([401, 403]).toContain(response.status); expect(sent).toBe(0); expect(f.objects.puts).toEqual([]);
  });
  it('rechecks Source33 after asynchronous body hashing before a new model send', async ()=>{
    const f = await fixture(); const sealed = await source(f); let sent = 0; f.objects.external = ()=>{
      sent++; return Promise.resolve(Response.json({ svg: SVG }));
    };
    const hash = ProjectCataloguePolicy.hash.bind(ProjectCataloguePolicy); vi.spyOn(ProjectCataloguePolicy, 'hash').mockImplementation(async (value)=>{
      if (value === 'public model request') {
        await Promise.resolve(); f.db.prepare('UPDATE root_source_pins SET enabled=0').run();
      } return hash(value);
    });
    const controller = rootSiteIconController(f.projectId, { ...f.config, sourcePolicy: sealed.policies, draw: async (_brief, fetcher)=>{
      await fetcher('https://model.fixture.invalid/', { method: 'POST', body: 'public model request' }); return SVG;
    } }, sealed.bound);
    const response = await controller.handle(new Request('https://site.fixture.invalid' + SITE_ICON_COMMAND_PATH, { method: 'POST', headers: { authorization: 'Bearer ' + f.token, 'content-type': 'application/json' }, body: JSON.stringify({ draw: true }) }));
    expect(response.status).toBe(403); expect(sent).toBe(0); expect(f.objects.puts).toEqual([]);
  });
  it('does not extend an original short pass while asynchronous model preparation runs', async ()=>{
    const f = await fixture(); let sent = 0; f.objects.external = ()=>{
      sent++; return Promise.resolve(Response.json({ svg: SVG }));
    };
    const token = await new AccessPassIssuer(f.policy, f.keys).issue({ personId: f.person.id, sessionId: f.tokens.sessionId, kind: 'session', sessionExpiresAt: Math.floor(Date.now() / 1000) + 2 });
    const controller = rootSiteIconController(f.projectId, { ...f.config, draw: async (_brief, fetcher)=>{
      await new Promise(resolve=>setTimeout(resolve, 2100)); await fetcher('https://model.fixture.invalid/', { method: 'POST', body: 'public prompt' }); return SVG;
    } });
    const response = await controller.handle(new Request('https://site.fixture.invalid' + SITE_ICON_COMMAND_PATH, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ draw: true }) }));
    expect(response.status).toBe(401); expect(sent).toBe(0); expect(f.objects.puts).toEqual([]);
  });
  it('fetches supplied public pictures and draws from a public previous SVG through the guarded Root transport', async ()=>{
    const f = await fixture('program'); let sent = 0; let brief: IRootSiteIconBrief | undefined;
    f.objects.external = (request)=>{
      sent++; return Promise.resolve(request.url.includes('picture') ? new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } }) : Response.json({ ok: true }));
    };
    expect((await f.send({ url: 'https://picture.fixture.invalid/public.png' })).status).toBe(200);
    expect((await f.send({ svg: SVG })).status).toBe(200);
    const controller = rootSiteIconController(f.projectId, { ...f.config, draw: async (value, physical)=>{
      brief = value; await physical('https://model.fixture.invalid/', { method: 'POST', body: 'public preparation' }); return SVG;
    } });
    const response = await controller.handle(new Request('https://site.fixture.invalid' + SITE_ICON_COMMAND_PATH, { method: 'POST', headers: { authorization: 'Bearer ' + f.token, 'content-type': 'application/json' }, body: JSON.stringify({ draw: true, about: 'A public shop', colors: ['red'] }) }));
    expect(response.status).toBe(200); expect(sent).toBe(2); expect(brief).toEqual({ name: 'project', about: 'A public shop', colors: ['red'], previous: SVG });
  });
  it('cancels a definite model refusal before staging while preserving unknown transport locks', async () => {
    const f = await fixture(); f.objects.external = () => Promise.resolve(Response.json({ error: 'temporary' }, { status: 429 }));
    const controller = rootSiteIconController(f.projectId, { ...f.config, draw: async (_brief, send) => {
      await send('https://model.fixture.invalid/', { method: 'POST', body: 'public prompt' }); throw new Error('Provider refused the prepared request');
    } });
    const response = await controller.handle(new Request('https://site.fixture.invalid' + SITE_ICON_COMMAND_PATH, { method: 'POST', headers: { authorization: 'Bearer ' + f.token, 'content-type': 'application/json' }, body: JSON.stringify({ draw: true }) }));
    expect(response.status).toBe(503); expect(f.objects.puts).toEqual([]);
    expect((await f.send({ svg: SVG })).status).toBe(200);
  });
  it('refuses held active projects until creation readiness completes, before icon allocation or I/O', async () => {
    const f = await fixture(); const held = 'held-project';
    f.db.prepare('INSERT INTO projects (id,subdomain,namespace,status,mode,storage_bucket,storage_prefix,created_at,ready) SELECT ?, ?, ?, status,mode,storage_bucket,storage_prefix,created_at,0 FROM projects WHERE id = ?').run(held, held, held, f.projectId);
    f.db.prepare('INSERT INTO project_scopes (project_id,id,title,title_key,description,revision,created_at) SELECT ?,id,title,title_key,description,revision,created_at FROM project_scopes WHERE project_id = ?').run(held, f.projectId);
    await f.sql.batch(SqlProjectRoleStore.seed(f.sql, held, f.person.id, new PermissionCatalogue().initialRoles(held)));
    await f.catalogue.bindSource(held, (await f.catalogue.source(held)).sourceGeneration, f.sourceKey);
    const send = () => rootSiteIconController(held, f.config).handle(new Request('https://site.fixture.invalid' + SITE_ICON_COMMAND_PATH, { method: 'POST', headers: { authorization: 'Bearer ' + f.token, 'content-type': 'application/json' }, body: JSON.stringify({ svg: SVG }) }));
    expect((await send()).status).toBe(403); expect(f.objects.calls).toEqual([]);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM resource_ownership').get()!.n).toBe(0);
    f.db.prepare('UPDATE projects SET ready = 1 WHERE id = ?').run(held); expect((await send()).status).toBe(200);
  });
  it('requires platform source for cabinet and checks content.edit on the actual target, even for no-read caller', async ()=>{
    const f = await fixture('program'); const sealed = await source(f, 'platform'); const result = await rootPlatformSiteIcon(f.projectId, f.token, { svg: SVG }, { ...f.config, sourcePolicy: sealed.policies }, sealed.bound); expect(result.icon).toMatch(/^\/favicon.ico/);
    await expect(rootPlatformSiteIcon(f.projectId, f.token, { remove: true }, f.config, { ...sealed.bound, slot: 'content' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(rootPlatformSiteIcon('foreign', f.token, { remove: true }, { ...f.config, sourcePolicy: sealed.policies }, sealed.bound)).rejects.toBeDefined();
  });
  it('uses real HTTP controller + SITE client, without cookie/header authority or raw write fallback', async ()=>{
    const f = await fixture('program');
    const handle = async (request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
      const controller = rootSiteIconController(f.projectId, f.config);
      const result = await controller.handle(new Request('https://site.fixture.invalid' + SITE_ICON_COMMAND_PATH, {
        method: request.method, headers: { authorization: request.headers.authorization ?? '', 'content-type': 'application/json' },
        body: Buffer.concat(chunks).toString('utf8'),
      }));
      response.writeHead(result.status, Object.fromEntries(result.headers)); response.end(await result.text());
    };
    const server = createServer((request, response) => {
      void handle(request, response);
    }); await new Promise<void>(resolve=>server.listen(0, '127.0.0.1', resolve)); const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    try {
      const site = { fetch: (input: RequestInfo | URL, init?: RequestInit)=>fetch(new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, origin), { ...init, headers: { ...init?.headers, authorization: 'Bearer ' + f.token } }) };
      const client = new SiteIconClient(site as never); expect((await client.set({ svg: SVG })).icon).toMatch(/^\/favicon.ico/); expect(await client.set({ remove: true })).toEqual({ icon: null });
    } finally {
      await new Promise<void>((resolve, reject)=>server.close(error=>error ? reject(error) : resolve()));
    }
  });
  it('cabinet producer sends only intent to the typed platform broker and does not retry unknown replies', async ()=>{
    const seen: unknown[] = []; const port = new SiteIconPort({ siteIcon: (ask)=>{
      seen.push(ask); return Promise.resolve({ icon: null });
    } });
    expect(await new SiteIconService(port).update({ id: 'actual-target-selector', remove: true })).toEqual({ ok: true, icon: null }); expect(seen).toEqual([{ projectId: 'actual-target-selector', remove: true }]);
    let sends = 0; expect(await new SiteIconService(new SiteIconPort({ siteIcon: ()=>{
      sends++; return Promise.reject(new Error('unknown'));
    } })).update({ id: 'target', draw: true })).toMatchObject({ ok: false }); expect(sends).toBe(1);
  });
});
