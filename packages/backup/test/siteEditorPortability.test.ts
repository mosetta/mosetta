import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { contentBlobOf } from '../../content/src/manifest';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { SqlContentManifest } from '../../tenancy/src/resources/sqlContentManifest';
import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
import { d1Like } from '../../tenancy/test/sqlite';
import type { IResourceAuthorityCheck } from '../../tenancy/src/resources/model';
import { sha256Hex } from '../src/manifest';
import { SitePortabilityService } from '../src/siteArchive';
import type { ISitePortabilityConfig } from '../src/siteArchive';

describe('site portability across project IDs', () => {
  it('restores two editable pages, their history and draft bytes, and protects a subsequently edited destination', async () => {
    const raw = new DatabaseSync(':memory:');
    try {
      raw.exec('PRAGMA foreign_keys=ON');
      for (const step of REGISTRY_MIGRATIONS) raw.exec(step.sql);
      const sql = d1Like(raw);
      const objects = new Map<string, Uint8Array>();
      const ids = ['source', 'target'];
      const at = Math.floor(Date.now() / 1000);
      for (const id of ids) {
        raw.prepare('INSERT INTO projects(id,subdomain,status,ready,mode,storage_prefix,created_at) VALUES(?,?,\'active\',1,\'shared\',?,\'2026-01-01\')').run(id, id, `projects/${id}/`);
        raw.prepare('INSERT INTO project_access_versions(project_id,revision) VALUES(?,1)').run(id);
        raw.prepare('INSERT INTO project_scopes(project_id,id,title,title_key,created_at) VALUES(?,\'common\',\'Common\',\'common\',\'2026-01-01\')').run(id);
      }
      raw.exec('INSERT INTO users (id,via,login,created_at) VALUES (\'target-owner\',\'test\',\'owner\',\'2026-01-01\')');
      raw.prepare('INSERT INTO identity_sessions(id,person_id,kind,label,created_at,expires_at) VALUES (\'target-session\',\'target-owner\',\'session\',\'Editor\',?,?)').run(at - 5, at + 600);
      const source = contentBlobOf({ title: 'Published page' });
      const draft = contentBlobOf({ title: 'Draft only' });
      for (const [id, blob] of [['home', source], ['work', draft]] as const) {
        objects.set(`content/projects/source/${blob.key}`, blob.bytes);
        raw.prepare('INSERT INTO resource_ownership VALUES(\'source\',?,\'pages\',?,?, \'common\',1,\'live\')').run(id, `pages/${id}`, `inc-${id}`);
        raw.prepare('INSERT INTO project_content_entities(project_id,resource_id,kind,name,live_rev,next_rev) VALUES(\'source\',?,\'pages\',?,?,?)').run(id, id, id === 'home' ? 1 : null, id === 'home' ? 2 : 1);
      }
      raw.prepare('INSERT INTO project_content_versions VALUES (\'source\',\'home\',1,\'published\',?,?,\'/\',NULL,10)').run(source.key, source.sha256);
      raw.prepare('INSERT INTO project_content_drafts VALUES (\'source\',\'work\',\'draft-work\',1,NULL,?,?,\'2026-01-01\',\'Draft\',\'/work\',10)').run(draft.key, draft.sha256);
      raw.exec('INSERT INTO project_content_heads(project_id,revision,generation) VALUES (\'source\',1,\'generation-source\')');
      const adapter = {
        listAll: (bucket: string, prefix: string) => Promise.resolve([...objects.keys()].filter((k)=>k.startsWith(bucket + '/' + prefix)).map((k)=>({ key: k.slice(bucket.length + 1) }))),
        getBytes: (bucket: string, key: string) => Promise.resolve(objects.has(bucket + '/' + key) ? { bytes: objects.get(bucket + '/' + key)!, contentType: 'application/json' } : null),
        putSiteFile: ({ bucket, key, bytes }: { bucket: string; key: string; bytes: Uint8Array }) => {
          const dest = bucket + '/' + key;
          if (objects.has(dest)) expect(objects.get(dest)).toEqual(bytes);
          objects.set(dest, bytes);
          return Promise.resolve(sha256Hex(bytes));
        },
      };
      const service = new SitePortabilityService({ projectsBucket: 'content', cdnBucket: 'cdn', s3: adapter,
        sqld: { registryDatabase: ()=>sql, listProjects: ()=>Promise.resolve(ids.map((id)=>({ id, subdomain: id, namespace: id, palettes: [] }))), dumpNamespace: ()=>Promise.resolve(null) },
      } as unknown as ISitePortabilityConfig);
      const archive = await service.exportSite('source');
      const target = { targetProjectId: 'target' };
      expect((await service.importSite(archive.archiveBytes, target)).editorStateRestored).toBe(true);
      expect((await service.importSite(archive.archiveBytes, target)).editorStateRestored).toBe(true);
      const editor = new SqlContentManifest(sql);
      expect((await editor.readVersion('target', 'pages', 'home', 1))?.blobKey).toBe(source.key);
      expect((await editor.readDraft('target', 'pages', 'work', 'draft-work'))?.blobKey).toBe(draft.key);
      expect(objects.get('content/projects/target/' + draft.key)).toEqual(draft.bytes);
      const catalogs = new SqlProjectResourceCatalogues(sql);
      const key = 'b'.repeat(64);
      await catalogs.bindSource('target', (await catalogs.source('target')).sourceGeneration, key);
      const witness = await catalogs.materialize(await catalogs.source('target'), key, [{ name: 'content.edit', target: 'resource' }, { name: 'content.publish', target: 'resource' }], Date.now(), Date.now() + 60_000);
      const authority = (): IResourceAuthorityCheck => ({
        catalogue: witness.witness, accessRevision: Number(raw.prepare('SELECT revision FROM project_access_versions WHERE project_id=\'target\'').get()?.revision),
        proof: { issuer: 'https://test.invalid', audience: 'test', personId: 'target-owner', sessionId: 'target-session', tokenId: 'test', kind: 'session', issuedAt: at - 1, expiresAt: at + 300, via: [] },
        checkedAtMs: Date.now(), decisionDeadlineMs: Date.now() + 30_000, sourceDeadlineMs: Date.now() + 60_000, cacheable: true, ceilingDigest: 'a'.repeat(64),
      });
      for (const id of ['work', 'home']) {
        const edited = contentBlobOf({ title: 'Edited ' + id });
        objects.set('content/projects/target/' + edited.key, edited.bytes);
        const result = await editor.publish(authority(), { projectId: 'target', resourceId: id, incarnation: 'inc-' + id, accessVersion: 1,
          blobKey: edited.key, blobSha256: edited.sha256, pattern: id === 'work' ? '/work' : '/', generation: 'gen-edited-' + id,
          ...(id === 'work' ? { draftId: 'draft-work', expectedDraftSeq: 1 } : {}),
        });
        expect(result.ok).toBe(true);
      }
      await expect(service.importSite(archive.archiveBytes, target)).rejects.toThrow(/conflict/);
      expect((await editor.readVersion('source', 'pages', 'home', 1))?.blobKey).toBe(source.key);
    } finally {
      raw.close();
    }
  });
});
