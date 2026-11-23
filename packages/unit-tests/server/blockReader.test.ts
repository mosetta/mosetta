// The block a server action is called from is read by the runner, never taken from the browser:
// the call names a page (or a draft's preview) and a node, the runner finds that node where the
// page is published (via `manifest.json` → immutable blob) — or in the draft, for a caller the
// host lets read drafts — and hands over its settings as they are stored. What is pinned: a block
// of the action's own palette and release is found (inside a prefab too, the instance's fields
// filled); anything else is no block; a draft is read only with the host's leave; the manifest and
// immutable blobs are kept for as long as the content's generation stays.
import { describe, expect, it } from 'vitest';
import { contentBlobOf } from '../../content/src/manifest';
import type { ISiteManifest } from '../../content/src/manifest';
import { BlockReader } from '../../server/src/blockReader';

const ACTION = '_ns_shop_t_server_n_booking_v_0_0_3';
const FORM = '_ns_shop_t_component_n_bookingForm_v_0_0_3';
const PREFAB = '_ns_site_t_prefab_n_contacts_v_live';
const PAGE_ROOT = '_ns_mosetta-ui-kit_t_component_n_root_v_0_0_1';

const homeV1 = {
  id: 'root', reference: PAGE_ROOT, pattern: '/',
  children: [
    { id: 'form', reference: FORM, settings: { hours: ['10:00', '11:00'], title: { $ref: 'i18n/t1' } }, children: [] },
    { id: 'old', reference: '_ns_shop_t_component_n_bookingForm_v_0_0_2', settings: { hours: [] }, children: [] },
    { id: 'alien', reference: '_ns_other_t_component_n_bookingForm_v_0_0_3', settings: {}, children: [] },
    { id: 'contacts', reference: PREFAB, settings: { fields: { inner: { hours: ['18:00'] } } }, children: [] },
  ],
};
const homeV2 = { ...homeV1, children: [{ id: 'form', reference: FORM, settings: { hours: ['12:00'] }, children: [] }] };
const draft = { ...homeV1, children: [{ id: 'fresh', reference: FORM, settings: { hours: ['09:00'] }, children: [] }] };
const contactsPrefab = {
  id: 'root', reference: PAGE_ROOT,
  root: { id: 'root', reference: PAGE_ROOT, children: [{ id: 'inner', reference: FORM, settings: { hours: ['17:00'], phone: '+1' }, children: [] }] },
  fields: [{ node: 'inner', setting: 'hours' }],
};

const homeV1Blob = contentBlobOf(homeV1);
const homeV2Blob = contentBlobOf(homeV2);
const contactsBlob = contentBlobOf(contactsPrefab);

const manifestOf = (rev: 1 | 2): ISiteManifest => ({
  version: 1,
  revision: rev,
  generation: `g${rev}`,
  config: { namespace: 'site' },
  icon: null,
  routes: [{ pattern: '/', name: 'home', rev, blob: rev === 1 ? homeV1Blob.key : homeV2Blob.key }],
  gone: [],
  prefabs: { contacts: { rev: 1, blob: contactsBlob.key } },
  roots: { v: 1, pages: {}, prefabs: {} },
});

function store(files: Record<string, unknown>) {
  const reads: string[] = [];
  const get = (key: string) => {
    reads.push(key);
    return Promise.resolve(key in files ? Response.json(files[key]) : new Response('NoSuchKey', { status: 404 }));
  };
  return { files, reads, get };
}

const site = () => store({
  'manifest.json': manifestOf(1),
  [homeV1Blob.key]: homeV1,
  [homeV2Blob.key]: homeV2,
  'pages/home/versions/2.json': homeV2,
  'pages/home/drafts/d00dfeed-1.json': draft,
  [contactsBlob.key]: contactsPrefab,
});

const live = { store: 'https://site/', draftAccess: false, generation: null };

describe('the calling block', () => {
  it('is the node of the page as published, its settings as stored', async () => {
    const { get } = site();
    expect(await new BlockReader().read('page=home&node=form', ACTION, get, live)).toEqual({
      page: 'home', node: 'form', reference: FORM, settings: { hours: ['10:00', '11:00'], title: { $ref: 'i18n/t1' } }, draft: false,
    });
  });

  it('is no block where the page, the node or the palette is not the action\'s', async () => {
    const { get } = site();
    const reader = new BlockReader();
    for (const origin of ['page=home&node=nope', 'page=away&node=form', 'page=home&node=old', 'page=home&node=alien', 'page=home', 'node=form', 'page=../x&node=form', '']) {
      expect(await reader.read(origin, ACTION, get, live), origin).toBeNull();
    }
    expect(await reader.read('page=home&node=form', 'not-a-module', get, live)).toBeNull();
  });

  it('inside a prefab is read as rendered: the instance\'s fields filled', async () => {
    const { get } = site();
    expect(await new BlockReader().read('page=home&node=contacts%2Finner', ACTION, get, live)).toMatchObject({
      node: 'contacts/inner', settings: { hours: ['18:00'], phone: '+1' },
    });
  });

  it('of a draft\'s preview is the draft\'s for a caller who may read drafts, the page as published for anybody else', async () => {
    const { get } = site();
    const reader = new BlockReader();
    expect(await reader.read('preview=home.d00dfeed-1&node=fresh', ACTION, get, { ...live, draftAccess: true })).toEqual({
      page: 'home', node: 'fresh', reference: FORM, settings: { hours: ['09:00'] }, draft: true,
    });
    expect(await reader.read('preview=home.d00dfeed-1&node=fresh', ACTION, get, live), 'not on the live page').toBeNull();
    expect(await reader.read('preview=home.d00dfeed-1&node=form', ACTION, get, live)).toMatchObject({ node: 'form', draft: false });
    expect(await reader.read('preview=home.r2&node=form', ACTION, get, { ...live, draftAccess: true }), 'a revision is no draft')
      .toMatchObject({ settings: { hours: ['12:00'] }, draft: false });
    expect(await reader.read('preview=prefab.contacts.d00dfeed-1&node=inner', ACTION, get, { ...live, draftAccess: true }), 'a prefab\'s preview').toBeNull();
  });

  it('keeps a page\'s live revision while the generation stays; a new generation reads it anew', async () => {
    const { files, reads, get } = site();
    const reader = new BlockReader();
    const at = (generation: string) => ({ ...live, generation });
    expect(await reader.read('page=home&node=form', ACTION, get, at('g1'))).toMatchObject({ settings: { hours: ['10:00', '11:00'] } });
    files['manifest.json'] = manifestOf(2);
    const before = reads.length;
    expect(await reader.read('page=home&node=form', ACTION, get, at('g1')), 'the same generation').toMatchObject({ settings: { hours: ['10:00', '11:00'] } });
    expect(reads.length, 'nothing read again').toBe(before);
    expect(await reader.read('page=home&node=form', ACTION, get, at('g2'))).toMatchObject({ settings: { hours: ['12:00'] } });
    expect(await reader.read('page=home&node=form', ACTION, get, { ...at('g2'), store: 'https://another/' }), 'another project\'s pages are its own')
      .toMatchObject({ settings: { hours: ['12:00'] } });
  });

  it('in a look with draft blocks, a block overridden is read for its draft\'s server side', async () => {
    const { get } = site();
    const draftAction = '_ns_shop_t_server_n_booking_v_0_0_4';
    expect(await new BlockReader().read('page=home&node=form', draftAction, get, live), 'no look: another release').toBeNull();
    expect(await new BlockReader().read('page=home&node=form', draftAction, get, { ...live, overrides: { 'shop/bookingForm': '0_0_4' } }))
      .toMatchObject({ node: 'form', reference: FORM, settings: { hours: ['10:00', '11:00'] } });
    expect(await new BlockReader().read('page=home&node=form', ACTION, get, { ...live, overrides: { 'shop/bookingForm': '0_0_4' } }), 'the released server side is not the block\'s in the look').toBeNull();
  });
});
