import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { contentBlobOf } from '../../content/src/manifest';
import { routeVariantFields } from '../../content/src/variantSlots';
import { handleSiteImport } from '../../host-platform/src/platform/sitePortabilityHttp';
import { rebaseSiteArchive } from '../../host-platform/src/portability/siteArchiveRebase';
import { SiteRegistryState } from '../../host-platform/src/portability/siteRegistryState';
import { gzip, writeTar } from '@mosetta/tar';
import { d1Like, migrated } from '../../tenancy/test/sqlite';
import { BackupConfigError, BackupIntegrityError, BackupTransportError, LEGACY_SITE_ARCHIVE_FORMAT, S3BackupBucketClient, SITE_ARCHIVE_FORMAT, SitePortabilityService, sha256Hex } from '../src/index';
import type { ISitePortabilityConfig } from '../src/siteArchive';

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const PNG_FIXTURE = new Uint8Array(readFileSync(new URL('../../media/test/fixtures/signature.png', import.meta.url)));

interface ITestFile {
  readonly path: string;
  readonly data: Uint8Array;
  readonly contentType?: string;
}

async function buildArchive(
  files: readonly ITestFile[],
  options: { format?: string; projectId?: string; namespace?: string; hasEditorState?: boolean } = {},
): Promise<Uint8Array> {
  const format = options.format ?? SITE_ARCHIVE_FORMAT;
  const projectId = options.projectId ?? 'source';
  const manifest = {
    format,
    exportedAt: '2026-12-27T00:00:00Z',
    projectId,
    subdomain: projectId,
    namespace: options.namespace ?? projectId,
    palettes: [],
    hasAppDatabase: files.some((f) => f.path === 'db/app.sql'),
    ...(format === SITE_ARCHIVE_FORMAT ? { hasEditorState: options.hasEditorState ?? files.some((f) => f.path === 'registry/site.json') } : {}),
    files: files.map(({ path, data, contentType }) => ({
      path, bytes: data.byteLength, sha256: sha256Hex(data), ...(contentType ? { contentType } : {}),
    })),
  };
  return gzip(writeTar([
    { name: 'manifest.json', data: ENCODER.encode(JSON.stringify(manifest)) },
    ...files.map(({ path, data }) => ({ name: path, data })),
  ]));
}

function makeImporter(
  db: ReturnType<typeof migrated>,
  s3: Partial<ISitePortabilityConfig['s3']> = {},
  extra: Partial<ISitePortabilityConfig> = {},
): SitePortabilityService {
  return new SitePortabilityService({
    projectsBucket: 'projects',
    cdnBucket: 'cdn-public',
    s3: {
      endpoint: 'https://storage.local:3900/',
      listAll: () => Promise.resolve([]),
      getBytes: () => Promise.resolve(null),
      putSiteFile: () => Promise.resolve('etag-1'),
      ...s3,
    },
    sqld: { registryDatabase: () => d1Like(db) },
    ...extra,
  });
}

describe('site archive security and integrity regressions', () => {
  it('blocks XSS HTML, SVG, spoofed, untyped, and unmanaged public CDN media uploads before any write', async () => {
    const db = migrated();
    try {
      const putSiteFile = vi.fn().mockResolvedValue('etag');
      const importer = makeImporter(db, { putSiteFile });
      const goodContent: ITestFile = { path: 'content/good.json', data: ENCODER.encode('{"ok":true}'), contentType: 'application/json' };

      const cases: readonly { label: string; format?: string; file: ITestFile }[] = [
        { label: 'v2 HTML XSS', file: { path: 'media/xss.html', data: ENCODER.encode('<!doctype html><script>alert(1)</script>'), contentType: 'text/html; charset=utf-8' } },
        { label: 'v2 SVG XSS', file: { path: 'media/xss.svg', data: ENCODER.encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), contentType: 'image/svg+xml' } },
        { label: 'v2 spoofed PNG', file: { path: 'media/fake.png', data: ENCODER.encode('<html>not-png</html>'), contentType: 'image/png' } },
        { label: 'v2 untyped media', file: { path: 'media/untyped.png', data: PNG_FIXTURE } },
        { label: 'v1 HTML XSS', format: LEGACY_SITE_ARCHIVE_FORMAT, file: { path: 'media/xss.html', data: ENCODER.encode('<script>alert(1)</script>'), contentType: 'text/html' } },
      ];

      for (const testCase of cases) {
        const bytes = await buildArchive([goodContent, testCase.file], { format: testCase.format, hasEditorState: false });
        await expect(importer.importSite(bytes, { targetProjectId: 'target' }), testCase.label).rejects.toBeInstanceOf(BackupIntegrityError);
      }
      expect(putSiteFile).not.toHaveBeenCalled();

      // Bound Media 2.0 target rejects any unmanaged media/* even when magic bytes are valid PNG.
      db.prepare(`INSERT INTO projects(id,subdomain,status,ready,mode,storage_bucket,storage_prefix,created_at)
        VALUES('bound','bound','active',1,'shared','projects','projects/bound/','2026-01-01')`).run();
      db.prepare('INSERT INTO project_media_storage_bindings VALUES (?,?,?,?,?,?,?,?,?,?,1)').run(
        'bound', 'store-bound', 'shared', 'c'.repeat(64), 'https://storage.local:3900/',
        'projects', 'projects/bound/', 'cdn-public', 'public/bound/', 'https://cdn.example.test/public/bound/',
      );
      const validPngArchive = await buildArchive([goodContent, { path: 'media/untracked.png', data: PNG_FIXTURE, contentType: 'image/png' }], { hasEditorState: false });
      await expect(importer.importSite(validPngArchive, { targetProjectId: 'bound' })).rejects.toThrow('published media metadata');

      // Editor-state archive with an extra unmanaged media/* file on a bound project is also rejected before any writes.
      db.prepare(`INSERT INTO projects(id,subdomain,status,ready,mode,storage_bucket,storage_prefix,created_at)
        VALUES('managed','managed','active',1,'shared','projects','projects/managed/','2026-01-01')`).run();
      db.prepare('INSERT INTO project_media_storage_bindings VALUES (?,?,?,?,?,?,?,?,?,?,1)').run(
        'managed', 'store-managed', 'shared', 'c'.repeat(64), 'https://storage.local:3900/',
        'projects', 'projects/managed/', 'cdn-public', 'public/managed/', 'https://cdn.example.test/public/managed/',
      );
      const registry = ENCODER.encode(JSON.stringify({
        version: 1,
        records: [{ section: 'project_scopes', value: JSON.stringify({ id: 'common', title: 'Common', title_key: 'common', description: '', revision: 1, created_at: '2026-01-01' }) }],
      }));
      const extraMedia = await buildArchive([
        { path: 'registry/site.json', data: registry },
        { path: 'media/sneaky.png', data: PNG_FIXTURE, contentType: 'image/png' },
      ], { hasEditorState: true });
      await expect(importer.importSite(extraMedia, { targetProjectId: 'managed' })).rejects.toThrow('published media metadata');
      expect(putSiteFile).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it('rejects managed private media paths in legacy mosetta-site-v1 archives before any write', async () => {
    const db = migrated();
    try {
      const putSiteFile = vi.fn().mockResolvedValue('etag');
      const importer = makeImporter(db, { putSiteFile });
      const legacyBypass = await buildArchive([
        { path: 'content/__mosetta_media__/saved/target/asset1/inc1/' + 'a'.repeat(64), data: ENCODER.encode('arbitrary') },
      ], { format: LEGACY_SITE_ARCHIVE_FORMAT });
      await expect(importer.importSite(legacyBypass, { targetProjectId: 'target' })).rejects.toThrow('Managed media objects require editor metadata');
      expect(putSiteFile).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it('refuses to overwrite a live content/manifest.json when sqlContentManifests is enabled and hasEditorState is false', async () => {
    const db = migrated();
    try {
      const liveBytes = ENCODER.encode(JSON.stringify({ revision: 42, routes: [{ pattern: '/real' }] }));
      const hijackedBytes = ENCODER.encode(JSON.stringify({ revision: 999, routes: [{ pattern: '/hijacked' }] }));
      const stored = new Map<string, Uint8Array>([['projects/projects/live/manifest.json', liveBytes]]);
      const putSiteFile = vi.fn(({ bucket, key, bytes }: { bucket: string; key: string; bytes: Uint8Array }) => {
        stored.set(`${bucket}/${key}`, bytes);
        return Promise.resolve('overwritten-etag');
      });
      const importer = makeImporter(db, {
        getBytes: (bucket, key) => {
          const bytes = stored.get(`${bucket}/${key}`);
          return Promise.resolve(bytes ? { bytes, contentType: 'application/json', etag: 'etag-live' } : null);
        },
        putSiteFile,
      }, { sqlContentManifests: true });

      const hijack = await buildArchive([
        { path: 'content/manifest.json', data: hijackedBytes, contentType: 'application/json' },
      ], { hasEditorState: false });
      await expect(importer.importSite(hijack, { targetProjectId: 'live' })).rejects.toThrow(/conflicts/i);
      expect(stored.get('projects/projects/live/manifest.json')).toEqual(liveBytes);
      expect(putSiteFile).not.toHaveBeenCalled();

      // Even if S3 has no manifest yet, an existing SQL content head blocks unmanaged manifest import.
      db.prepare(`INSERT INTO projects(id,subdomain,status,ready,mode,storage_bucket,storage_prefix,created_at)
        VALUES('headed','headed','active',1,'shared','projects','projects/headed/','2026-01-01')`).run();
      db.prepare('INSERT INTO project_content_heads(project_id,revision,generation) VALUES(\'headed\',3,\'gen-3\')').run();
      await expect(importer.importSite(hijack, { targetProjectId: 'headed' })).rejects.toThrow('Managed site manifest requires editor metadata');
      expect(putSiteFile).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it('maps malformed JSON across manifest, registry, roles, memory, and rebase to HTTP 422 BACKUP_INTEGRITY_ERROR', async () => {
    const db = migrated();
    try {
      db.prepare(`INSERT INTO projects(id,subdomain,status,ready,mode,namespace,storage_bucket,storage_prefix,created_at)
        VALUES('target','target','active',1,'shared','site-b','projects','projects/target/','2026-01-01')`).run();
      const importer = makeImporter(db);
      const here = {
        exportSite: () => Promise.reject(new BackupIntegrityError('unused')),
        importSite: async (bytes: Uint8Array) => {
          const res = await importer.importSite(bytes, { targetProjectId: 'target' });
          return { ...res, sourceSubdomain: res.manifest.subdomain };
        },
      };

      const postArchive = async (archiveBytes: Uint8Array): Promise<{ status: number; code: string }> => {
        const body = new Uint8Array(archiveBytes);
        const res = await handleSiteImport(new Request('https://site.test/__mosetta__/site-import', { method: 'POST', body }), here, true);
        const payload = await res.json() as { error?: { code?: string } };
        return { status: res.status, code: payload.error?.code ?? '' };
      };

      const badManifest = await gzip(writeTar([{ name: 'manifest.json', data: ENCODER.encode('{broken-json') }]));
      expect(await postArchive(badManifest)).toEqual({ status: 422, code: 'BACKUP_INTEGRITY_ERROR' });

      const badRegistry = await buildArchive([{ path: 'registry/site.json', data: ENCODER.encode('{broken-registry') }], { hasEditorState: true });
      expect(await postArchive(badRegistry)).toEqual({ status: 422, code: 'BACKUP_INTEGRITY_ERROR' });

      const badRow = await buildArchive([
        { path: 'registry/site.json', data: ENCODER.encode(JSON.stringify({ version: 1, records: [{ section: 'project_scopes', value: '{broken-row' }] })) },
      ], { hasEditorState: true });
      expect(await postArchive(badRow)).toEqual({ status: 422, code: 'BACKUP_INTEGRITY_ERROR' });

      const badRole = await buildArchive([
        {
          path: 'registry/site.json',
          data: ENCODER.encode(JSON.stringify({
            version: 1,
            records: [{ section: 'project_roles', value: JSON.stringify({ id: 'editor', title: 'Editor', allowances: '{bad', includes: '[]' }) }],
          })),
        },
      ], { hasEditorState: true });
      expect(await postArchive(badRole)).toEqual({ status: 422, code: 'BACKUP_INTEGRITY_ERROR' });

      const badMemory = await buildArchive([
        {
          path: 'registry/site.json',
          data: ENCODER.encode(JSON.stringify({
            version: 1,
            records: [{ section: 'project_scopes', value: JSON.stringify({ id: 'common', title: 'Common', title_key: 'common', description: '', revision: 1, created_at: '2026-01-01' }) }],
          })),
        },
        { path: 'registry/memory.json', data: ENCODER.encode('{broken-memory') },
      ], { hasEditorState: true, namespace: 'site-a' });
      expect(await postArchive(badMemory)).toEqual({ status: 422, code: 'BACKUP_INTEGRITY_ERROR' });

      const badRebaseRoots = await buildArchive([
        {
          path: 'registry/site.json',
          data: ENCODER.encode(JSON.stringify({
            version: 1,
            records: [
              { section: 'project_scopes', value: JSON.stringify({ id: 'common', title: 'Common', title_key: 'common', description: '', revision: 1, created_at: '2026-01-01' }) },
              { section: 'resource_ownership', value: JSON.stringify({ resource_id: 'home', kind: 'pages', lookup_key: 'pages/home', incarnation: 'inc-1', scope_id: 'common', access_version: 1, state: 'live' }) },
              { section: 'project_content_entities', value: JSON.stringify({ resource_id: 'home', kind: 'pages', name: 'home', live_rev: 1, next_rev: 2, locked: 0, type: null, endpoint: null, names_json: null, deleted: 0 }) },
              { section: 'project_content_versions', value: JSON.stringify({ resource_id: 'home', rev: 1, status: 'published', blob_key: `blobs/${sha256Hex(ENCODER.encode('{}'))}.json`, blob_sha256: sha256Hex(ENCODER.encode('{}')), pattern: '/', roots_entry_json: '{broken-roots', created_at_ms: 1 }) },
            ],
          })),
        },
        { path: `content/blobs/${sha256Hex(ENCODER.encode('{}'))}.json`, data: ENCODER.encode('{}') },
      ], { hasEditorState: true, namespace: 'site-a' });
      expect(await postArchive(badRebaseRoots)).toEqual({ status: 422, code: 'BACKUP_INTEGRITY_ERROR' });
    } finally {
      db.close();
    }
  });

  it('rewrites roots_entry_json (root and variantPrefabs) and both history before/after during rebaseSiteArchive', () => {
    const pageBlob = contentBlobOf({
      id: 'home',
      reference: 'site-a@live/hero/prefab',
      children: [{ id: 'slot', reference: 'site-a@live/abBanner/prefab', children: [] }],
      history: [{
        before: { reference: 'site-a@live/beforePrefab/prefab', children: [] },
        after: { reference: 'site-a@live/afterPrefab/prefab', children: [] },
      }],
    });
    const rootsEntry = {
      root: 'site-a@live/hero/prefab',
      refs: ['@mosetta/ui-kit-react@1.0.0/box/component'],
      variantPrefabs: ['site-a@live/abBanner/prefab', 'external@live/shared/prefab'],
    };
    const state = new SiteRegistryState([
      {
        section: 'project_content_versions',
        value: JSON.stringify({
          resource_id: 'home',
          rev: 1,
          status: 'published',
          blob_key: pageBlob.key,
          blob_sha256: pageBlob.sha256,
          pattern: '/',
          roots_entry_json: JSON.stringify(rootsEntry),
          created_at_ms: 10,
        }),
      },
    ]);
    const files = new Map<string, Uint8Array>([[`content/${pageBlob.key}`, pageBlob.bytes]]);

    const rebased = rebaseSiteArchive(state, files, 'site-a', 'site-b');
    const versionRow = rebased.rows.get('project_content_versions')![0];
    const rebasedRoots = JSON.parse(String(versionRow.roots_entry_json)) as Record<string, unknown>;
    expect(rebasedRoots).toEqual({
      root: 'site-b@live/hero/prefab',
      refs: ['@mosetta/ui-kit-react@1.0.0/box/component'],
      variantPrefabs: ['site-b@live/abBanner/prefab', 'external@live/shared/prefab'],
    });
    expect(routeVariantFields(rebasedRoots, { abBanner: { variants: ['@mosetta/experiments:hero-ab'] } }, 'site-b')).toEqual({
      variants: ['@mosetta/experiments:hero-ab'],
    });

    const rebasedDoc = JSON.parse(DECODER.decode(files.get(`content/${String(versionRow.blob_key)}`))) as {
      history: [{ before: { reference: string }; after: { reference: string } }];
    };
    expect(rebasedDoc.history[0].before.reference).toBe('site-b@live/beforePrefab/prefab');
    expect(rebasedDoc.history[0].after.reference).toBe('site-b@live/afterPrefab/prefab');
  });

  it('handles HTTP 412 idempotent retry, conflict, and transport failures in S3BackupBucketClient.putSiteFile', async () => {
    const existing = ENCODER.encode('same-bytes');
    const different = ENCODER.encode('other-bytes');
    const makeClient = (putStatus: number, stored: Uint8Array | null) => new S3BackupBucketClient({
      endpoint: 'http://storage.local:3900',
      credentials: { accessKeyId: 'k', secretAccessKey: 's' },
      fetch: (_input, init) => {
        if ((init?.method ?? 'GET') === 'PUT') return Promise.resolve(new Response(null, { status: putStatus }));
        if (!stored) return Promise.resolve(new Response('not found', { status: 404 }));
        return Promise.resolve(new Response(new Uint8Array(stored), { status: 200, headers: { etag: '"prior-etag"' } }));
      },
    });

    await expect(makeClient(412, existing).putSiteFile({ bucket: 'b', key: 'k', bytes: existing })).resolves.toBe('prior-etag');
    await expect(makeClient(412, different).putSiteFile({ bucket: 'b', key: 'k', bytes: existing })).rejects.toBeInstanceOf(BackupConfigError);
    await expect(makeClient(500, null).putSiteFile({ bucket: 'b', key: 'k', bytes: existing })).rejects.toBeInstanceOf(BackupTransportError);
  });
});
