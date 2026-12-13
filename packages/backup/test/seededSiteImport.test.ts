import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { contentBlobOf } from '../../content/src/manifest';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { SqlContentManifest } from '../../tenancy/src/resources/sqlContentManifest';
import { d1Like } from '../../tenancy/test/sqlite';
import { sha256Hex } from '../src/manifest';
import { SitePortabilityService } from '../src/siteArchive';
import type { ISitePortabilityConfig } from '../src/siteArchive';

const enc = new TextEncoder();
const dec = new TextDecoder();
type TArchiveStore = ISitePortabilityConfig['s3'];

function testStorage() {
  const keys = new Map<string, Uint8Array>();
  let interrupt = true;
  const store: TArchiveStore = {
    endpoint: 'https://storage.example',
    listAll: (bucket, prefix) => Promise.resolve([...keys.keys()].filter((k) => k.startsWith(bucket + '/' + prefix))
      .map((key) => ({ key: key.slice(bucket.length + 1) }))),
    getBytes: (bucket, key) => {
      const bytes = keys.get(`${bucket}/${key}`);
      return Promise.resolve(bytes ? { bytes, etag: sha256Hex(bytes) } : null);
    },
    putSiteFile: ({ bucket, key, bytes }) => {
      const prior = keys.get(`${bucket}/${key}`);
      if (prior) expect(prior).toEqual(bytes);
      keys.set(`${bucket}/${key}`, bytes);
      return Promise.resolve(sha256Hex(bytes));
    },
    replaceSiteFile: async (file, etag) => {
      if (interrupt) {
        interrupt = false;
        throw new Error('simulated manifest write interruption');
      }
      expect((await store.getBytes(file.bucket, file.key))?.etag).toBe(etag.replace(/^"|"$/g, ''));
      keys.set(`${file.bucket}/${file.key}`, file.bytes);
      return sha256Hex(file.bytes);
    },
  };
  return { keys, store };
}

function fixture(raw: DatabaseSync) {
  raw.exec('PRAGMA foreign_keys=ON');
  for (const step of REGISTRY_MIGRATIONS) raw.exec(step.sql);
  raw.exec(`INSERT INTO users (id,via,login,created_at) VALUES ('owner','test','owner','2026-01-01');
    INSERT INTO projects(id,subdomain,namespace,status,ready,mode,storage_prefix,created_at)
      VALUES ('source','source','source','active',1,'shared','projects/source/','2026-01-01'),
      ('target','target','target','active',1,'shared','projects/target/','2026-01-02');
    INSERT INTO project_scopes(project_id,id,title,title_key,created_at) VALUES
      ('source','common','Common','common','2026-01-01'),('target','common','Common','common','2026-01-02'),
      ('source','editorial','Editorial','editorial','2026-01-01');
    INSERT INTO project_roles VALUES ('source','reader','Reader','[{"permission":"content.read","scopeId":"editorial"}]','[]');
    UPDATE projects SET disabled_distributions='["@mosetta/blog-kit"]' WHERE id='source';
    INSERT INTO project_creations(id,request_id,person_id,project_id,template_project_id,request_digest,
      request_json,project_json,template_json,source_key,source_generation,proof_json,source_policy_json,nonce,state,created_at_ms)
      VALUES ('create-1','request-1','owner','target','template','digest','{}','{}','{}','key',1,'{}','{}','nonce','completed',1);
    INSERT INTO project_creation_steps VALUES ('create-1','4:bootstrap-content','step-1','digest','completed','{"entities":1}');`);
}

describe('import into a site created from the Cabinet starter template', () => {
  it('switches the pristine manifest with a conditional write and resumes after its interruption', async () => {
    using raw = new DatabaseSync(':memory:');
    fixture(raw);
    const db = d1Like(raw);
    const { keys, store } = testStorage();
    const content = new SqlContentManifest(db);
    const template = contentBlobOf({ reference: 'target@live/theme/prefab' });
    const main = contentBlobOf({ reference: 'source@live/theme/prefab', settings: { reference: 'source@live/opaque/prefab' } });
    const draft = contentBlobOf({ reference: 'source@live/theme/prefab', history: [
      { action: { reference: 'source@live/card/prefab' }, before: { reference: 'source@live/theme/prefab' } },
    ] });
    for (const [site, blob] of [['source', main], ['target', template]] as const) {
      raw.prepare('INSERT INTO resource_ownership VALUES (?,?,\'pages\',\'pages/home\',?,\'common\',1,\'live\')')
        .run(site, `${site}-page`, `${site}-inc`);
      raw.prepare('INSERT INTO project_content_entities(project_id,resource_id,kind,name,live_rev,next_rev) VALUES (?,?,\'pages\',\'home\',1,2)')
        .run(site, `${site}-page`);
      raw.prepare('INSERT INTO project_content_versions VALUES (?,?,1,\'published\',?,?,\'/\',\'{"refs":[]}\',10)')
        .run(site, `${site}-page`, blob.key, blob.sha256);
      raw.prepare('INSERT INTO project_content_heads(project_id,revision,generation,config_json) VALUES (?,1,?,?)')
        .run(site, `${site}-bootstrap`, JSON.stringify({ namespace: site }));
      const manifest = await content.buildManifest(site);
      const stored = enc.encode(JSON.stringify(manifest));
      keys.set(`content/projects/${site}/${blob.key}`, blob.bytes);
      keys.set(`content/projects/${site}/manifest.json`, stored);
      await content.markManifestSynced(site, manifest.revision, `"${sha256Hex(stored)}"`);
    }
    keys.set(`content/projects/source/${draft.key}`, draft.bytes);
    raw.prepare('INSERT INTO project_content_drafts VALUES (\'source\',\'source-page\',\'draft-1\',4,1,?,?,\'2026-01-01\',\'Draft\',\'/\',10)')
      .run(draft.key, draft.sha256);

    const archiveService = new SitePortabilityService({ s3: store, projectsBucket: 'content', cdnBucket: 'cdn',
      sqld: { registryDatabase: () => db } });
    const { archiveStream } = await archiveService.exportProject({ id: 'source', namespace: 'source', subdomain: 'source' });
    const bytes = new Uint8Array(await new Response(archiveStream).arrayBuffer());
    const target = { targetProjectId: 'target' };
    await expect(archiveService.importSite(bytes, target)).rejects.toThrow('manifest write interruption');
    expect(JSON.parse(dec.decode(keys.get('content/projects/target/manifest.json'))).generation).toBe('target-bootstrap');
    await expect(archiveService.importSite(bytes, target)).resolves.toMatchObject({ editorStateRestored: true });
    await expect(archiveService.importSite(bytes, target)).resolves.toMatchObject({ editorStateRestored: true });
    const restored = await content.buildManifest('target');
    expect(restored).toMatchObject({ generation: 'source-bootstrap', config: { namespace: 'target' } });
    expect(JSON.parse(dec.decode(keys.get(`content/projects/target/${restored.routes[0].blob}`)))).toEqual({
      reference: 'target@live/theme/prefab', settings: { reference: 'source@live/opaque/prefab' },
    });
    const restoredDraft = await content.readDraft('target', 'pages', 'home', 'draft-1');
    expect(JSON.parse(dec.decode(keys.get(`content/projects/target/${restoredDraft!.blobKey}`)))).toMatchObject({
      reference: 'target@live/theme/prefab', history: [
        { action: { reference: 'target@live/card/prefab' }, before: { reference: 'target@live/theme/prefab' } },
      ],
    });
    expect(raw.prepare('SELECT id FROM project_roles WHERE project_id=?').get('target')?.id).toBe('reader');
    expect(raw.prepare('SELECT disabled_distributions FROM projects WHERE id=?').get('target')?.disabled_distributions).toBe('["@mosetta/blog-kit"]');
  });
});
