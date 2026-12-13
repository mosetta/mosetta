import { contentBlobOf, EMPTY_SITE_MANIFEST } from '@mosetta/content/manifest';
import { gzip, writeTar } from '@mosetta/tar';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/portability/siteArchiveFormat';
import { LEGACY_SITE_ARCHIVE_FORMAT, planDevSiteArchive, SITE_ARCHIVE_FORMAT } from '../src/siteArchive';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const json = (value: unknown) => encoder.encode(JSON.stringify(value));
const neverManagedMedia = (): boolean => false;
const namespace = '@example/archived';
const localMeta = { live: 2, versions: { 1: 'archived', 2: 'published' } };
const home = { id: 'home', pattern: '/', reference: `${namespace}@1.0.0/page`, children: [] };
const blob = (label: string) => contentBlobOf({ ...home, children: [{ id: 'hello', settings: { label }, children: [] }] });

async function archive(files: Record<string, Uint8Array>, format = LEGACY_SITE_ARCHIVE_FORMAT as string): Promise<Uint8Array> {
  const entries = Object.entries(files).map(([name, data]) => ({ name, data }));
  const manifest = {
    projectId: 'site-a', namespace, subdomain: 'archived', exportedAt: '2026-12-13T00:00:00Z', palettes: ['@example/theme'], format,
    hasEditorState: Boolean(files['registry/site.json']), hasAppDatabase: Boolean(files['db/app.sql']),
    files: entries.map(({ name, data }) => ({ path: name, bytes: data.byteLength, sha256: sha256Hex(data) })),
  };
  return gzip(writeTar([{ name: 'manifest.json', data: json(manifest) }, ...entries]));
}

const section = (name: string, value: object) => ({ section: name, value: JSON.stringify(value) });
const scope = section('project_scopes', { id: 'common', title: 'Common', title_key: 'common', description: '', revision: 1, created_at: '2026-12-13' });
const scoped = section('project_scopes', { id: 'editors', title: 'Editors', title_key: 'editors', description: '', revision: 1, created_at: '2026-12-13' });

function managedEntity(resourceId: string, name: string) {
  return [
    section('resource_ownership', { resource_id: resourceId, kind: 'pages', lookup_key: `pages/${name}`, incarnation: `inc-${resourceId}`, scope_id: 'editors', access_version: 3, state: 'live' }),
    section('project_content_entities', { resource_id: resourceId, kind: 'pages', name, live_rev: null, next_rev: 1, locked: 0, type: null, endpoint: null, names_json: null, deleted: 0 }),
  ];
}

function unpack(files: ReadonlyMap<string, Uint8Array>, key: string): unknown {
  return JSON.parse(decoder.decode(files.get(key))) as unknown;
}

describe('local projection of a portable site archive', () => {
  it('preserves a legacy revision tree and only projects explicitly supported files', async () => {
    const body = await archive({
      'content/pages/home/page.json': json(localMeta),
      'content/pages/home/versions/1.json': json({ ...home, meta: { title: 'Archived' } }),
      'content/pages/home/versions/2.json': json({ ...home, meta: { title: 'Published' } }),
      'content/pages/home/drafts/draft-home.json': json({ ...home, seq: 4, baseRev: 1 }),
      'content/pages/gone/%2Fold': json({}),
      'content/config.json': json({ languages: ['en', 'fr'], defaultLanguage: 'fr', cache: { ignoreQuery: ['utm_source'] }, arbitrary: { ignored: true } }),
      'content/.mosetta/secrets.json': json({ privateSetting: 'never projected' }),
      'content/pages/home/config.js': json('not a content document'),
      'media/media/logo.svg': encoder.encode('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    });
    const plan = await planDevSiteArchive(body, neverManagedMedia);
    expect([...plan.files.keys()].sort()).toEqual([
      'media/logo.svg', 'pages/gone/%2Fold', 'pages/home/drafts/draft-home.json', 'pages/home/page.json', 'pages/home/versions/1.json', 'pages/home/versions/2.json',
    ]);
    expect(unpack(plan.files, 'pages/home/page.json')).toEqual({ scopeId: 'common', accessVersion: 1, ...localMeta });
    expect(unpack(plan.files, 'pages/home/drafts/draft-home.json')).toMatchObject({ seq: 4, baseRev: 1 });
    expect(plan.metadata.resources).toMatchObject([{ kind: 'pages', name: 'home', scopeId: 'common', accessVersion: 1, state: 'live' }]);
    expect((await planDevSiteArchive(body, neverManagedMedia)).metadata.resources).toEqual(plan.metadata.resources);
    expect(JSON.parse(decoder.decode(plan.config))).toEqual({ namespace, languages: ['fr', 'en'], defaultLanguage: 'fr', cache: { ignoreQuery: ['utm_source'] } });
  });

  it('materializes a legacy manifest-and-blob archive with its original published revision number', async () => {
    const page = blob('Published content');
    const plan = await planDevSiteArchive(await archive({
      'content/manifest.json': json({ ...EMPTY_SITE_MANIFEST, routes: [{ pattern: '/', name: 'home', rev: 9, blob: page.key }] }),
      [`content/${page.key}`]: page.bytes,
    }), neverManagedMedia);
    expect(unpack(plan.files, 'pages/home/page.json')).toMatchObject({ live: 9, versions: { 9: 'published' } });
    expect(plan.files.get('pages/home/versions/9.json')).toEqual(page.bytes);
    expect(plan.metadata.resources).toHaveLength(1);
  });

  it('uses the saved scope and working fields of a managed draft over any legacy content shadow', async () => {
    const draft = blob('Managed draft');
    const records = [scope, scoped, ...managedEntity('resource-a', 'home'),
      section('project_content_drafts', {
        resource_id: 'resource-a', draft_id: 'draft-home', seq: 6, base_rev: null, blob_key: draft.key, blob_sha256: draft.sha256,
        title: 'Restored draft', created_at: '2026-12-13T00:00:00Z', pattern: '/', updated_at_ms: 10,
      }),
    ];
    const plan = await planDevSiteArchive(await archive({
      'registry/site.json': json({ version: 1, records }),
      [`content/${draft.key}`]: draft.bytes,
      'content/pages/home/page.json': json(localMeta),
      'content/pages/obsolete/page.json': json(localMeta),
    }, SITE_ARCHIVE_FORMAT), neverManagedMedia);
    expect(unpack(plan.files, 'pages/home/page.json')).toEqual({ scopeId: 'editors', accessVersion: 3, live: null, versions: {} });
    expect(unpack(plan.files, 'pages/home/drafts/draft-home.json')).toMatchObject({ seq: 6, title: 'Restored draft', children: [{ settings: { label: 'Managed draft' } }] });
    expect(plan.files.has('pages/obsolete/page.json')).toBe(false);
    expect(plan.metadata.resources).toMatchObject([{ name: 'home', resourceId: 'resource-a', incarnation: 'inc-resource-a', scopeId: 'editors', accessVersion: 3 }]);
  });

  it.each(['sealed', 'published', 'private'])('projects %s managed media through the canonical route only', async (state) => {
    const resourceId = '93fab30d-87ba-4958-8bcd-b4c566600b0d';
    const incarnation = 'a724d446-b4bf-4c62-9aa4-879c11a22dd2';
    const bytes = encoder.encode('test picture');
    const sha256 = sha256Hex(bytes);
    const finalKey = 'released/test.png';
    const records = [scoped,
      section('resource_ownership', { resource_id: resourceId, kind: 'media', lookup_key: 'media/test', incarnation, scope_id: 'editors', access_version: 1, state: 'live' }),
      section('media_saved_resources', { resource_id: resourceId, incarnation, sha256, size: bytes.byteLength, content_type: 'image/png', md5: 'unused', final_key: finalKey }),
      ...(state === 'private' ? [] : [section('media_resource_publications', { resource_id: resourceId, incarnation, state })]),
    ];
    const body = await archive({
      'registry/site.json': json({ version: 1, records }),
      [`content/__mosetta_media__/saved/site-a/${resourceId}/${incarnation}/${sha256}`]: bytes,
      [`media/${finalKey}`]: bytes,
      [`media/media/${finalKey.toUpperCase()}`]: bytes,
      'media/public.png': bytes,
    }, SITE_ARCHIVE_FORMAT);
    const plan = await planDevSiteArchive(body, (value, type) => type === 'image/png' && sha256Hex(value) === sha256);
    expect([...plan.files.keys()]).toEqual(['media/public.png']);
    expect(plan.managedMedia).toEqual([{ resourceId, incarnation, sha256, contentType: 'image/png', size: bytes.byteLength, scopeId: 'editors', isPublic: state === 'published', bytes }]);
    expect(plan.metadata.managedMedia[0]?.isPublic).toBe(state === 'published');
  });

  it('refuses duplicate live ownership and case-colliding output names', async () => {
    for (const [secondName, message] of [['onePage', /duplicate archived resource ownership/i], ['onepage', /same local filename/i]] as const) {
      const records = [scope, scoped, ...managedEntity('resource-a', 'onePage'), ...managedEntity('resource-b', secondName)];
      const bytes = await archive({ 'registry/site.json': json({ version: 1, records }) }, SITE_ARCHIVE_FORMAT);
      await expect(planDevSiteArchive(bytes, neverManagedMedia)).rejects.toThrow(message);
    }
  });

  it('refuses legacy media names that are equivalent under Unicode normalization', async () => {
    const bytes = await archive({ 'media/café.png': encoder.encode('file'), 'media/cafe\u0301.png': encoder.encode('second file') });
    await expect(planDevSiteArchive(bytes, neverManagedMedia)).rejects.toThrow(/paths collide/);
  });

  it('refuses a legacy media path that would overwrite a parent directory', async () => {
    const bytes = await archive({ 'media/old.png': encoder.encode('file'), 'media/old.png/nested.png': encoder.encode('nested') });
    await expect(planDevSiteArchive(bytes, neverManagedMedia)).rejects.toThrow(/also used as a directory/);
  });
});
