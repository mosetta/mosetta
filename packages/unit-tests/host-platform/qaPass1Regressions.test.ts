import { describe, expect, it } from 'vitest';
import { BackupIntegrityError } from '../../host-platform/src/portability/errors';
import { verifySiteArchive } from '../../host-platform/src/portability/siteArchiveVerification';
import { handleSiteImport } from '../../host-platform/src/platform/sitePortabilityHttp';
import { MediaAuthError } from '../../media/src/errors';
import { MediaLibrary } from '../../media/src/mediaLibrary';
import { MediaResourceGate } from '../../media/src/mediaResourceGate';
import { gzip } from '../../tar/src/tar.mjs';
import { RESERVED_SUBDOMAINS, paletteBrandIssue, subdomainIssue } from '../../tenancy/src/tenancy';
import { creationFixture } from '../platform/platformCreationFixture';

describe('PM-0102 QA Pass 1 regressions', () => {
  it('reserves platform infrastructure subdomains code, idp, landing, and ide', () => {
    for (const reserved of ['code', 'idp', 'landing', 'ide']) {
      expect(RESERVED_SUBDOMAINS.has(reserved), reserved).toBe(true);
      expect(subdomainIssue(reserved), reserved).toBe('reserved by the platform');
      expect(paletteBrandIssue(reserved), reserved).toBe('reserved by the platform');
    }
  });

  it('returns INVALID_SUBDOMAIN rather than INVALID_REQUEST for reserved and malformed site names', async () => {
    const f = await creationFixture();
    const creation = f.creation();
    for (const bad of ['code', 'api', 'idp', 'a', '-bad', 'bad-', 'a--b', 'bad_slug']) {
      const result = await creation.create({
        requestId: crypto.randomUUID(),
        subdomain: bad,
      });
      expect(result, `subdomain "${bad}"`).toEqual({ ok: false, code: 'INVALID_SUBDOMAIN' });
    }
  });

  it('requires authentication before validating media library actions (401 before 400)', async () => {
    const f = await creationFixture();
    const gate = new MediaResourceGate({
      database: f.sql,
      projectId: f.projectId,
      authority: null,
      continuations: {} as never,
      storage: {} as never,
    });
    const library = new MediaLibrary(gate);

    await expect(library.run({})).rejects.toSatisfy((error: unknown) => (
      error instanceof MediaAuthError && error.status === 401
    ));
    await expect(library.run({ action: 'unknownAction' })).rejects.toSatisfy((error: unknown) => (
      error instanceof MediaAuthError && error.status === 401
    ));
    await expect(library.run({ action: 'delete', resourceId: 'bad', incarnation: 'bad' })).rejects.toSatisfy((error: unknown) => (
      error instanceof MediaAuthError && error.status === 401
    ));
  });

  it('maps corrupt gzip and non-tar site archives to 422 BACKUP_INTEGRITY_ERROR instead of 500', async () => {
    const randomBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    await expect(verifySiteArchive(randomBytes, undefined, () => true)).rejects.toBeInstanceOf(BackupIntegrityError);

    const notTarGzip = await gzip(new TextEncoder().encode('plain text not a tar archive'));
    await expect(verifySiteArchive(notTarGzip, undefined, () => true)).rejects.toBeInstanceOf(BackupIntegrityError);

    const res = await handleSiteImport(
      new Request('https://platform.test/__mosetta__/site-import', {
        method: 'POST',
        headers: { 'content-type': 'application/gzip' },
        body: randomBytes,
      }),
      {
        exportSite: () => Promise.reject(new Error('unused')),
        importSite: async (bytes) => {
          await verifySiteArchive(bytes, undefined, () => true);
          return { targetProjectId: 'p', sourceSubdomain: 's', contentFilesRestored: 0, mediaFilesRestored: 0, appDatabaseRestored: false };
        },
      },
      true,
    );
    expect(res.status).toBe(422);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('BACKUP_INTEGRITY_ERROR');
  });
});
