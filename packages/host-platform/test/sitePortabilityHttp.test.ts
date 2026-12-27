import { gzip } from '@mosetta/tar';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '@mosetta/core';
import type { ISqlDatabase } from '@mosetta/tenancy';
import {
  handleSiteExport,
  handleSiteImport,
  SITE_EXPORT_PATH,
  SITE_IMPORT_MAX_BYTES,
  SITE_IMPORT_PATH,
  SITE_WORD_RE,
} from '../src/platform';
import type { ISitePortabilityHere } from '../src/platform';
import { platformRoutes } from '../src/platform/project';
import type { IProjectConfig } from '../src/platform/project';
import { SiteArchiveObjects } from '../src/portability/siteArchiveObjects';
import type { ISitePortabilityConfig } from '../src/portability/siteArchive';
import { SITE_ARCHIVE_MAX_UNCOMPRESSED_BYTES, verifySiteArchive } from '../src/portability/siteArchiveVerification';
import { boundedHostConfig } from '../src/host/hostHeaders';

describe('sitePortabilityHttp', () => {
  it('checks universal access in the presented project ceiling on both archive routes', async () => {
    const port = { exportSite: vi.fn().mockResolvedValue({ archiveBytes: new Uint8Array([1]), filename: 'site.tar.gz' }),
      importSite: vi.fn().mockResolvedValue({}) };
    const route = async (path: string, projectId: string, permission: string) => {
      const current = { scopeIds: [], may: [{ projectId, permission, scopeId: '*' }] };
      const caller = { person: { id: 'alice', login: 'Alice', via: 'test' }, proof: { via: [] }, current };
      const config = await boundedHostConfig({ projectId: 'site-a', sitePortability: port,
        identity: { caller: () => Promise.resolve(caller) } } as unknown as IProjectConfig);
      return platformRoutes.serve(new Request('https://site.test' + path,
        path === SITE_IMPORT_PATH ? { method: 'POST', body: new Uint8Array([1]) } : {}), config);
    };
    for (const path of [SITE_IMPORT_PATH, SITE_EXPORT_PATH]) {
      expect((await route(path, 'site-a', 'secrets.manage'))?.status).toBe(403);
      expect((await route(path, 'site-b', '*'))?.status).toBe(403);
    }
    expect(port.importSite).not.toHaveBeenCalled();
    expect(port.exportSite).not.toHaveBeenCalled();
    for (const path of [SITE_IMPORT_PATH, SITE_EXPORT_PATH]) expect((await route(path, 'site-a', '*'))?.status).toBe(200);
  });
  it('allows site-export and site-import through SITE_WORD_RE', () => {
    expect(SITE_WORD_RE.test('/__mosetta__/sites/demo-shop/secrets')).toBe(true);
    expect(SITE_WORD_RE.test('/__mosetta__/sites/demo-shop/site-export')).toBe(true);
    expect(SITE_WORD_RE.test('/__mosetta__/sites/demo-shop/site-import')).toBe(true);
    expect(SITE_WORD_RE.test('/__mosetta__/sites/demo-shop/other')).toBe(false);
  });

  it('enforces owner permissions and streams .tar.gz on export and JSON summary on import', async () => {
    const sampleArchive = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]);
    let receivedBytes: Uint8Array | null = null;
    const here: ISitePortabilityHere = {
      exportSite: () => Promise.resolve({ archiveBytes: sampleArchive, filename: 'my-shop.mosetta-site.tar.gz' }),
      importSite: (bytes) => {
        receivedBytes = bytes;
        return Promise.resolve({
          targetProjectId: 'p-1',
          sourceSubdomain: 'old-shop',
          contentFilesRestored: 4,
          mediaFilesRestored: 2,
          appDatabaseRestored: true,
        });
      },
    };

    // Non-owner rejected with 403.
    const deniedExport = await handleSiteExport(new Request(`https://s.example${SITE_EXPORT_PATH}`), here, false);
    expect(deniedExport.status).toBe(403);
    const deniedImport = await handleSiteImport(new Request(`https://s.example${SITE_IMPORT_PATH}`, { method: 'POST', body: sampleArchive }), here, false);
    expect(deniedImport.status).toBe(403);

    // Missing port returns 501.
    const unavail = await handleSiteExport(new Request(`https://s.example${SITE_EXPORT_PATH}`), null, true);
    expect(unavail.status).toBe(501);

    // Owner export returns gzip bytes with Content-Disposition.
    const okExport = await handleSiteExport(new Request(`https://s.example${SITE_EXPORT_PATH}`), here, true);
    expect(okExport.status).toBe(200);
    expect(okExport.headers.get('content-type')).toBe('application/gzip');
    expect(okExport.headers.get('content-disposition')).toContain('my-shop.mosetta-site.tar.gz');
    expect(new Uint8Array(await okExport.arrayBuffer())).toEqual(sampleArchive);

    // Empty body returns 400; oversized Content-Length returns 413.
    const emptyImport = await handleSiteImport(new Request(`https://s.example${SITE_IMPORT_PATH}`, { method: 'POST', body: new Uint8Array() }), here, true);
    expect(emptyImport.status).toBe(400);
    const tooLarge = await handleSiteImport(new Request(`https://s.example${SITE_IMPORT_PATH}`, {
      method: 'POST',
      headers: { 'content-length': String(SITE_IMPORT_MAX_BYTES + 1) },
      body: sampleArchive,
    }), here, true);
    expect(tooLarge.status).toBe(413);

    // Valid import returns summary JSON.
    const okImport = await handleSiteImport(new Request(`https://s.example${SITE_IMPORT_PATH}`, { method: 'POST', body: sampleArchive }), here, true);
    expect(okImport.status).toBe(200);
    expect(await okImport.json()).toMatchObject({ ok: true, targetProjectId: 'p-1', contentFilesRestored: 4, appDatabaseRestored: true });
    expect(receivedBytes).toEqual(sampleArchive);

    // AppError integrity error maps cleanly to 422.
    const brokenHere: ISitePortabilityHere = {
      exportSite: here.exportSite,
      importSite: () => Promise.reject(new AppError({ appErrorType: 'BACKUP_INTEGRITY_ERROR', message: 'corrupt archive', status: 422 })),
    };
    const badRes = await handleSiteImport(new Request(`https://s.example${SITE_IMPORT_PATH}`, { method: 'POST', body: sampleArchive }), brokenHere, true);
    expect(badRes.status).toBe(422);
  });

  it('excludes external-catalog-releases/*/private/** from SiteArchiveObjects.exportFiles (PM-0129)', async () => {
    const encoder = new TextEncoder();
    const stored = new Map<string, Uint8Array>([
      ['projects/site-1/pages/home/page.json', encoder.encode('{"live":1}')],
      ['projects/site-1/external-catalog-releases/tag-abc/public/@acme/demo@1.0.0/hello/hello.component.js', encoder.encode('/* public */')],
      ['projects/site-1/external-catalog-releases/tag-abc/private/index.json', encoder.encode('{"secret":true}')],
      ['projects/site-1/external-catalog-releases/tag-abc/private/@victim/billing@1.0.0/billing/billing.server.mjs', encoder.encode('export const secret = 42;')],
    ]);
    const fetchedKeys: string[] = [];
    const cfg = {
      projectsBucket: 'projects',
      cdnBucket: 'cdn',
      s3: {
        endpoint: 'https://s3.test',
        listAll: (bucket: string, prefix: string) => Promise.resolve(
          bucket === 'projects'
            ? [...stored.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key }))
            : [],
        ),
        getBytes: (_bucket: string, key: string) => {
          fetchedKeys.push(key);
          const bytes = stored.get(key);
          return Promise.resolve(bytes ? { bytes, contentType: 'application/octet-stream', etag: '"e1"' } : null);
        },
        putSiteFile: vi.fn(),
      },
    } as unknown as ISitePortabilityConfig;
    const objects = SiteArchiveObjects.openLegacy(cfg, {} as ISqlDatabase, 'site-1');
    const exported: string[] = [];
    await objects.exportFiles((path) => {
      exported.push(path);
    }, null);
    expect(exported.sort()).toEqual([
      'content/external-catalog-releases/tag-abc/public/@acme/demo@1.0.0/hello/hello.component.js',
      'content/pages/home/page.json',
    ]);
    expect(fetchedKeys.some((key) => key.includes('/private/'))).toBe(false);
  });

  it('aborts chunked POST /__mosetta__/site-import streams exceeding SITE_IMPORT_MAX_BYTES without Content-Length', async () => {
    let chunksProduced = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024); // 1 MiB
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksProduced += 1;
        controller.enqueue(chunk);
        if (chunksProduced > 200) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const importSite = vi.fn();
    const here: ISitePortabilityHere = {
      exportSite: vi.fn(),
      importSite,
    };
    const req = new Request(`https://s.example${SITE_IMPORT_PATH}`, {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const res = await handleSiteImport(req, here, true);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: { code: 'ARCHIVE_TOO_LARGE' } });
    expect(cancelled).toBe(true);
    expect(chunksProduced).toBeLessThanOrEqual(105);
    expect(importSite).not.toHaveBeenCalled();
  });

  it('rejects gzip bombs and malformed negative-size tar headers in verifySiteArchive with BackupIntegrityError (422)', async () => {
    const encoder = new TextEncoder();
    // 1. Gzip bomb (> SITE_ARCHIVE_MAX_UNCOMPRESSED_BYTES uncompressed, ~100 KiB compressed)
    const bombBytes = await gzip(new Uint8Array(SITE_ARCHIVE_MAX_UNCOMPRESSED_BYTES + 1024 * 1024));
    expect(bombBytes.byteLength).toBeLessThan(512 * 1024);
    await expect(verifySiteArchive(bombBytes, 'site-1', () => true)).rejects.toMatchObject({
      appErrorType: 'BACKUP_INTEGRITY_ERROR',
    });

    // 2. Negative tar size inside valid gzip (must reject cleanly without hanging)
    const block = new Uint8Array(512);
    block.set(encoder.encode('evil.txt'), 0);
    block.set(encoder.encode('0000644\0'), 100);
    block.set(encoder.encode('0000000\0'), 108);
    block.set(encoder.encode('0000000\0'), 116);
    block.set(encoder.encode('-1000\0'), 124);
    block.set(encoder.encode('00000000000\0'), 136);
    block.set(encoder.encode('        '), 148);
    block.set(encoder.encode('0'), 156);
    block.set(encoder.encode('ustar\0' + '00'), 257);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.set(encoder.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
    const badTarGz = await gzip(block);
    await expect(verifySiteArchive(badTarGz, 'site-1', () => true)).rejects.toMatchObject({
      appErrorType: 'BACKUP_INTEGRITY_ERROR',
    });
  });
});
