// Attaching the editor's preview agent: which entity a request may ask for, and the shape of the
// attached node (the agent must stay out of the server render and out of the draft).
import { describe, expect, it } from 'vitest';
import {
  EDITOR_BRIDGE_NODE_ID,
  requestedEditorBridge,
  withEditorBridge,
} from '../src/editorBridge';

const BRIDGE = '@mosetta/editor@0.0.1/previewBridge/component';
const BRIDGE_REF = '@mosetta/editor@0.0.1/previewBridge';
const CARD = 'shop@1.0.0/card/component';
const CATALOG = { [BRIDGE]: {}, [CARD]: {} };

const ask = (query: string, catalog: Record<string, unknown> = CATALOG) => requestedEditorBridge(new URL(`https://app.test/${query}`), catalog);

describe('which agent a preview request may ask for', () => {
  it('the entity it names, when the provider offers it as a component (full tileId or blueprint ref)', () => {
    expect(ask(`?previewToken=home.3&editorBridge=${BRIDGE}`)).toBe(BRIDGE);
    expect(ask(`?previewToken=home.3&editorBridge=${BRIDGE_REF}`)).toBe(BRIDGE);
  });

  it('nothing when nothing is asked for — the URL shared with observers', () => {
    expect(ask('?previewToken=home.3')).toBeNull();
    expect(ask('?previewToken=home.3&editorBridge=')).toBeNull();
  });

  it('a URL only PICKS an entity, it cannot introduce one', () => {
    // absent from the catalog: the request names code the application does not ship
    expect(ask('?editorBridge=evil@9.9.9/agent/component')).toBeNull();
    // present, but not a component facet — nothing the tree could render
    expect(ask('?editorBridge=shop@1.0.0/card/server', {
      'shop@1.0.0/card/server': {},
    })).toBeNull();
    expect(ask('?editorBridge=../../etc/passwd')).toBeNull();
  });

  it('an application whose provider ships no editor gets nothing even when asked', () => {
    expect(ask(`?editorBridge=${BRIDGE}`, { [CARD]: {} })).toBeNull();
  });
});

describe('attaching the agent to the render copy', () => {
  const draft = {
    id: 'home',
    pattern: '/',
    ssr: true,
    reference: 'shop@0.0.1/main/component',
    children: [{ id: 'node-1', reference: CARD, children: [] }],
  };

  it('lands as the root last child, opted out of server rendering', () => {
    const withAgent = withEditorBridge(draft, BRIDGE);
    const children = withAgent.children as Record<string, unknown>[];
    expect(children).toHaveLength(2);
    expect(children[1]).toEqual({
      id: EDITOR_BRIDGE_NODE_ID,
      reference: BRIDGE,
      settings: {},
      children: [],
      ssr: false,
    });
    // the reserved id cannot collide with the `node-<n>` space the editor allocates
    expect(EDITOR_BRIDGE_NODE_ID).not.toMatch(/^node-\d+$/);
  });

  it('leaves the stored draft untouched — the agent is never persisted', () => {
    const before = JSON.stringify(draft);
    withEditorBridge(draft, BRIDGE);
    expect(JSON.stringify(draft)).toBe(before);
  });

  it('keeps the rest of the page as it was (pattern, ssr, root reference)', () => {
    const withAgent = withEditorBridge(draft, BRIDGE);
    expect(withAgent.pattern).toBe('/');
    expect(withAgent.ssr).toBe(true);
    expect(withAgent.reference).toBe(draft.reference);
  });

  it('a childless root gets the agent as its only child', () => {
    const bare = { id: 'home', reference: 'shop@0.0.1/main/component' };
    expect((withEditorBridge(bare, BRIDGE).children as unknown[])).toHaveLength(1);
  });
});
