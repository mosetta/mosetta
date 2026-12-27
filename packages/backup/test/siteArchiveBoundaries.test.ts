import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { gzip, writeTar } from '@mosetta/tar';
import { d1Like, migrated } from '../../tenancy/test/sqlite';
import { LEGACY_SITE_ARCHIVE_FORMAT, SITE_ARCHIVE_FORMAT, sha256Hex } from '../src/manifest';
import { SitePortabilityService } from '../src/siteArchive';
import type { ISitePortabilityConfig } from '../src/siteArchive';

const PNG_FIXTURE = new Uint8Array(readFileSync(new URL('../../media/test/fixtures/signature.png', import.meta.url)));

async function archive(
  paths: (string | { path: string; data: Uint8Array; contentType?: string })[],
  projectId = 'source',
  legacy = false,
) {
  const encoder = new TextEncoder();
  const entries = paths.map((entry) => typeof entry === 'string'
    ? { name: entry, data: encoder.encode('local fixture'), contentType: undefined }
    : { name: entry.path, data: entry.data, contentType: entry.contentType });
  const manifest = {
    format: legacy ? LEGACY_SITE_ARCHIVE_FORMAT : SITE_ARCHIVE_FORMAT, ...(!legacy && { hasEditorState: false }), projectId,
    hasAppDatabase: entries.some(({ name }) => name === 'db/app.sql'),
    files: entries.map(({ name, data, contentType }) => ({
      path: name, bytes: data.length, sha256: sha256Hex(data), ...(contentType ? { contentType } : {}),
    })),
  };
  return gzip(writeTar([
    ...entries.map(({ name, data }) => ({ name, data })),
    { name: 'manifest.json', data: encoder.encode(JSON.stringify(manifest)) },
  ]));
}

describe('site archive preflight', () => {
  it('validates the whole archive and both project IDs before any restore operation', async () => {
    const putSiteFile = vi.fn();
    const restoreNamespace = vi.fn();
    const db = migrated();
    try {
      const importer = new SitePortabilityService({
        projectsBucket: 'projects', cdnBucket: 'cdn', s3: { getBytes: () => Promise.resolve(null), putSiteFile },
        sqld: { restoreNamespace, registryDatabase: () => d1Like(db) },
      } as unknown as ISitePortabilityConfig);
      for (const invalid of ['content//page.json', 'content/./page', 'media/__mosetta_media__/staging/file', 'content/good']) {
        await expect(importer.importSite(await archive(['db/app.sql', 'content/good', invalid]))).rejects.toThrow();
      }
      const valid = await archive(['content/folder/notes%2Fpage', { path: 'media/photo.png', data: PNG_FIXTURE, contentType: 'image/png' }]);
      await expect(importer.importSite(valid, { targetProjectId: 'target/sub' })).rejects.toThrow();
      await expect(importer.importSite(await archive(['db/app.sql'], 'Source'))).rejects.toThrow();
      expect(restoreNamespace).not.toHaveBeenCalled();
      expect(putSiteFile).not.toHaveBeenCalled();
      expect((await importer.importSite(valid, { targetProjectId: 'target' })).editorStateRestored).toBe(false);
      expect(putSiteFile.mock.calls.map(([r]) => [r.bucket, r.key])).toEqual([
        ['projects', 'projects/target/folder/notes%2Fpage'], ['cdn', 'projects/target/photo.png'],
      ]);
      expect((await importer.importSite(await archive(['content/old-page'], 'source', true))).editorStateRestored).toBe(false);
    } finally {
      db.close();
    }
  });

  it('leaves legacy objects untouched when the import coordinator is unavailable', async () => {
    const putSiteFile = vi.fn();
    const db = migrated('0006_site_import_objects.sql');
    try {
      const importer = new SitePortabilityService({
        projectsBucket: 'projects', cdnBucket: 'cdn', s3: { getBytes: () => Promise.resolve(null), putSiteFile },
        sqld: { registryDatabase: () => d1Like(db) },
      } as unknown as ISitePortabilityConfig);
      const legacy = await archive(['content/page'], 'source', true);
      await expect(importer.importSite(legacy, { targetProjectId: 'target' })).rejects.toThrow('site_archive_object_digests');
      expect(putSiteFile).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });
});
