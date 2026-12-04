import { gunzip, gzip, parseTar, writeTar } from '@mosetta/tar';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { SqlMediaResources } from '../../tenancy/src/resources/sqlMediaResources';
import { d1Like } from '../../tenancy/test/sqlite';
import { sha256Hex } from '../src/manifest';
import { SitePortabilityService } from '../src/siteArchive';
import type { ISitePortabilityConfig } from '../src/siteArchive';

async function archiveWithWrongMediaType(archive: Uint8Array): Promise<Uint8Array> {
  const members = new Map(parseTar(await gunzip(archive)).map(({ name, data }) => [name, data]));
  const registryPath = 'registry/site.json';
  const registry = JSON.parse(new TextDecoder().decode(members.get(registryPath))) as { records: { section: string; value: string }[] };
  const saved = registry.records.find((row) => row.section === 'media_saved_resources')!;
  const entry = JSON.parse(saved.value) as { content_type: string };
  entry.content_type = 'video/mp4';
  saved.value = JSON.stringify(entry);
  const updated = new TextEncoder().encode(JSON.stringify(registry));
  members.set(registryPath, updated);
  const manifest = JSON.parse(new TextDecoder().decode(members.get('manifest.json'))) as { files: { path: string; bytes: number; sha256: string }[] };
  const file = manifest.files.find((r) => r.path === registryPath)!;
  file.bytes = updated.length;
  file.sha256 = sha256Hex(updated);
  members.set('manifest.json', new TextEncoder().encode(JSON.stringify(manifest)));
  return gzip(writeTar([...members].map(([name, data]) => ({ name, data }))));
}

describe('portable managed media', () => {
  it.each(['published', 'sealed'])('restores a %s release into registered destination stores and rebuilds the media ledger', async (approval) => {
    const raw = new DatabaseSync(':memory:');
    try {
      raw.exec('PRAGMA foreign_keys=ON');
      for (const step of REGISTRY_MIGRATIONS) raw.exec(step.sql);
      const sql = d1Like(raw);
      const ids = ['source', 'target'];
      for (const id of ids) {
        raw.prepare(`INSERT INTO projects(id,subdomain,status,ready,mode,storage_bucket,storage_prefix,created_at)
          VALUES(?,?,'active',1,'shared',?,?,'2026-01-01')`).run(id, id, 'private-' + id, 'sites/' + id + '/');
        raw.prepare('UPDATE project_resource_catalogues SET source_key=? ,source_generation=? WHERE project_id=?')
          .run((id === 'target' ? 'b' : 'a').repeat(64), id === 'target' ? 3 : 1, id);
        raw.prepare('INSERT INTO project_media_storage_bindings VALUES (?,?,?,?,?,?,?,?,?,?,1)').run(
          id, 'store-' + id, 'shared', 'c'.repeat(64), 'https://storage.local:3900/',
          'private-' + id, 'sites/' + id + '/', 'public-' + id, 'public/' + id + '/', 'https://' + id + '.example.test/files/',
        );
      }
      raw.exec(`INSERT INTO project_scopes(project_id,id,title,title_key,created_at) VALUES('source','common','Common','common','2026-01-01');
        INSERT INTO resource_ownership VALUES('source','asset','media','media/asset','inc-asset','common',1,'live');`);
      const bytes = new Uint8Array(readFileSync(new URL('../../media/test/fixtures/signature.png', import.meta.url)));
      const hash = sha256Hex(bytes);
      const savedKey = (id: string) => 'saved/' + id + '/asset/inc-asset/' + hash;
      const finalKey = 'media/2026/01/picture.png';
      raw.prepare('INSERT INTO media_saved_resources VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run('source', 'asset', 'inc-asset', 'source-completion', 'a'.repeat(64), 1, savedKey('source'), 'old-private', hash, bytes.length, 'image/png', null, finalKey);
      raw.prepare('INSERT INTO media_resource_publications VALUES(?,?,?,?,?,?,?,?,?)')
        .run('source', 'asset', 'inc-asset', 'source-operation', 'source-digest', 'https://source.example.test/files/' + finalKey, approval === 'published' ? 'old-public' : null, approval === 'published' ? 'old-request' : null, approval);
      const deployed = new Map<string, Uint8Array>([
        ['private-source/sites/source/__mosetta_media__/' + savedKey('source'), bytes],
        ['private-source/sites/source/settings.json', Uint8Array.of(42)],
        ['private-source/sites/source/__mosetta_media__/staging/unused', Uint8Array.of(42)],
      ]);
      if (approval === 'published') deployed.set('public-source/public/source/' + finalKey, bytes);
      let loseReply = true;
      const adapter = {
        endpoint: 'http://storage.local:3900',
        listAll: (bucket: string, prefix: string) => Promise.resolve([...deployed.keys()].filter((k) => k.startsWith(bucket + '/' + prefix)).map((k) => ({ key: k.slice(bucket.length + 1) }))),
        getBytes: (bucket: string, key: string) => Promise.resolve(deployed.has(bucket + '/' + key) ? {
          bytes: deployed.get(bucket + '/' + key), contentType: 'application/octet-stream', etag: 'target-' + bucket,
        } : null),
        putSiteFile: ({ bucket, key, bytes: data }: { bucket: string; key: string; bytes: Uint8Array }) => {
          if (bucket === 'public-target' && loseReply) {
            expect(raw.prepare('SELECT state FROM media_resource_publications WHERE project_id=\'target\'').get()?.state).toBe('sealed');
            deployed.set(bucket + '/' + key, data);
            loseReply = false;
            throw new Error('Public write acknowledgement lost');
          }
          deployed.set(bucket + '/' + key, data);
          return Promise.resolve('target-' + bucket);
        },
      };
      const service = new SitePortabilityService({
        projectsBucket: 'default-projects', cdnBucket: 'default-cdn', s3: adapter,
        sqld: { registryDatabase: () => sql, listProjects: () => Promise.resolve(ids.map((id) => ({ id, subdomain: id, namespace: id, palettes: [] }))), dumpNamespace: () => Promise.resolve(null) },
      } as unknown as ISitePortabilityConfig);
      const archive = await service.exportSite('source');
      const wrongType = await archiveWithWrongMediaType(archive.archiveBytes);
      await expect(service.importSite(wrongType, { targetProjectId: 'target' })).rejects.toThrow('declared format');
      expect([...deployed.keys()].some((key) => key.startsWith('private-target/') || key.startsWith('public-target/'))).toBe(false);
      expect(archive.manifest.files.map((file) => file.path)).not.toContain('content/__mosetta_media__/staging/unused');
      await expect(service.importSite(archive.archiveBytes, { targetProjectId: 'target' })).rejects.toThrow('acknowledgement lost');
      expect((await service.importSite(archive.archiveBytes, { targetProjectId: 'target' })).editorStateRestored).toBe(true);
      const resources = new SqlMediaResources(sql);
      expect(await resources.saved('target', 'asset')).toMatchObject({
        savedKey: savedKey('target'), savedVersion: 'target-private-target', sourceKey: 'b'.repeat(64), sourceGeneration: 3, sha256: hash,
      });
      expect(await resources.publication('target', 'asset')).toMatchObject({
        publicVersion: 'target-public-target', publicUrl: 'https://target.example.test/files/' + finalKey, state: 'published',
      });
      expect(deployed.get('private-target/sites/target/__mosetta_media__/' + savedKey('target'))).toEqual(bytes);
      expect(deployed.get('public-target/public/target/' + finalKey)).toEqual(bytes);
      expect(deployed.get('private-target/sites/target/settings.json')).toEqual(Uint8Array.of(42));
      await expect(service.importSite(archive.archiveBytes, { targetProjectId: 'target' })).resolves.toMatchObject({ editorStateRestored: true });
    } finally {
      raw.close();
    }
  });
});
