import { createHash } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { contentBlobOf } from '../../../content/src/manifest.ts';
import { mediaReference } from '../../../content/src/media.ts';
import { NodeProjectDatabase } from '../../../dev-runtime/src/nodeProjectDatabase.ts';
import { SitePortabilityService } from '../../../host-platform/src/siteArchive.ts';
import { mediaBytesMatchType } from '../../../media/src/mediaSignature.ts';
import { PROJECT_MEMORY_MIGRATIONS, REGISTRY_MIGRATIONS } from '../../../tenancy/src/tenancy.ts';
import { d1Like } from '../../../tenancy/test/sqlite.ts';

export const IMG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==', 'base64');
export const DRAFT = 'draft-archive';
const NAMESPACE = 'archivefixture';
const TIMESTAMP = '2026-01-01T00:00:00.000Z';
const PREFIX = 'projects/source/';
const CATALOGUE_SOURCE = 'a'.repeat(64);
const ROOT = `${NAMESPACE}@1.0.0/main`;
const LABEL = `${NAMESPACE}@1.0.0/label`;
const ACTOR = { via: 'fixture', login: 'Archivist' };
const dump = new TextEncoder().encode("PRAGMA foreign_keys=OFF; BEGIN TRANSACTION; CREATE TABLE app_values (value TEXT); INSERT INTO app_values VALUES ('archived database'); COMMIT;");
const MEDIA = {
  'public-image': { resourceId: '11111111-1111-4111-8111-111111111111', incarnation: '33333333-3333-4333-8333-333333333333' },
  'private-image': { resourceId: '22222222-2222-4222-8222-222222222222', incarnation: '44444444-4444-4444-8444-444444444444' },
};

export const mediaPath = (name) => mediaReference(MEDIA[name]);
const label = (id, text, image) => ({ id, reference: LABEL, settings: { label: text, ...(image ? { image } : {}) }, children: [] });

function page(id, pattern, text) {
  const shared = Object.fromEntries(['react', 'react-dom', 'scheduler', '@mosetta/di', '@mosetta/runtime'].map((name) => [name, { singleton: true }]));
  return {
    id, pattern, reference: ROOT, ssr: true, settings: { versions: { shared } },
    children: [label(`${id}-label`, text, id === 'home' ? mediaPath('public-image') : undefined)],
  };
}

export async function makeArchiveApp(root, modules) {
  await mkdir(path.join(root, 'tiles/main'), { recursive: true });
  await mkdir(path.join(root, 'tiles/label'), { recursive: true });
  await Promise.all([
    writeFile(path.join(root, 'package.json'), JSON.stringify({
      name: NAMESPACE, version: '1.0.0', type: 'module', exports: { './main': './tiles/main/main.component.tsx', './label': './tiles/label/label.component.tsx' },
      dependencies: { '@mosetta/react': '*', '@mosetta/runtime': '*', '@mosetta/di': '*', react: '*', 'react-dom': '*', scheduler: '*' },
    })),
    writeFile(path.join(root, 'config.json'), JSON.stringify({ namespace: NAMESPACE })),
    writeFile(path.join(root, 'tiles/main/main.component.tsx'), `
import { defineRootComponentSide } from '@mosetta/react';
import { defaultReactRoot } from '@mosetta/react/start';
export default defineRootComponentSide(defaultReactRoot);
`),
    writeFile(path.join(root, 'tiles/main/main.script.tsx'), `
import { startAndMount } from '@mosetta/react/start';
void startAndMount();
`),
    writeFile(path.join(root, 'tiles/label/label.component.tsx'), `
import { defineComponentSide, useSettings } from '@mosetta/react';
export default defineComponentSide<{ label?: string; image?: string }>({ Component() {
  const { label, image } = useSettings<{ label?: string; image?: string }>();
  return <><p data-archived-label="yes">{label}</p>{image && <img src={image} alt="Archived image" />}</>;
}, defaultSettings() { return { label: 'Default' }; } });
`),
    // Resolve the fixture's dependencies from the normal workspace package installation.
    symlink(modules, path.join(root, 'node_modules'), 'dir'),
  ]);
}

function registerContent(sqlite, objects) {
  const owned = sqlite.prepare('INSERT INTO resource_ownership VALUES (\'source\',?,?,?,?,?,1,\'live\')');
  const addEntity = sqlite.prepare('INSERT INTO project_content_entities (project_id,resource_id,kind,name,live_rev,next_rev) VALUES (\'source\',?,?,?,?,?)');
  const addVersion = sqlite.prepare('INSERT INTO project_content_versions VALUES (\'source\',?,?,?,?,?,?,NULL,10)');
  const put = (value) => {
    const blob = contentBlobOf(value);
    objects.set(`content/${PREFIX}${blob.key}`, blob.bytes);
    return blob;
  };
  for (const [name, kind, scope, pattern, revisions] of [
    ['home', 'pages', 'review', '/', [page('home', '/', 'Old homepage'), page('home', '/', 'Restored homepage')]],
    ['about', 'pages', 'common', '/about', [page('about', '/about', 'Restored about page')]],
    ['theme', 'prefabs', 'common', null, [label('theme', 'Archived theme settings')]],
    ['archiveCard', 'prefabs', 'review', null, [label('card', 'Archived prefab settings')]],
  ]) {
    owned.run(name, kind, `${kind}/${name}`, `inc-${name}`, scope);
    addEntity.run(name, kind, name, revisions.length, revisions.length + 1);
    for (const [i, doc] of revisions.entries()) {
      const blob = put(doc);
      addVersion.run(name, i + 1, i + 1 === revisions.length ? 'published' : 'archived', blob.key, blob.sha256, pattern);
    }
  }
  const draft = put({ ...page('home', '/', 'Unpublished first cut'), baseRev: 2, seq: 4, history: [], redo: [] });
  sqlite.prepare('INSERT INTO project_content_drafts VALUES (\'source\',\'home\',?,4,2,?,?,?,\'Draft\',\'/\',10)')
    .run(DRAFT, draft.key, draft.sha256, TIMESTAMP);
  sqlite.prepare('INSERT INTO project_content_heads (project_id,revision,generation,config_json) VALUES (\'source\',9,\'generation\',?)')
    .run(JSON.stringify({ namespace: NAMESPACE }));
  return owned;
}

function registerMedia(sqlite, owned, objects) {
  sqlite.prepare("UPDATE project_resource_catalogues SET source_key=? WHERE project_id='source'").run(CATALOGUE_SOURCE);
  sqlite.prepare('INSERT INTO project_media_storage_bindings VALUES (?,?,?,?,?,?,?,?,?,?,1)').run(
    'source', 'store', 'shared', 'c'.repeat(64), 'https://storage.local/', 'content', PREFIX, 'cdn', PREFIX, 'https://media.local/',
  );
  const digest = createHash('sha256').update(IMG).digest('hex');
  const add = sqlite.prepare('INSERT INTO media_saved_resources VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const [name, { resourceId, incarnation }] of Object.entries(MEDIA)) {
    const saved = `saved/source/${resourceId}/${incarnation}/${digest}`;
    const filename = `media/${name}.png`;
    owned.run(resourceId, 'media', `media/${resourceId}`, incarnation, 'review');
    add.run('source', resourceId, incarnation, `completed-${name}`, CATALOGUE_SOURCE, 1, saved, 'etag', digest, IMG.length, 'image/png', null, filename);
    objects.set(`content/${PREFIX}__mosetta_media__/${saved}`, IMG);
    if (name === 'public-image') {
      sqlite.prepare('INSERT INTO media_resource_publications VALUES (?,?,?,?,?,?,?,?,?)').run(
        'source', resourceId, incarnation, 'published-operation', 'publication-digest', `https://media.local/${filename}`, 'public-etag', 'public-request', 'published',
      );
      objects.set(`cdn/${PREFIX}${filename}`, IMG);
    }
  }
}

async function registerMemory(owned, memory) {
  await memory.migrate(PROJECT_MEMORY_MIGRATIONS);
  const url = 'https://example.test/archived-resource';
  const values = [
    ['notes', 'notes/main', 7, { text: 'Archived project notes', at: TIMESTAMP, by: ACTOR.login }],
    ['resource', 'resource/archived', 2, { link: { kind: 'web', url }, title: 'Archived resource', href: url, addedBy: ACTOR, addedAt: TIMESTAMP }],
    ['journal', 'journal/archived', 3, { at: TIMESTAMP, by: ACTOR, source: 'editor', action: 'update', summary: 'Archived journal entry' }],
  ];
  for (const [kind, lookup, revision, body] of values) {
    owned.run(kind, `project-${kind}`, lookup, `inc-${kind}`, 'review');
    await memory.query('INSERT INTO root_project_memory_documents VALUES (?,?,?,?,?)', [kind, `inc-${kind}`, kind, revision, JSON.stringify(body)]);
  }
}

export async function makeManagedSiteArchive() {
  const sqlite = new DatabaseSync(':memory:');
  const memory = new NodeProjectDatabase(':memory:');
  try {
    for (const migration of REGISTRY_MIGRATIONS) sqlite.exec(migration.sql);
    sqlite.prepare(`INSERT INTO projects(id,subdomain,status,ready,mode,namespace,storage_bucket,storage_prefix,created_at,disabled_distributions)
      VALUES('source','source','active',1,'shared',?,'content',?,?,'["example-library"]')`).run(NAMESPACE, PREFIX, TIMESTAMP);
    const addScope = sqlite.prepare('INSERT INTO project_scopes(project_id,id,title,title_key,created_at) VALUES (\'source\',?,?,?,?)');
    addScope.run('common', 'Common', 'common', TIMESTAMP);
    addScope.run('review', 'Review', 'review', TIMESTAMP);
    sqlite.prepare('INSERT INTO project_roles (project_id,id,title,allowances,includes) VALUES (\'source\',\'reviewer\',\'Reviewer\',?,\'[]\')')
      .run(JSON.stringify([{ permission: 'content.read', scopeId: 'review' }]));
    const objects = new Map();
    const owned = registerContent(sqlite, objects);
    registerMedia(sqlite, owned, objects);
    await registerMemory(owned, memory);
    const s3 = {
      endpoint: 'https://storage.local/',
      async listAll(bucket, prefix) { return [...objects.keys()].filter((key) => key.startsWith(`${bucket}/${prefix}`)).map((key) => ({ key: key.slice(bucket.length + 1) })); },
      async getBytes(bucket, key) {
        const bytes = objects.get(`${bucket}/${key}`);
        return bytes ? { bytes, etag: 'etag' } : null;
      },
      async putSiteFile() { throw new Error('Export attempted to write to the source site'); },
    };
    const service = new SitePortabilityService({ s3, projectsBucket: 'content', cdnBucket: 'cdn', sqld: {
      registryDatabase: () => d1Like(sqlite), dumpNamespace: async () => dump,
    }, mediaBytesMatchType, internalDatabase: () => memory });
    const { archiveStream } = await service.exportProject({ id: 'source', subdomain: 'source', namespace: NAMESPACE, palettes: ['example-library'] });
    return new Uint8Array(await new Response(archiveStream).arrayBuffer());
  } finally {
    memory.close();
    sqlite.close();
  }
}
