// A look with overrides: some blocks of a site from drafts of its palettes. What is pinned: the
// rules read in one spelling (a bad one refused whole); a draft is its palette's stores a folder
// down, a source of its own; what a draft brings is what the rules name with what it needs; an
// overlay replaces its palette's entries and nothing of another brand; a page's blocks lead to the
// drafts by name, at any version.
import { describe, expect, it } from 'vitest';
import { draftConnectorsOf, overlayOf, overriddenReference, overridesOf, parsePreviewOverride, withOverrides } from '../src/previewOverride';
import { mergeTileHosts } from '../src/tileHosts';
import type { IStoreConnector } from '../../stores/src/stores';

const CARD = 'acme@0.0.2/card/component';
const CARD_EDITOR = 'acme@0.0.2/card/editor';
const CARD_ACTION = 'acme@0.0.2/card/server';
const BANNER = 'acme@0.0.2/banner/component';
const HELPER = 'deps/@acme/helper@0.0.2';
const DAYJS = 'deps/dayjs@1.0.0';

describe('the rules of a look', () => {
  it('are read in one order and one spelling; a bad one refuses the whole', () => {
    expect(parsePreviewOverride('acme.card:pr-42-v1, shop:agent-john-v2,acme.card:pr-42-v2')).toEqual({
      rules: [
        { namespace: 'acme', tile: 'card', draft: 'pr-42-v2' },
        { namespace: 'shop', tile: null, draft: 'agent-john-v2' },
      ],
      key: 'acme.card:pr-42-v2,shop:agent-john-v2',
    });
    for (const bad of ['', 'acme', 'acme.card', 'acme.card:', 'acme.card:-v1', 'acme.card:PR-42', 'Acme.card:pr-1', 'acme.card:pr-1,../x:pr-2', 'acme.Card-x:pr-1']) {
      expect(parsePreviewOverride(bad), bad).toBeNull();
    }
    expect(parsePreviewOverride('my.pkg:d-1,my.pkg.sub.card:d-2', ['my.pkg', 'my.pkg.sub'])).toEqual({
      rules: [
        { namespace: 'my.pkg', tile: null, draft: 'd-1' },
        { namespace: 'my.pkg.sub', tile: 'card', draft: 'd-2' },
      ],
      key: 'my.pkg:d-1,my.pkg.sub.card:d-2',
    });
  });
});

describe('a draft\'s stores', () => {
  const registry: IStoreConnector[] = [
    { name: 'platform', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.example/projects/platform/' } },
    { name: 'palette-cdn', source: 'acme', palettes: ['acme'], store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.example/projects/acme' } },
    { name: 'palette-private', source: 'acme', palettes: ['acme'], store: 'private-code', intent: 'read', connector: { transport: 's3', endpoint: 'https://r2.example/', bucket: 'code-private', prefix: 'projects/acme/' } },
    { name: 'shop', source: 'shop', store: 'public-code', intent: 'read', connector: { transport: 'capability', binding: 'SHOP' } },
  ];

  it('are its palette\'s a folder down under drafts/<pkg>/<draftId>/, a source of their own; a namespace of no palette here has none', () => {
    expect(draftConnectorsOf(registry, parsePreviewOverride('acme.card:pr-42-v2,other:pr-1-v1,shop:mr-7-v1')!)).toEqual([
      { name: 'palette-cdn:draft-pr-42-v2', source: 'acme/drafts/pr-42-v2', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.example/projects/acme/drafts/acme/pr-42-v2/' } },
      { name: 'palette-private:draft-pr-42-v2', source: 'acme/drafts/pr-42-v2', store: 'private-code', intent: 'read', connector: { transport: 's3', endpoint: 'https://r2.example/', bucket: 'code-private', prefix: 'projects/acme/drafts/acme/pr-42-v2/' } },
    ]);
  });
});

describe('what a draft brings', () => {
  const draft = {
    public: [
      { id: CARD, dependencies: [HELPER], integrity: 'sha256-c' },
      { id: CARD_EDITOR, dependencies: [], integrity: 'sha256-e' },
      { id: BANNER, dependencies: [DAYJS], integrity: 'sha256-b' },
      { id: HELPER, dependencies: [], integrity: 'sha256-h' },
      { id: 'acme@0.0.2/__palette__/distribution', reference: { type: 'distribution' } },
    ],
    private: [{ id: CARD_ACTION, dependencies: [], integrity: 'sha256-a' }],
  };

  it('a block named: every side of it and what it needs from the draft', () => {
    const brought = overlayOf(parsePreviewOverride('acme.card:pr-42-v2')!, 'acme', 'pr-42-v2', draft);
    expect(brought.public.map((e) => e.id)).toEqual([CARD, CARD_EDITOR, HELPER]);
    expect(brought.private.map((e) => e.id)).toEqual([CARD_ACTION]);
    expect(overridesOf([brought])).toEqual({ 'acme/card': '0.0.2' });
  });

  it('a whole draft: every block of it', () => {
    const brought = overlayOf(parsePreviewOverride('acme:pr-42-v2')!, 'acme', 'pr-42-v2', draft);
    expect(brought.public.map((e) => e.id)).toEqual([CARD, CARD_EDITOR, BANNER, HELPER]);
    expect(overridesOf([brought])).toEqual({ 'acme/card': '0.0.2', 'acme/banner': '0.0.2' });
  });

  it('laid over its palette: replaces what has its id, adds the rest — nothing of another brand', () => {
    const merged = mergeTileHosts<{ id: string; integrity?: string; provider?: string }>([
      { key: 'host', public: [{ id: DAYJS }], private: [] },
      { key: 'acme', public: [{ id: 'acme@0.0.1/card/component', integrity: 'sha256-old' }, { id: CARD, integrity: 'sha256-stale' }], private: [] },
      { key: 'acme/drafts/pr-42-v2', over: 'acme', public: [{ id: CARD, integrity: 'sha256-c' }, { id: '@mosetta/ui@9.0.0/text/component', integrity: 'sha256-x' }, { id: HELPER }], private: [] },
    ]);
    const placed = Object.fromEntries(merged.public.entities.map((e) => [e.id, [e.provider ?? 'host', e.integrity ?? null]]));
    expect(placed).toEqual({
      [DAYJS]: ['host', null],
      'acme@0.0.1/card/component': ['acme', 'sha256-old'],
      [CARD]: ['acme/drafts/pr-42-v2', 'sha256-c'],
    });
    expect(merged.warnings).toEqual([
      'acme/drafts/pr-42-v2: @mosetta/ui@9.0.0/text/component is no tile of acme — not taken',
      `acme/drafts/pr-42-v2: ${HELPER} names no integrity — not taken`,
    ]);
  });
});

describe('a page in a look', () => {
  const overrides = { 'acme/card': '0.0.2' };

  it('names its overridden blocks at their drafts\' version, whatever version it named', () => {
    expect(overriddenReference('acme@0.0.1/card/component', overrides)).toBe(CARD);
    expect(overriddenReference('acme@1.2.0/card/component', overrides)).toBe(CARD);
    expect(overriddenReference('acme@0.0.1/cards/component', overrides), 'another block').toBe('acme@0.0.1/cards/component');
    expect(overriddenReference('shop@0.0.1/card/component', overrides), 'another palette').toBe('shop@0.0.1/card/component');
  });

  it('every node of the tree; a tree with nothing overridden is the same tree', () => {
    const page = { id: 'home', reference: 'x@1.0.0/page/component', children: [{ id: 'a', reference: 'acme@0.0.1/card/component', children: [{ id: 'b', reference: 'acme@0.0.1/card/component', children: [] }] }] };
    const led = withOverrides(page, overrides);
    expect(led.children[0].reference).toBe(CARD);
    expect(led.children[0].children[0].reference).toBe(CARD);
    expect(page.children[0].reference, 'the given tree untouched').toBe('acme@0.0.1/card/component');
    expect(withOverrides(page, { 'acme/banner': '0.0.2' })).toBe(page);
    expect(withOverrides(page, undefined)).toBe(page);
  });
});
