import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { authorityFixture } from './contentExecutorFixture';
import { rootContentController } from '../../host-platform/src/authorities/content/contentRuntime';
import { threeTierResponseFor } from '../catalogFixture';
import { RootContentExecutor } from '../../host-platform/src/authorities/content/contentExecutor';
import { CONTENT_COMMAND_PATH, createContentSchemas } from '../../content/src/content';
import { SqlResourceReadGuard } from '../../tenancy/src/resources/sqlReadGuard';
import { ProjectCataloguePolicy } from '../../identity/src/identity';
import type { IStoreConnector } from '../../stores/src/stores';

const reference = 'project@1.0.0/Page';
const pageDoc = (seq?: number) => ({ id: 'root', reference, pattern: '/article', children: [], ...(seq ? { seq } : {}) });

function makeMemoryStore() {
  const objects = new Map<string, { body: string; etag: string }>();
  let version = 0;
  const provider: IStoreConnector = {
    name: 'content',
    store: 'content',
    intent: 'read-write',
    connector: { transport: 's3', endpoint: 'https://storage.invalid/', bucket: 'content', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic-secret' } },
  };
  const providers: IStoreConnector[] = [
    provider,
    { name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.invalid/' } },
  ];
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === 'https://code.invalid') {
      return threeTierResponseFor(url.pathname, [{ id: reference, reference: { namespace: 'project', name: 'Page', type: 'component', version: '1.0.0' } }]);
    }
    const key = decodeURIComponent(url.pathname.replace(/^\/content\//, ''));
    if (url.searchParams.get('list-type') === '2') {
      return Response.json({
        Contents: [...objects]
          .filter(([one]) => one.startsWith(url.searchParams.get('prefix') ?? ''))
          .map(([Key, value]) => ({ Key, ETag: value.etag, Size: value.body.length })),
      });
    }
    const saved = objects.get(key);
    if (request.method === 'GET') return saved ? new Response(saved.body, { headers: { etag: saved.etag } }) : new Response(null, { status: 404 });
    if (request.method === 'PUT') {
      if (request.headers.get('if-none-match') === '*' && saved || request.headers.has('if-match') && request.headers.get('if-match') !== saved?.etag) {
        return new Response(null, { status: 412 });
      }
      objects.set(key, { body: await request.text(), etag: `"${++version}"` });
      return new Response(null, { status: 204 });
    }
    if (request.method === 'DELETE') {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected storage request: ${request.method} ${request.url}`);
  };
  return { objects, provider, providers, fetcher };
}

describe('content mutation reliability fixes', () => {
  it('reuses one fresh permission snapshot across all steps of a publish while still enforcing mid-mutation session revocation', async () => {
    const f = await authorityFixture();
    const store = makeMemoryStore();
    const controller = rootContentController(f.projectId, {
      database: f.sql,
      ttlMs: 10_000,
      verifier: f.verifier,
      providers: () => store.providers,
      permissions: f.permissions,
      schemas: createContentSchemas(z),
      fetch: store.fetcher,
    });
    const post = (action: string, input: unknown) => controller.handle(new Request(`https://site.invalid${CONTENT_COMMAND_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.tokens.accessToken}` },
      body: JSON.stringify({ action, input }),
    }));

    const createdRes = await post('create', { kind: 'pages', name: 'article', scopeId: 'common', document: pageDoc() });
    expect(createdRes.status).toBe(200);
    const created = await createdRes.json() as { ok: true; target: { resourceId: string; incarnation: string; accessVersion: number }; draftId: string };
    expect(created.ok).toBe(true);

    const beforePublish = f.fetches();
    const publishedRes = await post('publish', { target: created.target, draftId: created.draftId });
    expect(publishedRes.status).toBe(200);
    const published = await publishedRes.json() as { ok: true; live: number };
    expect(published.ok).toBe(true);
    // Lock-free publish fetches permissions once.
    expect(f.fetches() - beforePublish).toBe(1);

    // Mid-mutation session revocation still fails closed at SQLite CAS despite permission snapshot reuse.
    let revoked = false;
    const revokingFetcher: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (!revoked && request.url.startsWith('https://storage.invalid/')) {
        revoked = true;
        f.db.prepare('UPDATE identity_sessions SET revoked_at = created_at WHERE id = ?').run(f.tokens.sessionId);
      }
      return store.fetcher(input, init);
    };
    const revokingController = rootContentController(f.projectId, {
      database: f.sql,
      ttlMs: 10_000,
      verifier: f.verifier,
      providers: () => store.providers,
      permissions: f.permissions,
      schemas: createContentSchemas(z),
      fetch: revokingFetcher,
    });
    const failedRes = await revokingController.handle(new Request(`https://site.invalid${CONTENT_COMMAND_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.tokens.accessToken}` },
      body: JSON.stringify({ action: 'create', input: { kind: 'pages', name: 'revokedPage', scopeId: 'common', document: pageDoc() } }),
    }));
    expect([401, 403]).toContain(failedRes.status);
  });

  it('tolerates bounded cross-isolate clock skew up to 5s while still rejecting >5s skew or expired deadlines', async () => {
    const f = await authorityFixture();
    f.db.prepare('INSERT INTO resource_ownership (project_id,resource_id,kind,lookup_key,incarnation,scope_id,access_version,state) VALUES (?,?,?,?,?,?,?,?)')
      .run(f.projectId, 'res-skew', 'pages', 'pages/skew', 'inc-skew', 'common', 1, 'live');
    const source = await f.catalogue.source(f.projectId);
    const baseNow = Date.now();
    await f.catalogue.materialize(source, f.sourceKey, [], baseNow, baseNow + 30_000);
    const materialized = await f.catalogue.materialize(await f.catalogue.source(f.projectId), f.sourceKey, [], baseNow, baseNow + 30_000);
    const proof = await f.verifier.verify(f.tokens.accessToken);
    const ceilingDigest = await ProjectCataloguePolicy.hash('[]');
    const ownership = {
      projectId: f.projectId,
      resourceId: 'res-skew',
      kind: 'pages',
      lookupKey: 'pages/skew',
      incarnation: 'inc-skew',
      scopeId: 'common',
      accessVersion: 1,
      state: 'live' as const,
    };
    const guard = new SqlResourceReadGuard(f.sql);
    const checkWithOffset = (checkedOffsetMs: number, deadlineOffsetMs = 15_000) => {
      const now = Date.now();
      return {
        proof,
        catalogue: materialized.witness,
        accessRevision: 1,
        checkedAtMs: now + checkedOffsetMs,
        sourceDeadlineMs: now + deadlineOffsetMs,
        decisionDeadlineMs: now + deadlineOffsetMs,
        cacheable: true,
        ceilingDigest,
      };
    };

    // +1500ms forward skew is within the 5000ms bound and succeeds in SQL authority guard.
    expect(await guard.confirm(ownership, checkWithOffset(1_500))).toBe(true);
    // +6000ms forward skew exceeds the 5000ms bound and fails closed.
    expect(await guard.confirm(ownership, checkWithOffset(6_000))).toBe(false);
    // Expired decision deadline fails closed even when checkedAtMs is valid.
    expect(await guard.confirm(ownership, checkWithOffset(0, -1_000))).toBe(false);
  });

  it('refuses cleanly without opening storage when binding sourceGeneration mismatches', async () => {
    const f = await authorityFixture();
    f.db.prepare('INSERT INTO resource_ownership (project_id,resource_id,kind,lookup_key,incarnation,scope_id,access_version,state) VALUES (?,?,?,?,?,?,?,?)')
      .run(f.projectId, 'res-zero', 'pages', 'pages/zero', 'inc-zero', 'common', 1, 'live');
    f.db.prepare('INSERT INTO project_content_entities (project_id,resource_id,kind,name,live_rev,next_rev,locked,deleted) VALUES (?,?,?,?,NULL,1,0,0)')
      .run(f.projectId, 'res-zero', 'pages', 'zero');

    const source = await f.catalogue.source(f.projectId);
    const mismatched = new RootContentExecutor({
      database: f.sql,
      authority: f.root.authority,
      binding: {
        projectId: f.projectId,
        sourceKey: f.sourceKey,
        sourceGeneration: source.sourceGeneration + 99,
        open: () => {
          throw new Error('should not open store');
        },
      },
      schemas: createContentSchemas(z),
      catalogue: { descriptors: () => Promise.resolve([]) },
    });
    const res = await mismatched.save({
      target: { resourceId: 'res-zero', incarnation: 'inc-zero', accessVersion: 1 },
      draftId: 'draft-1',
      document: pageDoc(1),
    });
    expect(res).toEqual({ ok: false, code: 'CONFLICT' });
  });
});
