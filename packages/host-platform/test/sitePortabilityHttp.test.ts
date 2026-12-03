import { describe, expect, it, vi } from 'vitest';
import { AppError } from '@mosetta/core';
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
});
