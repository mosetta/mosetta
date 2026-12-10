// A block's VARIANTS as its page lists them, and the PLAYGROUND's settings store.
import { describe, expect, it, vi } from 'vitest';
import {
  atOwnVersion,
  latestIn,
  DEFAULT_VARIANT,
  framed,
  frameOf,
  PlaygroundDraft,
  settingsOver,
  isVariantSource,
  SPECIMEN_ID,
  specimensOf,
  variantSource,
} from '../tiles/content/blockVariants';

const BUTTON = '@mosetta/ui-kit-react@0.0.1/button';
const LIST = '@mosetta/ui-kit-react@0.0.1/list';
const ITEM = '@mosetta/ui-kit-react@0.0.1/item';
const TEXT = '@mosetta/ui-kit-react@0.0.1/text';
const defaults = { text: 'Button', variant: 'default', size: 'default' };

describe('block variants', () => {
  it('Default comes first, the declared ones follow over the defaults', () => {
    const specimens = specimensOf(BUTTON, {
      preview: 'self',
      variants: [
        { name: 'Ghost', description: 'quiet', settings: { variant: 'ghost' } },
        { name: 'Large', settings: { size: 'lg' } },
      ],
    }, defaults);
    expect(specimens.map((s) => s.name)).toEqual([DEFAULT_VARIANT, 'Ghost', 'Large']);
    expect(specimens[0].settings).toEqual(defaults);
    expect(specimens[1]).toEqual({ name: 'Ghost', description: 'quiet', settings: { ...defaults, variant: 'ghost' }, children: [] });
  });

  it('a nameless variant, or one named Default, is not listed twice', () => {
    const specimens = specimensOf(BUTTON, { variants: [{ name: '' }, { name: DEFAULT_VARIANT }, { name: 'Ok' }] }, defaults);
    expect(specimens.map((s) => s.name)).toEqual([DEFAULT_VARIANT, 'Ok']);
  });

  it('Default is the block as its preview tree shows it; a variant without contents holds Default\'s', () => {
    const shown = { id: 'item', reference: ITEM, settings: { text: 'List item' }, children: [] };
    const preview = { children: [{ id: 'list', reference: LIST, settings: { ordered: false }, children: [shown] }] };
    const [base, long] = specimensOf(ITEM, { preview, variants: [{ name: 'Long', settings: { text: 'A long one' } }] }, { text: '' });
    expect(base.settings).toEqual({ text: 'List item' });
    expect(long.children).toBe(base.children);
  });

  it('a block the preview shows inside something is shown in that frame', () => {
    const preview = { children: [{ id: 'list', reference: LIST, settings: { ordered: false }, children: [{ id: 'item', reference: ITEM, slot: 'items', settings: { text: 'x' }, children: [] }] }] };
    const frame = frameOf(ITEM, { preview });
    expect(frame?.nodeId).toBe('item');
    const tree = framed(frame, ITEM, { settings: { text: 'Mine' }, children: [] });
    expect(tree).toEqual([{ id: 'list', reference: LIST, settings: { ordered: false }, children: [{ id: 'item', reference: ITEM, slot: 'items', settings: { text: 'Mine' }, children: [] }] }]);
    // standing alone: the block is the tree
    expect(frameOf(BUTTON, { preview: 'self' })).toBeNull();
    const child = { id: 'c', reference: TEXT, settings: {}, children: [] };
    expect(framed(null, BUTTON, { settings: defaults, children: [child] })).toEqual([{ id: SPECIMEN_ID, reference: BUTTON, settings: defaults, children: [child] }]);
  });

  it('copied as a variant: only what differs from the defaults, in JSON', () => {
    const settings = { ...defaults, variant: 'ghost', styles: { root: { color: 'red' } } };
    expect(settingsOver(settings, defaults)).toEqual({ variant: 'ghost', styles: { root: { color: 'red' } } });
    expect(JSON.parse(variantSource('Ghost', settings, defaults))).toEqual({ name: 'Ghost', settings: { variant: 'ghost', styles: { root: { color: 'red' } } } });
  });

  it('a variant is told from words — a page refuses to paste it as a paragraph', () => {
    expect(isVariantSource(variantSource('Tall', { height: 320 }, { height: 200 }))).toBe(true);
    expect(isVariantSource(variantSource('Same', defaults, defaults)), 'no settings over the defaults').toBe(true);
    expect(isVariantSource('{ "name": "New variant", "settings": { "height": 200 } },'), 'on one line, a comma after').toBe(true);
    expect(isVariantSource('A paragraph about { "name": "x", "settings": {} }.')).toBe(false);
    expect(isVariantSource('{ "name": "x" }'), 'no settings').toBe(false);
    expect(isVariantSource('{"mosetta":"mosetta:blocks","version":1,"blocks":[]}'), 'the blocks envelope is no variant').toBe(false);
  });
});

describe('the playground', () => {
  it('a store over itself: a shallow update, a reset, a snapshot that keeps its identity', () => {
    const draft = new PlaygroundDraft({ text: 'a', size: 'sm' });
    const heard = vi.fn();
    const off = draft.subscribe(heard);
    const first = draft.snapshot();
    expect(draft.snapshot(), 'nothing changed: the very object').toBe(first);
    draft.update({ text: 'b' });
    expect(draft.snapshot()).toEqual({ text: 'b', size: 'sm' });
    draft.reset({ text: 'c' });
    expect(draft.snapshot()).toEqual({ text: 'c' });
    expect(heard).toHaveBeenCalledTimes(2);
    off();
    draft.update({ text: 'd' });
    expect(heard).toHaveBeenCalledTimes(2);
  });
});

describe('a facet at its own version', () => {
  it('its own distribution\'s blocks follow the facet; another distribution\'s keep the version written', () => {
    const IMAGE_OLD = '@mosetta/ui-kit-react@0.0.1/image';
    const SLIDER_OLD = '@mosetta/blog-kit@0.0.1/slider';
    const facet = {
      preview: { children: [{ id: 's', reference: SLIDER_OLD, children: [{ id: 'p', reference: IMAGE_OLD, children: [] }] }] },
      variants: [{ name: 'Tall', settings: {}, children: [{ id: 'q', reference: SLIDER_OLD, children: [] }] }, { name: 'Low' }],
    };
    const read = atOwnVersion(facet, '@mosetta/blog-kit@0.2.0/slider');
    const preview = read.preview as { children: { reference: string; children: { reference: string }[] }[] };
    expect(preview.children[0].reference).toBe('@mosetta/blog-kit@0.2.0/slider');
    expect(preview.children[0].children[0].reference, 'the UI kit\'s image stays as written').toBe(IMAGE_OLD);
    expect(read.variants?.[0].children?.[0].reference).toBe('@mosetta/blog-kit@0.2.0/slider');
    expect(read.variants?.[1], 'a variant naming no contents is left as it is').toBe(facet.variants[1]);
    expect(facet.preview.children[0].reference, 'the loaded facet is not touched').toBe(SLIDER_OLD);

    // with the site's catalog: another distribution's blocks at the newest version it serves — the
    // version written was built over a framework long gone (the blog's slider over the UI kit's
    // image 0.0.1 failed on today's: "n is not a function")
    const latest = latestIn(['@mosetta/ui-kit-react@0.0.4/image', '@mosetta/ui-kit-react@0.0.10/image', '@mosetta/ui-kit-react@0.0.9/text', '@mosetta/ui-kit-react@0.0.9/image']);
    const served = atOwnVersion(facet, '@mosetta/blog-kit@0.2.0/slider', latest);
    const shown = served.preview as { children: { reference: string; children: { reference: string }[] }[] };
    expect(shown.children[0].children[0].reference, 'the newest image the catalog has').toBe('@mosetta/ui-kit-react@0.0.10/image');
    expect(shown.children[0].reference, 'its own distribution\'s still at the facet\'s version').toBe('@mosetta/blog-kit@0.2.0/slider');
    expect(latest('@mosetta/ui-kit-react@0.0.1/video'), 'none of it in the catalog: the version written stays').toBeUndefined();

    // real catalog entries carry the explicit `/component` facet suffix while editor preview trees
    // use shorthand blueprint references (`@pkg@ver/tile`) — both must match and preserve format
    const fromCatalogIds = latestIn([
      '@mosetta/ui-kit-react@0.0.4/image/component',
      '@mosetta/ui-kit-react@0.0.11/image/component',
    ]);
    const servedFromCatalog = atOwnVersion(facet, '@mosetta/blog-kit@0.2.0/slider', fromCatalogIds);
    const shownFromCatalog = servedFromCatalog.preview as { children: { reference: string; children: { reference: string }[] }[] };
    expect(shownFromCatalog.children[0].children[0].reference).toBe('@mosetta/ui-kit-react@0.0.11/image');
    expect(fromCatalogIds('@mosetta/ui-kit-react@0.0.1/image/component')).toBe('@mosetta/ui-kit-react@0.0.11/image/component');
  });
});
